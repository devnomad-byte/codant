import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { TaskStore } from "../src/bus/task-store.js";

it("persists only the original resident's stopped state without clearing its alarm", () => {
  const path = join(mkdtempSync(join(tmpdir(), "codant-resident-retirement-")), "tasks.sqlite");
  const clock = new FakeClock(100);
  const store = new TaskStore(path);
  let residentId = "";
  let userId = "";
  try {
    const bus = new PheromoneBus(clock, { store });
    const resident = bus.submit({ title: "nest-调度", acceptance: "常驻" });
    const lease = bus.claim(resident.id, "queen");
    const alarm = bus.deposit(resident.id, "queen", lease.generation, "alarm", 2, "保留");
    const user = bus.submit({ title: "nest-调度", acceptance: "用户任务" });
    const userLease = bus.claim(user.id, "queen");
    residentId = resident.id;
    userId = user.id;

    bus.retireResident(resident.id, lease.generation);
    expect(bus.taskGet(resident.id)).toMatchObject({
      task: { status: "cancelled", acceptanceMet: false },
    });
    expect(bus.taskGet(resident.id).lease).toBeUndefined();
    expect(bus.taskGet(resident.id).signals).toContainEqual(
      expect.objectContaining({ id: alarm.id, type: "alarm", note: "保留" }),
    );
    expect(
      bus.taskGet(resident.id).signals.find((signal) => signal.id === alarm.id)?.resolved,
    ).toBeUndefined();
    expect(bus.taskGet(user.id)).toMatchObject({
      task: { status: "claimed" },
      lease: { agentId: "queen", generation: userLease.generation },
    });
    bus.complete(user.id, "queen", userLease.generation, "用户任务已完成");
    const events = store.readEvents(1, 100);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "task/cancelled",
        taskId: resident.id,
        message: "蚁后常驻服务已停止",
      }),
    );
  } finally {
    store.close();
  }

  const reopened = new TaskStore(path);
  try {
    const bus = new PheromoneBus(clock, { store: reopened });
    expect(bus.taskGet(residentId).task.status).toBe("cancelled");
    expect(bus.taskGet(residentId).signals).toContainEqual(
      expect.objectContaining({ type: "alarm", note: "保留" }),
    );
    expect(bus.taskGet(userId).task.status).toBe("completed");
  } finally {
    reopened.close();
  }
});

it("rejects another owner, stale generation, descendants, approval and expired leases", () => {
  const clock = new FakeClock(100);
  const bus = new PheromoneBus(clock);
  const peer = bus.submit({ title: "nest-调度" });
  bus.claim(peer.id, "worker");
  const parent = bus.submit({ title: "parent" });
  const parentLease = bus.claim(parent.id, "queen");
  const [child] = bus.decompose(parent.id, "queen", parentLease.generation, [{ title: "child" }]);
  if (!child) throw new Error("missing child");
  const approval = bus.submit({ title: "approval" });
  const approvalLease = bus.claim(approval.id, "queen");
  bus.requestApproval(approval.id, {
    actionId: "action",
    agentId: "queen",
    generation: approvalLease.generation,
    fingerprint: "a".repeat(64),
    approvalId: "approval",
    ownerId: "connection",
  });
  const expired = bus.submit({ title: "expired" });
  const expiredLease = bus.claim(expired.id, "queen");
  const before = bus.lastSeq();
  expect(() => bus.retireResident(peer.id, 1)).toThrow();
  expect(() => bus.retireResident(parent.id, parentLease.generation)).toThrow();
  expect(() => bus.retireResident(approval.id, approvalLease.generation)).toThrow();
  expect(() => bus.retireResident(expired.id, expiredLease.generation + 1)).toThrow();
  expect(bus.lastSeq()).toBe(before);
  clock.advance(121);
  expect(() => bus.retireResident(expired.id, expiredLease.generation)).toThrow();
  expect(bus.lastSeq()).toBe(before);
  expect(bus.taskGet(child.id).task.status).toBe("pending");
});

it("freezes the bus if a committed retirement cannot be confirmed, without a second write", () => {
  const path = join(mkdtempSync(join(tmpdir(), "codant-resident-unknown-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    const bus = new PheromoneBus(new FakeClock(100), { store });
    const resident = bus.submit({ title: "resident" });
    const lease = bus.claim(resident.id, "queen");
    const append = store.append.bind(store);
    const write = vi.spyOn(store, "append").mockImplementation((input) => {
      append(input);
      throw new Error("commit receipt unavailable");
    });

    expect(() => bus.retireResident(resident.id, lease.generation)).toThrow(BusStorageError);
    expect(store.getProjection("task", resident.id)).toMatchObject({
      kind: "task",
      value: { status: "cancelled" },
    });
    expect(() => bus.retireResident(resident.id, lease.generation)).toThrow(BusStorageError);
    expect(write).toHaveBeenCalledOnce();
  } finally {
    store.close();
  }
});
