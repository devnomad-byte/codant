import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecResult } from "@codant/api/exec";
import type { ModelCapacityState } from "@codant/api/model-capacity-client";

const ports = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@codant/api/mcp-ipc", () => ({ connectMcpClient: ports.connect }));

import { execCapacityActivity, observeExecCapacity } from "../src/exec-capacity.js";

const receipt: ExecResult["receipt"] = {
  version: 1,
  status: "accepted",
  submissionId: "10000000-0000-4000-8000-000000000001",
  sessionId: "session",
  taskId: "task",
  rootTaskId: "root",
  createdAt: 1,
};
const group: ModelCapacityState["data"][number] = {
  kind: "group",
  id: "one",
  scope: "model",
  metadata: "current",
  configuration: null,
  effectiveConcurrency: 1,
  blockedReason: null,
  blockRevision: null,
  cooldown: null,
  counts: { held: 0, sent: 0, queued: 1, closing: 0 },
  window: {
    rpmUsed: "0",
    inputTokens: "0",
    outputTokens: "0",
    unknownRequests: "0",
    nextChangeAt: null,
  },
};
const request: ModelCapacityState["data"][number] = {
  kind: "request",
  requestId: "1",
  context: { purpose: "conversation", sessionId: "session", taskId: "task", rootTaskId: "root" },
  groupIds: ["one"],
  phase: "queued",
  deadlineAt: null,
  demand: "unknown",
};
function state(data: ModelCapacityState["data"] = [group, request], seq = "1"): ModelCapacityState {
  return {
    instanceId: "daemon",
    snapshotId: "10000000-0000-4000-8000-000000000002",
    seq,
    configRevision: 1,
    observedAt: 100,
    startupUntilAt: 160,
    status: "ready",
    totals: {
      groups: data.filter((x) => x.kind === "group").length,
      requests: data.filter((x) => x.kind === "request").length,
    },
    bodies: { count: 0, bytes: 0 },
    data,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  ports.connect.mockReset();
});
afterEach(() => vi.useRealTimers());

it("attributes waiting, block and cooling only to the accepted session and task", () => {
  expect(execCapacityActivity(state(), receipt, 110_000)).toMatchObject({
    phase: "queued",
    untilAt: 160,
    taskId: "task",
  });
  expect(execCapacityActivity(state(), receipt, 161_000)).toMatchObject({
    phase: "queued",
    untilAt: null,
  });
  expect(
    execCapacityActivity(
      state([
        { ...request, context: { purpose: "conversation", sessionId: "session", taskId: "other" } },
        group,
      ]),
      receipt,
    ),
  ).toBeUndefined();
  expect(
    execCapacityActivity(
      state([{ ...request, context: { purpose: "conversation", sessionId: "session" } }, group]),
      receipt,
    ),
  ).toBeUndefined();
  expect(execCapacityActivity(state([request]), receipt)).toBeUndefined();
  expect(
    execCapacityActivity(state([group, { ...request, phase: "held" }]), receipt),
  ).toBeUndefined();
  expect(
    execCapacityActivity(state([group, { ...request, phase: "sent" }]), receipt),
  ).toBeUndefined();
  expect(
    execCapacityActivity(state([{ ...group, blockedReason: "quota" }, request]), receipt),
  ).toMatchObject({ phase: "blocked", reason: "quota" });
  expect(
    execCapacityActivity(
      state([
        {
          ...group,
          cooldown: {
            reason: "rate-limit",
            phase: "cooling",
            notBeforeAt: 200,
            probeActive: false,
          },
        },
        request,
      ]),
      receipt,
    ),
  ).toMatchObject({ phase: "cooling", reason: "rate-limit", untilAt: 200 });
});

it("coalesces newer notices, ignores stale reads, and drops results after closure", async () => {
  const first = Promise.withResolvers<ModelCapacityState>();
  const second = Promise.withResolvers<ModelCapacityState>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const close = vi.fn();
  const changed = vi.fn((notice: { seq: string }) => notice.seq);
  ports.connect.mockResolvedValue({ instanceId: "daemon", capacity: { read, changed }, close });
  const seen = vi.fn();
  const stop = observeExecCapacity("daemon", receipt, seen);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  const options = ports.connect.mock.calls[0]?.[1] as {
    onCapacityChanged(value: unknown): void;
    capacityOnly: boolean;
  };
  expect(options.capacityOnly).toBe(true);
  options.onCapacityChanged({ seq: "2" });
  options.onCapacityChanged({ seq: "2" });
  first.resolve(state(undefined, "1"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(seen).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  second.resolve(state(undefined, "2"));
  await vi.advanceTimersByTimeAsync(1);
  expect(seen).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("does not read a capacity connection from a different daemon", async () => {
  const read = vi.fn();
  const close = vi.fn();
  ports.connect.mockResolvedValue({ instanceId: "other-daemon", capacity: { read }, close });
  const stop = observeExecCapacity("daemon", receipt, vi.fn());
  await vi.advanceTimersByTimeAsync(1);
  expect(read).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  stop();
});
