import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

function stored(run: (bus: PheromoneBus, store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-request-cancel-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(new PheromoneBus(new FakeClock(100), { store }), store, path);
  } finally {
    store.close();
  } // Retain fixtures; no deletion or process execution.
}

it("persists a cancellation barrier without clearing the lease, action or real task state", () =>
  stored((bus, store) => {
    const task = bus.submit({ title: "active" });
    bus.claim(task.id, "worker");
    const identity = {
      actionId: "held",
      agentId: "worker",
      generation: 1,
      fingerprint: "a".repeat(64),
    };
    bus.beginAction(
      task.id,
      { ...identity, kind: "mcp", resources: [{ kind: "global" }] },
      { kind: "policy" },
    );
    bus.settleAction(task.id, { ...identity, outcome: "unknown", message: "no receipt" });
    const before = bus.taskGet(task.id),
      control = bus.executionControl(task.id),
      watermark = store.watermarks;
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    bus.requestCancel(task.id, "user stop");
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.executionControl(task.id)).toEqual({
      ...control,
      cancel: { requestedAt: 100, reason: "user stop" },
    });
    expect(store.watermarks).toEqual({
      lastJournalSeq: watermark.lastJournalSeq + 1,
      lastBusSeq: watermark.lastBusSeq,
    });
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.assertExecution(task.id, "worker", 1)).toThrow(BusError);
    bus.requestCancel(task.id, "duplicate cannot rewrite the request");
    expect(store.watermarks.lastJournalSeq).toBe(watermark.lastJournalSeq + 1);
    expect(bus.executionControl(task.id)?.cancel?.reason).toBe("user stop");
  }));

it("reads authoritative persisted control instead of the warm card and returns a detached value", () =>
  stored((bus, store) => {
    const task = bus.submit({ title: "warm" });
    store.append({
      command: "external barrier",
      recordedAt: 100,
      facts: [
        {
          kind: "task.patch",
          id: task.id,
          set: { execution: { version: 1, cancel: { requestedAt: 100, reason: "persisted" } } },
        },
      ],
      events: [],
    });
    const watermark = store.watermarks,
      first = bus.executionControl(task.id);
    expect(first?.cancel?.reason).toBe("persisted");
    if (first?.cancel) first.cancel.reason = "caller mutation";
    expect(bus.executionControl(task.id)?.cancel?.reason).toBe("persisted");
    expect(store.watermarks).toEqual(watermark);
    expect(bus.executionControl(bus.submit({ title: "legacy" }).id)).toBeUndefined();
  }));

it("rejects unknown and terminal requests as ordinary business errors", () => {
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "completed wins" });
  bus.claim(task.id, "worker");
  bus.complete(task.id, "worker", 1);
  const before = bus.state();
  for (const id of ["missing", task.id])
    expect(() => bus.requestCancel(id, "late")).toThrow(BusError);
  expect(bus.state()).toEqual(before);
  expect(bus.submit({ title: "still usable" }).status).toBe("pending");
});

it("does not publish cancellation or change persisted authority after a late SQL failure", () =>
  stored((bus, store, path) => {
    const task = bus.submit({ title: "late fault" });
    bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks;
    const native = new DatabaseSync(path);
    try {
      native.exec(
        "CREATE TRIGGER fail_cancel BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='execution.cancel') BEGIN SELECT RAISE(ABORT, 'request cancel fault'); END;",
      );
    } finally {
      native.close();
    }
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    let failure: unknown;
    try {
      bus.requestCancel(task.id, "stop");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.executionControl(task.id)).toThrow(failure as BusStorageError);
  }));
