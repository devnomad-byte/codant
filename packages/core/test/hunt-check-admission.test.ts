import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginHuntCheckAction } from "../src/ant/hunt-check-admission.js";
import { ActionResourceConflict } from "../src/bus/action-commands.js";
import type { ActionIdentity } from "../src/bus/action-commands.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  try {
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function fixture(store?: TaskStore) {
  const bus = new PheromoneBus(new FakeClock(100), store ? { store } : {});
  const add = (agentId: string) => {
    const { id } = bus.submit({ title: agentId });
    const { generation } = bus.claim(id, agentId);
    const identity: ActionIdentity = {
      actionId: `check-${agentId}`,
      agentId,
      generation,
      fingerprint: "a".repeat(64),
    };
    const approvalId = `approval-${agentId}`;
    const approval = { ...identity, approvalId, ownerId: "reviewer" };
    bus.requestApproval(id, { ...approval, expiresAt: 130 });
    bus.decideApproval(id, { ...approval, decision: "approved" });
    return {
      taskId: id,
      identity,
      permit: { kind: "approval", approvalId } as const,
      signal: new AbortController().signal,
      resourceWaitMs: 100,
      verify: vi.fn(async () => {}),
      bus,
    };
  };
  const holder = add("holder");
  bus.beginAction(
    holder.taskId,
    { ...holder.identity, kind: "bash", resources: [{ kind: "global" }] },
    holder.permit,
  );
  return { bus, add, holder };
}

it("admits one waiting checker per confirmed settlement with the original approvals", async () => {
  const { bus, add, holder } = fixture();
  const checks = [add("second"), add("third")];
  const pending = checks.map((check) => beginHuntCheckAction(check).then(() => check));
  await Promise.resolve();
  const before = checks.map(({ taskId }) => bus.executionControl(taskId));
  expect(before.map((item) => item?.approval?.state)).toEqual(["decided", "decided"]);
  expect(before.some((item) => item?.activeAction)).toBe(false);

  bus.settleAction(holder.taskId, { ...holder.identity, outcome: "failed" });
  const first = await Promise.race(pending);
  expect(bus.executionControl(first.taskId)?.activeAction?.actionId).toBe(first.identity.actionId);
  const remaining = checks.find((check) => check !== first);
  expect(remaining && bus.executionControl(remaining.taskId)?.activeAction).toBeUndefined();
  bus.settleAction(first.taskId, { ...first.identity, outcome: "succeeded" });
  await Promise.all(pending);
  expect(remaining?.verify.mock.calls.length).toBeGreaterThan(1);
  expect(remaining && bus.executionControl(remaining.taskId)?.activeAction?.actionId).toBe(
    remaining?.identity.actionId,
  );
});

it("rejects an unknown close while its original action still holds the resource", async () => {
  const { bus, add, holder } = fixture();
  const next = add("second");
  const failed = expect(beginHuntCheckAction(next)).rejects.toBeInstanceOf(ActionResourceConflict);
  await Promise.resolve();
  bus.settleAction(holder.taskId, { ...holder.identity, outcome: "unknown" });
  await failed;
  expect(bus.executionControl(holder.taskId)?.activeAction?.actionId).toBe(
    holder.identity.actionId,
  );
  expect(bus.executionControl(next.taskId)?.activeAction).toBeUndefined();
  expect(next.verify).toHaveBeenCalledTimes(1);
});

it.each(["cancel", "timeout"] as const)("stops waiting on %s without dispatch", async (reason) => {
  const { bus, add, holder } = fixture();
  const controller = new AbortController();
  const current = { ...add("second"), signal: controller.signal };
  const pending = beginHuntCheckAction(current);
  await Promise.resolve();
  const abort = new Error("checker cancelled");
  const rejected =
    reason === "cancel"
      ? expect(pending).rejects.toBe(abort)
      : expect(pending).rejects.toBeInstanceOf(ActionResourceConflict);
  if (reason === "cancel") controller.abort(abort);
  else await vi.advanceTimersByTimeAsync(100);
  await rejected;
  bus.settleAction(holder.taskId, { ...holder.identity, outcome: "succeeded" });
  expect(bus.executionControl(current.taskId)?.activeAction).toBeUndefined();
  expect(current.verify).toHaveBeenCalledTimes(1);
});

it("rechecks the candidate and original bus authority after waking", async () => {
  const { bus, add, holder } = fixture();
  const candidate = add("changed");
  const cancelled = add("revoked");
  const change = new Error("candidate changed");
  candidate.verify.mockResolvedValueOnce().mockRejectedValueOnce(change);
  const pending = [
    expect(beginHuntCheckAction(candidate)).rejects.toBe(change),
    expect(beginHuntCheckAction(cancelled)).rejects.toMatchObject({ code: "invalidTaskState" }),
  ];
  await Promise.resolve();
  bus.requestCancel(cancelled.taskId, "request while check is waiting");
  bus.settleAction(holder.taskId, { ...holder.identity, outcome: "succeeded" });
  await Promise.all(pending);
  expect(bus.executionControl(candidate.taskId)?.activeAction).toBeUndefined();
  expect(bus.executionControl(cancelled.taskId)?.activeAction).toBeUndefined();
});

it("keeps immediate conflicts for ordinary commands and does not wait on non-conflict errors", async () => {
  const { add } = fixture();
  const next = add("ordinary");
  await expect(beginHuntCheckAction({ ...next, resourceWaitMs: 0 })).rejects.toBeInstanceOf(
    ActionResourceConflict,
  );
  await expect(
    beginHuntCheckAction({ ...next, permit: { kind: "approval", approvalId: "wrong" } }),
  ).rejects.toThrow("Action has no matching approval");
});

it("installs original SQLite settlement before starting the waiting checker", async () => {
  const store = new TaskStore(
    join(mkdtempSync(join(tmpdir(), "codant-check-admission-")), "tasks.sqlite"),
  );
  const stop = new AbortController();
  let pending: Promise<void> | undefined;
  try {
    const { bus, add, holder } = fixture(store);
    const next = add("durable");
    pending = beginHuntCheckAction({ ...next, signal: stop.signal });
    await Promise.resolve();
    const before = store.getProjection("task", next.taskId);
    expect(before?.kind === "task" && before.value.execution?.activeAction).toBeUndefined();
    bus.settleAction(holder.taskId, { ...holder.identity, outcome: "succeeded" });
    await pending;
    const original = store.getProjection("task", holder.taskId);
    const admitted = store.getProjection("task", next.taskId);
    expect(original?.kind === "task" && original.value.execution?.receipt?.outcome).toBe(
      "succeeded",
    );
    expect(admitted?.kind === "task" && admitted.value.execution?.activeAction?.actionId).toBe(
      next.identity.actionId,
    );
    bus.settleAction(next.taskId, { ...next.identity, outcome: "succeeded" });
  } finally {
    stop.abort();
    try {
      await pending?.catch(() => undefined);
    } finally {
      store.close();
    }
  }
});
