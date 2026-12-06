import { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { connectMcpClient } from "@codant/api/mcp-ipc";
import type { ModelCapacityState } from "@codant/api/model-capacity-client";
import { capacityActivityText } from "../src/capacity-display.js";
import { createHuntProgress, huntCapacityActivity } from "../src/hunt-capacity.js";

const root = { instanceId: "daemon-a", taskId: "root", rootTaskId: "root" };
const group: ModelCapacityState["data"][number] = {
  kind: "group",
  id: "group",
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
  context: { purpose: "subtask", rootTaskId: "root", taskId: "root" },
  groupIds: ["group"],
  phase: "queued",
  deadlineAt: null,
  demand: "unknown",
};
function state(data: ModelCapacityState["data"] = [group, request], seq = "1"): ModelCapacityState {
  return {
    instanceId: "daemon-a",
    snapshotId: "10000000-0000-4000-8000-000000000002",
    seq,
    configRevision: 1,
    observedAt: 100,
    startupUntilAt: 160,
    status: "ready",
    totals: {
      groups: data.filter((row) => row.kind === "group").length,
      requests: data.filter((row) => row.kind === "request").length,
    },
    bodies: { count: 0, bytes: 0 },
    data,
  };
}

function coolingGroup(
  id: string,
  notBeforeAt: number | null,
  reason: "rate-limit" | "overloaded" = "rate-limit",
): typeof group {
  return { ...group, id, cooldown: { reason, phase: "cooling", notBeforeAt, probeActive: false } };
}

// An in-memory Writable-shaped port: only its own callbacks and drain are controlled.
class GateOutput extends EventEmitter {
  readonly frames: string[] = [];
  readonly callbacks: ((error?: Error) => void)[] = [];
  write(chunk: string, callback: (error?: Error) => void): boolean {
    this.frames.push(chunk);
    this.callbacks.push(callback);
    return false;
  }
  complete(): void {
    const callback = this.callbacks.shift();
    if (!callback) throw new Error("No original in-memory write");
    callback();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("attributes only queued root or child requests with matching root, purpose, instance and complete groups", () => {
  expect(huntCapacityActivity(state(), root, 110_000)).toMatchObject({
    taskId: "root",
    phase: "queued",
    untilAt: 160,
  });
  const child = { ...request, context: { ...request.context, taskId: "child" } };
  expect(huntCapacityActivity(state([group, child]), root, 161_000)).toMatchObject({
    taskId: "child",
    phase: "queued",
    untilAt: null,
  });
  expect(
    huntCapacityActivity(state([group, child]), { ...root, taskId: "other-child" }),
  ).toBeUndefined();
  expect(
    huntCapacityActivity(state([group, child]), { ...root, instanceId: "daemon-b" }),
  ).toBeUndefined();
  expect(huntCapacityActivity(state([child]), root)).toBeUndefined();
  for (const phase of ["held", "sent", "closing"] as const)
    expect(huntCapacityActivity(state([group, { ...request, phase }]), root)).toBeUndefined();
  for (const context of [
    { purpose: "subtask" as const, rootTaskId: "other", taskId: "root" },
    { purpose: "subtask" as const, rootTaskId: "root" },
    { purpose: "search" as const, rootTaskId: "root", taskId: "root" },
  ])
    expect(huntCapacityActivity(state([group, { ...request, context }]), root)).toBeUndefined();
  expect(
    huntCapacityActivity(state([{ ...group, blockedReason: "quota" }, child]), root),
  ).toMatchObject({
    taskId: "child",
    phase: "blocked",
    reason: "quota",
  });
});

it("uses the latest gate per hunt request and the earliest parallel bound", () => {
  const groups = [coolingGroup("first", 120), coolingGroup("last", 190, "overloaded")];
  const parent = { ...request, groupIds: ["first", "last"] };
  const alone = state([...groups, parent]);
  expect(huntCapacityActivity(alone, root, 110_000)).toEqual({
    taskId: "root",
    phase: "cooling",
    reason: "overloaded",
    untilAt: 190,
  });
  expect(huntCapacityActivity({ ...alone, startupUntilAt: 200 }, root, 110_000)).toEqual({
    taskId: "root",
    phase: "queued",
    untilAt: 200,
  });

  const child = {
    ...request,
    requestId: "2",
    context: { ...request.context, taskId: "child" },
    groupIds: ["child-group"],
  };
  const concurrent = state([...groups, coolingGroup("child-group", 170), parent, child]);
  const hint = huntCapacityActivity(concurrent, root, 110_000);
  expect(hint).toEqual({ taskId: "child", phase: "cooling", reason: "rate-limit", untilAt: 170 });
  expect(capacityActivityText(hint)).toMatchInlineSnapshot(
    `"模型容量冷却中 · 临时限流 · 可再次准入时间 1970-01-01T00:02:50.000Z · 任务 \"child\""`,
  );
});

it("keeps a hunt cooldown undated without hiding a dated parallel request", () => {
  const unknown = coolingGroup("unknown", null, "overloaded");
  const parent = { ...request, groupIds: ["group", "unknown"] };
  const groups = [coolingGroup("group", 190), unknown];
  expect(huntCapacityActivity(state([...groups, parent]), root, 110_000)).toEqual({
    taskId: "root",
    phase: "cooling",
    reason: "overloaded",
    untilAt: null,
  });
  const child = { ...request, requestId: "2", context: { ...request.context, taskId: "child" } };
  expect(huntCapacityActivity(state([...groups, parent, child]), root, 110_000)).toEqual({
    taskId: "child",
    phase: "cooling",
    reason: "rate-limit",
    untilAt: 190,
  });
});

it("ignores expired hunt cooldown dates and half-open probe dates", () => {
  const expired = state([coolingGroup("group", 120), request]);
  expect(huntCapacityActivity(expired, root, 140_000)).toEqual({
    taskId: "root",
    phase: "queued",
    untilAt: 160,
  });
  expect(huntCapacityActivity({ ...expired, observedAt: 170 }, root, 110_000)).toEqual({
    taskId: "root",
    phase: "queued",
    untilAt: null,
  });
  const halfOpen: typeof group = {
    ...group,
    cooldown: { reason: "rate-limit", phase: "half-open", notBeforeAt: 220, probeActive: true },
  };
  expect(huntCapacityActivity(state([halfOpen, request]), root, 180_000)).toEqual({
    taskId: "root",
    phase: "queued",
    untilAt: null,
  });
});

it("discards an older snapshot and a late result after the original connection ends", async () => {
  const first = Promise.withResolvers<ModelCapacityState>();
  const second = Promise.withResolvers<ModelCapacityState>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const close = vi.fn();
  const changed = vi.fn((notice: { seq: string }) => notice.seq);
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-a",
    capacity: { read, changed },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const controller = new AbortController();
  progress.observe({ ...root, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  const call = vi.mocked(connect).mock.calls[0]?.[1];
  expect(call?.capacityOnly).toBe(true);
  call?.onCapacityChanged?.({ seq: "2" });
  first.resolve(state(undefined, "1"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(output.frames).toHaveLength(0);
  expect(read).toHaveBeenCalledTimes(2);
  controller.abort();
  second.resolve(state(undefined, "2"));
  await vi.advanceTimersByTimeAsync(1);
  expect(output.frames).toHaveLength(0);
  expect(close).toHaveBeenCalledOnce();
  progress.close();
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
});

it("does not read a replacement daemon's capacity", async () => {
  const read = vi.fn();
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-b",
    capacity: { read },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const controller = new AbortController();
  progress.observe({ ...root, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(read).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  progress.close();
});

it("keeps a neutral wait when an older daemon does not support the optional observer", async () => {
  vi.setSystemTime(new Date("2026-11-07T04:00:00.000Z"));
  const connect = vi
    .fn()
    .mockRejectedValue(new Error("unsupported")) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const controller = new AbortController();
  progress.observe({ ...root, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(15_010);
  expect(output.frames).toHaveLength(1);
  expect(output.frames[0]).toMatchInlineSnapshot(`
    "已受理，等待任务更新；原因未确认，请勿重复提交。（观察于 2026-11-07T04:00:15.000Z，状态可能已变化）
    "
  `);
  expect(controller.signal.aborted).toBe(false);
  progress.close();
  output.complete();
  output.emit("drain");
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
  expect(output.listenerCount("drain")).toBe(0);
});

it("refreshes a capacity hint displaced by a task event instead of displaying the stale hint", async () => {
  const first = Promise.withResolvers<ModelCapacityState>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(state(undefined, "2"));
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-a",
    capacity: { read, changed: vi.fn() },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const origin = new AbortController();
  progress.observe({ ...root, signal: origin.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  first.resolve(state(undefined, "1"));
  await Promise.resolve();
  await Promise.resolve();
  expect(output.frames).toHaveLength(0);
  progress.event();
  await vi.advanceTimersByTimeAsync(1001);
  expect(read).toHaveBeenCalledTimes(2);
  expect(output.frames).toHaveLength(1);
  progress.close();
  output.complete();
  output.emit("drain");
  expect(close).toHaveBeenCalledOnce();
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("drain")).toBe(0);
});

it("keeps consecutive approvals paused until the original hint callback and drain both finish", async () => {
  const read = vi.fn().mockResolvedValue(state());
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-a",
    capacity: { read, changed: vi.fn() },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const origin = new AbortController();
  progress.observe({ ...root, signal: origin.signal });
  await vi.advanceTimersByTimeAsync(10);
  expect(output.frames).toHaveLength(1);
  const a = new AbortController(),
    b = new AbortController();
  let aFinished = false,
    bFinished = false;
  const first = progress.pause(a.signal).then((value) => {
    aFinished = true;
    return value;
  });
  const second = progress.pause(b.signal).then((value) => {
    bFinished = true;
    return value;
  });
  output.complete();
  await Promise.resolve();
  expect(aFinished || bFinished).toBe(false);
  output.emit("drain");
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  progress.resume();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(output.frames).toHaveLength(1);
  progress.resume();
  progress.close();
  expect(close).toHaveBeenCalledOnce();
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
  expect(output.listenerCount("drain")).toBe(0);
});

it("aborts an approval wait without displaying a late hint or cancelling the task", async () => {
  const read = vi.fn().mockResolvedValue(state());
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-a",
    capacity: { read, changed: vi.fn() },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const origin = new AbortController();
  progress.observe({ ...root, signal: origin.signal });
  await vi.advanceTimersByTimeAsync(10);
  expect(output.frames).toHaveLength(1);
  const approval = new AbortController();
  const waiting = progress.pause(approval.signal);
  approval.abort();
  expect(await waiting).toBe(false);
  progress.resume();
  output.complete();
  output.emit("drain");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(output.frames).toHaveLength(1);
  expect(origin.signal.aborted).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  progress.close();
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
});

it("refuses an approval frame when the original hint output closes before or during pause", async () => {
  const read = vi.fn().mockResolvedValue(state());
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({
    instanceId: "daemon-a",
    capacity: { read, changed: vi.fn() },
    close,
  }) as unknown as typeof connectMcpClient;
  const output = new GateOutput();
  const progress = createHuntProgress({ output: output as unknown as Writable, connect });
  const origin = new AbortController();
  progress.observe({ ...root, signal: origin.signal });
  await vi.advanceTimersByTimeAsync(10);
  expect(output.frames).toHaveLength(1);
  const approval = new AbortController();
  const inFlight = progress.pause(approval.signal);
  output.emit("close");
  expect(await inFlight).toBe(false);
  progress.resume();
  const next = new AbortController();
  expect(await progress.pause(next.signal)).toBe(false);
  progress.resume();
  output.complete();
  output.emit("drain");
  expect(output.frames).toHaveLength(1);
  expect(close).toHaveBeenCalledOnce();
  progress.close();
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
  expect(output.listenerCount("drain")).toBe(0);
});
