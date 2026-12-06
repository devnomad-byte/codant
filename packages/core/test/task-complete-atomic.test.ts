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
  run: (bus: PheromoneBus, store: TaskStore, path: string, clock: FakeClock) => void,
): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-complete-")), "tasks.sqlite");
  const store = new TaskStore(path),
    clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, { store }), store, path, clock);
  } finally {
    store.close();
  } // Retain every SQLite fixture; no cleanup.
}

it("commits accepted/released/completed as one command and preserves optional evidence", () =>
  stored((bus, store) => {
    const task = bus.submit({ title: "complete" });
    bus.claim(task.id, "worker");
    bus.appendEvidence(task.id, "review and checks");
    const watermark = store.watermarks;
    const states: unknown[] = [];
    bus.subscribe(undefined, () => states.push(bus.taskGet(task.id)));
    bus.complete(task.id, "worker", 1);
    expect(states).toHaveLength(3);
    for (const state of states) {
      expect(state).toMatchObject({
        task: { status: "completed", acceptanceMet: true, acceptanceEvidence: "review and checks" },
      });
      expect(state).not.toHaveProperty("lease");
    }
    expect(store.watermarks).toEqual({
      lastJournalSeq: watermark.lastJournalSeq + 1,
      lastBusSeq: watermark.lastBusSeq + 3,
    });
    expect(store.readEvents(watermark.lastBusSeq + 1, 3).map((event) => event.kind)).toEqual([
      "task/accepted",
      "lease/released",
      "task/statusChanged",
    ]);
    expect(store.getProjection("task", task.id)).toHaveProperty("value.acceptanceGeneration", 1);
  }));

it.each(["dependency", "alarm", "active action", "foreign generation"])(
  "rejects %s without changing the lease or acceptance",
  (kind) => {
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "not ready" });
    bus.claim(task.id, "worker");
    if (kind === "dependency") bus.decompose(task.id, "worker", 1, [{ title: "child" }]);
    if (kind === "alarm") bus.deposit(task.id, "worker", 1, "alarm", 1);
    if (kind === "active action")
      bus.beginAction(
        task.id,
        {
          actionId: "active",
          agentId: "worker",
          generation: 1,
          fingerprint: "a".repeat(64),
          kind: "file",
          resources: [{ kind: "global" }],
        },
        { kind: "policy" },
      );
    const before = bus.taskGet(task.id),
      seq = bus.lastSeq();
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    expect(() =>
      bus.complete(task.id, "worker", kind === "foreign generation" ? 2 : 1, "premature"),
    ).toThrow(BusError);
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.lastSeq()).toBe(seq);
    expect(listener).not.toHaveBeenCalled();
    expect(bus.submit({ title: "business rejection does not freeze" }).status).toBe("pending");
  },
);

it.each(["cancel", "blocked"] as const)(
  "reads the persisted ancestor %s inside the completion transaction",
  (kind) =>
    stored((bus, store) => {
      const parent = bus.submit({ title: "parent" });
      bus.claim(parent.id, "parent-worker");
      const child = bus.decompose(parent.id, "parent-worker", 1, [{ title: "child" }])[0];
      if (!child) throw new Error("Missing child");
      bus.claim(child.id, "worker");
      store.append({
        command: "ancestor fence",
        recordedAt: 100,
        facts: [
          {
            kind: "task.patch",
            id: parent.id,
            set: {
              execution: {
                version: 1,
                ...(kind === "cancel"
                  ? { cancel: { requestedAt: 100, reason: "stop" } }
                  : { blocked: { at: 100, reason: "leaseLost" as const, message: "lost" } }),
              },
            },
          },
        ],
        events: [],
      });
      const before = store.getProjection("task", child.id),
        watermark = store.watermarks;
      expect(() => bus.complete(child.id, "worker", 1)).toThrow(BusError);
      expect(store.getProjection("task", child.id)).toEqual(before);
      expect(store.watermarks).toEqual(watermark);
    }),
);

it("rechecks an expiring lease after BEGIN without changing persisted state", () =>
  stored((bus, store, _path, clock) => {
    const task = bus.submit({ title: "expiry at write lock" });
    bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks;
    const native = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      native.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") clock.advance(120);
    });
    try {
      expect(() => bus.complete(task.id, "worker", 1)).toThrow(BusError);
    } finally {
      spy.mockRestore();
    }
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
  }));

it("rolls back a late SQL failure without releasing the original lease or notifying", () =>
  stored((bus, store, path) => {
    const task = bus.submit({ title: "late fault" });
    bus.claim(task.id, "worker");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks;
    const fault = new DatabaseSync(path);
    try {
      fault.exec(`CREATE TRIGGER fail_complete BEFORE UPDATE ON meta
    WHEN EXISTS (SELECT 1 FROM journal WHERE command='task.complete')
    AND EXISTS (SELECT 1 FROM tasks WHERE json_extract(payload,'$.status')='completed')
    BEGIN SELECT RAISE(ABORT, 'late completion fault'); END;`);
    } finally {
      fault.close();
    }
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    expect(() => bus.complete(task.id, "worker", 1, "validated")).toThrow(BusStorageError);
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.lastSeq()).toThrow(BusStorageError);
  }));
