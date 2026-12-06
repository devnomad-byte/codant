import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { InternalFact } from "../src/bus/journal.js";
import { BusError } from "../src/bus/signals.js";
import type { BusLimits, Signal } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

function fixture(
  run: (bus: PheromoneBus, store: TaskStore, clock: FakeClock, path: string) => void,
  limits: Partial<BusLimits> = {},
): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-signal-authority-")), "tasks.sqlite");
  const store = new TaskStore(path),
    clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, { store, limits }), store, clock, path);
  } finally {
    store.close();
  }
} // Retain isolated fixtures; no process execution or deletion.

function seed(store: TaskStore, ...facts: InternalFact[]): void {
  store.append({ command: "durable peer", recordedAt: 100, facts, events: [] });
}

function peerSignal(taskId: string, type: Signal["type"] = "trail"): InternalFact {
  return {
    kind: "signal.add",
    signal: {
      id: "peer-signal",
      taskId,
      type,
      depositor: "peer",
      amount: 1,
      depositedAt: 0,
      expiresAt: type === "alarm" ? 99 : 1000,
    },
  };
}

it.each(["deposit", "external", "resolve"] as const)(
  "%s rejects a durable owner over its warm cache",
  (operation) =>
    fixture((bus, store) => {
      const task = bus.submit({ title: "durable owner" });
      let alarmId = "";
      if (operation !== "external") {
        bus.claim(task.id, "old");
        if (operation === "resolve") alarmId = bus.deposit(task.id, "old", 1, "alarm", 1).id;
      }
      seed(store, {
        kind: "task.patch",
        id: task.id,
        set: {
          status: "running",
          nextGeneration: 2,
          lease: { agentId: "peer", generation: 2, expiresAt: 500 },
        },
      });
      const before = store.getProjection("task", task.id),
        seq = bus.lastSeq();
      const signals = store.scanProjections("signal", 0, 100),
        watermark = store.watermarks;
      expect(() => {
        if (operation === "deposit") bus.deposit(task.id, "old", 1, "trail", 1);
        else if (operation === "external") bus.depositExternal(task.id, "observer", "trail", 1);
        else bus.resolveAlarm(alarmId, "old", 1);
      }).toThrow(BusError);
      expect(store.getProjection("task", task.id)).toEqual(before);
      expect(store.scanProjections("signal", 0, 100)).toEqual(signals);
      if (operation === "deposit") {
        expect(bus.lastSeq()).toBe(seq + 1);
        expect(bus.subscribe(seq + 1, () => undefined).replay).toMatchObject([
          { kind: "signal/rejected", reason: "staleLease" },
        ]);
      } else expect(store.watermarks).toEqual(watermark);
      expect(bus.submit({ title: "usable after rejection" }).status).toBe("pending");
    }),
);

it.each(["deposit", "external", "claim"] as const)(
  "%s counts uncached durable signals against storage capacity",
  (operation) =>
    fixture(
      (bus, store) => {
        const task = bus.submit({ title: "durable storage capacity" });
        if (operation === "deposit") bus.claim(task.id, "worker");
        seed(store, peerSignal(task.id));
        const before = store.getProjection("task", task.id),
          seq = bus.lastSeq();
        expect(() => {
          if (operation === "deposit") bus.deposit(task.id, "worker", 1, "success", 1);
          else if (operation === "external") bus.depositExternal(task.id, "observer", "success", 1);
          else bus.claim(task.id, "worker");
        }).toThrow(/stored-signal limit/);
        expect(store.getProjection("task", task.id)).toEqual(before);
        expect(bus.taskGet(task.id).signals).toHaveLength(operation === "deposit" ? 2 : 1);
        expect(bus.lastSeq()).toBe(seq + (operation === "deposit" ? 1 : 0));
      },
      { storedSignalsPerTask: operation === "deposit" ? 2 : 1 },
    ),
);

