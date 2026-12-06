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

function fixture(
  run: (bus: PheromoneBus, store: TaskStore, clock: FakeClock, path: string) => void,
): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-lease-authority-")), "tasks.sqlite");
  const store = new TaskStore(path),
    clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, { store }), store, clock, path);
  } finally {
    store.close();
  }
} // Retain dedicated fixtures; no process execution or deletion.

it.each([
  ["renew", "peer"],
  ["renew", "completed"],
  ["release", "peer"],
  ["release", "completed"],
] as const)("%s cannot overwrite a durable %s winner with its warm lease", (operation, winner) =>
  fixture((bus, store) => {
    const task = bus.submit({ title: "durable winner" });
    const old = bus.claim(task.id, "old");
    store.append({
      command: "durable peer",
      recordedAt: 100,
      events: [],
      facts: [
        {
          kind: "task.patch",
          id: task.id,
          ...(winner === "peer"
            ? {
                set: {
                  nextGeneration: 2,
                  status: "running" as const,
                  lease: { agentId: "peer", generation: 2, expiresAt: 500 },
                },
              }
            : { set: { status: "completed" as const }, clear: ["lease" as const] }),
        },
      ],
    });
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks;
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    expect(() => bus[operation](task.id, "old", old.generation)).toThrow(BusError);
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(bus.submit({ title: "still usable" }).status).toBe("pending");
  }),
);

it.each(["renew", "release"] as const)("%s reads a durable same-generation renewal", (operation) =>
  fixture((bus, store, clock) => {
    const task = bus.submit({ title: "durable renewal" });
    bus.claim(task.id, "worker");
    store.append({
      command: "same generation renewal",
      recordedAt: 100,
      events: [],
      facts: [
        {
          kind: "task.patch",
          id: task.id,
          set: { lease: { agentId: "worker", generation: 1, expiresAt: 1000 } },
        },
      ],
    });
    clock.advance(150);
    const result = bus[operation](task.id, "worker", 1);
    const row = store.getProjection("task", task.id);
    if (operation === "renew") {
      expect(result).toEqual({ taskId: task.id, agentId: "worker", generation: 1, expiresAt: 370 });
      expect(row).toHaveProperty("value.lease.expiresAt", 370);
    } else {
      expect(row).toHaveProperty("value.status", "pending");
      expect(row).not.toHaveProperty("value.lease");
    }
    expect(store.readJournal(store.watermarks.lastJournalSeq, 1)[0]?.command).toBe(
      `lease.${operation}`,
    );
  }),
);

it.each(["renew", "release"] as const)(
  "%s rejects expiry at its own BEGIN without freezing",
  (operation) =>
    fixture((bus, store, clock) => {
      const task = bus.submit({ title: "late lock" });
      bus.claim(task.id, "worker");
      const before = store.getProjection("task", task.id),
        watermark = store.watermarks;
      const execute = DatabaseSync.prototype.exec;
      let begins = 0;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        execute.call(this, sql);
        if (sql === "BEGIN IMMEDIATE" && ++begins === 2) clock.advance(120);
      });
      try {
        expect(() => bus[operation](task.id, "worker", 1)).toThrow(BusError);
      } finally {
        spy.mockRestore();
      }
      expect(begins).toBe(2);
      expect(store.watermarks).toEqual(watermark);
      expect(store.getProjection("task", task.id)).toEqual(before);
      expect(bus.submit({ title: "after business rejection" }).status).toBe("pending");
    }),
);

it.each(["renew", "release"] as const)(
  "%s rolls back a late SQL fault without publishing",
  (operation) =>
    fixture((bus, store, _clock, path) => {
      const task = bus.submit({ title: "late SQL fault" });
      bus.claim(task.id, "worker");
      bus.setAcceptance(task.id, "worker", 1, "accepted");
      const before = store.getProjection("task", task.id),
        watermark = store.watermarks;
      const listener = vi.fn();
      bus.subscribe(undefined, listener);
      const native = new DatabaseSync(path);
      try {
        native.exec(
          `CREATE TRIGGER lease_fault BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='lease.${operation}') BEGIN SELECT RAISE(ABORT, 'lease fault'); END;`,
        );
      } finally {
        native.close();
      }
      let failure: unknown;
      try {
        bus[operation](task.id, "worker", 1);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(BusStorageError);
      expect(failure).toMatchObject({ cause: { cause: { message: "lease fault" } } });
      expect(store.getProjection("task", task.id)).toEqual(before);
      expect(store.watermarks).toEqual(watermark);
      expect(store.readJournal(watermark.lastJournalSeq + 1, 1)).toEqual([]);
      expect(listener).not.toHaveBeenCalled();
      expect(() => bus.lastSeq()).toThrow(failure as BusStorageError);
    }),
);
