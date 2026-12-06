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

function stored(
  run: (bus: PheromoneBus, store: TaskStore, clock: FakeClock, path: string) => void,
): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-fail-authority-")), "tasks.sqlite"),
    store = new TaskStore(path),
    clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, { store }), store, clock, path);
  } finally {
    store.close();
  } // Retain SQLite fixtures; no deletion or process execution.
}

it.each(["peer", "completed"] as const)(
  "does not overwrite the durable %s winner with an old worker failure",
  (winner) =>
    stored((bus, store) => {
      const task = bus.submit({ title: "warm failure" }),
        lease = bus.claim(task.id, "old");
      store.append({
        command: "durable winner",
        recordedAt: 100,
        facts: [
          {
            kind: "task.patch",
            id: task.id,
            ...(winner === "peer"
              ? {
                  set: {
                    lease: { agentId: "peer", generation: lease.generation + 1, expiresAt: 5000 },
                    nextGeneration: lease.generation + 1,
                  },
                }
              : {
                  set: {
                    status: "completed" as const,
                    acceptanceMet: true,
                    acceptanceGeneration: lease.generation,
                  },
                  clear: ["lease" as const],
                }),
          },
        ],
        events: [],
      });
      const before = store.getProjection("task", task.id),
        watermark = store.watermarks,
        listener = vi.fn();
      bus.subscribe(undefined, listener);
      expect(() => bus.fail(task.id, "old", lease.generation, "late failure")).toThrow(BusError);
      expect(store.getProjection("task", task.id)).toEqual(before);
      expect(store.watermarks).toEqual(watermark);
      expect(listener).not.toHaveBeenCalled();
      expect(bus.submit({ title: "ordinary rejection did not freeze" }).status).toBe("pending");
    }),
);

it("checks lease expiry after acquiring the actual write transaction", () =>
  stored((bus, store, clock) => {
    const task = bus.submit({ title: "expires at BEGIN" }),
      lease = bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks,
      listener = vi.fn();
    bus.subscribe(undefined, listener);
    const original = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      original.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") clock.advance(120);
    });
    try {
      expect(() => bus.fail(task.id, "worker", lease.generation, "too late")).toThrow(BusError);
    } finally {
      spy.mockRestore();
    }
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
  }));

it("honors a durable same-owner renewal instead of rejecting its stale warm expiry", () =>
  stored((bus, store, clock) => {
    const task = bus.submit({ title: "renewed authority" }),
      lease = bus.claim(task.id, "worker");
    store.append({
      command: "durable renewal",
      recordedAt: 100,
      facts: [
        {
          kind: "task.patch",
          id: task.id,
          set: { lease: { agentId: lease.agentId, generation: lease.generation, expiresAt: 700 } },
        },
      ],
      events: [],
    });
    clock.advance(150);
    const watermark = store.watermarks,
      observed: unknown[] = [];
    bus.subscribe(undefined, () => observed.push(bus.taskGet(task.id)));
    bus.fail(task.id, "worker", lease.generation, "genuine failure");
    expect(store.getProjection("task", task.id)).toMatchObject({
      value: { status: "failed", failure: "genuine failure" },
      terminalRecordedAt: 250,
    });
    expect(store.watermarks).toEqual({
      lastJournalSeq: watermark.lastJournalSeq + 1,
      lastBusSeq: watermark.lastBusSeq + 1,
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ task: { status: "failed", failure: "genuine failure" } });
    expect(observed[0]).not.toHaveProperty("lease");
  }));

it("rolls back a late SQL failure, keeps the lease and retains the original storage cause", () =>
  stored((bus, store, _clock, path) => {
    const task = bus.submit({ title: "failure commit fault" }),
      lease = bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks,
      listener = vi.fn();
    const native = new DatabaseSync(path);
    try {
      native.exec(
        "CREATE TRIGGER fail_failure BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='task.fail') AND EXISTS (SELECT 1 FROM tasks WHERE json_extract(payload,'$.status')='failed') BEGIN SELECT RAISE(ABORT, 'failure fault'); END;",
      );
    } finally {
      native.close();
    }
    bus.subscribe(undefined, listener);
    let failure: unknown;
    try {
      bus.fail(task.id, "worker", lease.generation, "failure");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    expect((failure as BusStorageError).cause).toBeInstanceOf(Error);
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.lastSeq()).toThrow(failure as BusStorageError);
  }));