it.each(["deposit", "external"] as const)("%s counts uncached durable concentration", (operation) =>
  fixture(
    (bus, store) => {
      const task = bus.submit({ title: "durable concentration" });
      if (operation === "deposit") bus.claim(task.id, "worker");
      seed(store, peerSignal(task.id));
      expect(() =>
        operation === "deposit"
          ? bus.deposit(task.id, "worker", 1, "trail", 1)
          : bus.depositExternal(task.id, "observer", "trail", 1),
      ).toThrow(/Effective concentration/);
      expect(bus.effectiveConcentrations(task.id).trail).toBe(1);
      expect(bus.depositedTotals(task.id).trail).toBe(1);
    },
    { effectiveCapPerType: 1 },
  ),
);

it.each(["complete", "release"] as const)(
  "%s cannot ignore an expired unresolved alarm on a cold descendant",
  (operation) =>
    fixture((bus, store) => {
      const root = bus.submit({ title: "cold descendants" });
      bus.claim(root.id, "worker");
      bus.setAcceptance(root.id, "worker", 1);
      seed(
        store,
        {
          kind: "task.create",
          task: {
            id: "cold-child",
            rootTaskId: root.id,
            parentTaskId: root.id,
            title: "cold child",
            acceptance: "done",
            acceptanceMet: false,
            status: "completed",
            dependencies: [],
            nextGeneration: 0,
            createdAt: 100,
            updatedAt: 100,
          },
        },
        peerSignal("cold-child", "alarm"),
      );
      const before = store.getProjection("task", root.id),
        watermark = store.watermarks;
      if (operation === "complete") {
        expect(() => bus.complete(root.id, "worker", 1)).toThrow(/not ready for completion/);
        expect(store.getProjection("task", root.id)).toEqual(before);
        expect(store.watermarks).toEqual(watermark);
      } else {
        bus.release(root.id, "worker", 1);
        expect(store.getProjection("task", root.id)).toHaveProperty("value.status", "pending");
      }
      expect(bus.unresolvedAlarms("cold-child")).toEqual(["peer-signal"]);
    }),
);

it("does not confuse a sibling alarm with the target's descendants", () =>
  fixture((bus) => {
    const root = bus.submit({ title: "sibling scope" });
    bus.claim(root.id, "parent");
    const [target, sibling] = bus.decompose(root.id, "parent", 1, [
      { title: "target" },
      { title: "sibling" },
    ]);
    if (!target || !sibling) throw new Error("Expected sibling tasks");
    bus.depositExternal(sibling.id, "observer", "alarm", 1);
    bus.claim(target.id, "worker");
    bus.complete(target.id, "worker", 1);
    expect(bus.taskGet(target.id).task.status).toBe("completed");
    expect(bus.unresolvedAlarms(sibling.id)).toHaveLength(1);
  }));

it("samples lease expiry after BEGIN and commits only its rejection audit", () =>
  fixture((bus, store, clock) => {
    const task = bus.submit({ title: "late lock" });
    bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      seq = bus.lastSeq();
    const exec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      exec.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") clock.advance(120);
    });
    try {
      expect(() => bus.deposit(task.id, "worker", 1, "trail", 1)).toThrow(/does not hold/);
    } finally {
      spy.mockRestore();
    }
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(bus.lastSeq()).toBe(seq + 1);
    expect(store.readJournal(store.watermarks.lastJournalSeq, 1)[0]).toMatchObject({
      command: "signal.deposit",
      facts: [],
    });
  }));

it("rolls back a late rejection-audit SQL fault and keeps the first storage cause", () =>
  fixture((bus, store, _clock, path) => {
    const task = bus.submit({ title: "audit fault" });
    bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks;
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    const native = new DatabaseSync(path);
    try {
      native.exec(
        "CREATE TRIGGER signal_fault BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='signal.deposit') BEGIN SELECT RAISE(ABORT, 'signal fault'); END;",
      );
    } finally {
      native.close();
    }
    let failure: unknown;
    try {
      bus.deposit(task.id, "worker", 1, "trail", 11);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    expect(failure).toMatchObject({ cause: { cause: { message: "signal fault" } } });
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.lastSeq()).toThrow(failure as BusStorageError);
  }));
