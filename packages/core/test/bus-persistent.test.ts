import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-persistent-bus-")), "tasks.sqlite");
  reopen(path, (store) => run(store, path)); // Dedicated files remain available for inspection.
}
function reopen(path: string, run: (store: TaskStore) => void): void {
  const store = new TaskStore(path);
  try {
    run(store);
  } finally {
    store.close();
  }
}

describe("DDD04 B2g2 persistent public bus", () => {
  it("restores original identities twice, invalidates execution and continues the event watermark", () =>
    fixture((store, path) => {
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock, { store });
      bus.registerAgent({ id: "worker", caste: "worker" });
      const root = bus.submit({ title: "root" });
      bus.claim(root.id, "worker");
      const [child] = bus.decompose(root.id, "worker", 1, [{ title: "child" }]);
      if (!child) throw new Error("Expected child");
      bus.claim(child.id, "worker");
      const alarm = bus.deposit(child.id, "worker", 1, "alarm", 2);
      bus.resolveAlarm(alarm.id, "worker", 1);
      bus.setAcceptance(root.id, "worker", 1, "original evidence");
      bus.setAgentStatus("worker", "busy", child.id);
      const seq = bus.lastSeq();
      store.close();
      let recoveredSeq = 0;
      let recoveredJournal = 0;
      reopen(path, (next) => {
        const restored = new PheromoneBus(new FakeClock(200), {
          store: next,
          limits: { eventLogCapacity: 3 },
        });
        expect(restored.taskGet(root.id).task).toMatchObject({
          id: root.id,
          dependencies: [child.id],
          status: "failed",
          failure: "进程中断，结果待核查",
          acceptanceEvidence: "original evidence",
        });
        expect(restored.taskGet(child.id)).toMatchObject({
          task: { rootTaskId: root.id, parentTaskId: root.id },
          signals: expect.arrayContaining([
            expect.objectContaining({ id: alarm.id, resolved: { by: "worker", at: 100 } }),
          ]),
        });
        expect(restored.taskGet(root.id).lease).toBeUndefined();
        expect(next.getProjection("task", root.id)).toHaveProperty("value.nextGeneration", 1);
        expect(restored.state().agents).toMatchObject([{ id: "worker", status: "stopped" }]);
        expect(restored.state().agents[0]).not.toHaveProperty("currentTaskId");
        expect(restored.lastSeq()).toBe(seq + 3);
        expect(
          restored.subscribe(seq + 1, () => undefined).replay.map((event) => event.seq),
        ).toEqual([seq + 1, seq + 2, seq + 3]);
        expect(() => restored.deposit(root.id, "worker", 1, "trail", 1)).toThrow(BusError);
        recoveredSeq = restored.lastSeq();
        recoveredJournal = next.watermarks.lastJournalSeq;
      });
      reopen(path, (next) => {
        const restored = new PheromoneBus(new FakeClock(801), { store: next });
        expect(next.watermarks.lastJournalSeq).toBe(recoveredJournal);
        expect(restored.lastSeq()).toBe(recoveredSeq);
        expect(restored.state().tasks).toEqual([]);
        expect(
          restored
            .state(child.id)
            .tasks.map((task) => task.id)
            .sort(),
        ).toEqual([root.id, child.id].sort());
        const following = restored.submit({ title: "following" });
        expect(restored.lastSeq()).toBe(recoveredSeq + 1);
        expect(next.getProjection("task", following.id)).toHaveProperty("value.id", following.id);
      });
    }));

  it("retains cold history, concentration rules, capacity and terminal time without recaching", () =>
    fixture((store) => {
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock, {
        store,
        limits: { storedSignalsPerTask: 5, effectiveCapPerType: 2 },
      });
      const task = bus.submit({ title: "cold history" });
      bus.claim(task.id, "worker");
      const resolved = bus.deposit(task.id, "worker", 1, "alarm", 1);
      bus.resolveAlarm(resolved.id, "worker", 1);
      const expired = bus.deposit(task.id, "worker", 1, "alarm", 1);
      bus.fail(task.id, "worker", 1, "failed proof");
      clock.advance(600);
      bus.sweep();
      expect(bus.state().tasks).toEqual([]);
      bus.appendEvidence(task.id, "late review");
      const live = bus.depositExternal(task.id, "reviewer", "alarm", 2);
      const seq = bus.lastSeq();
      expect(() => bus.depositExternal(task.id, "reviewer", "alarm", 1)).toThrow(
        /Effective concentration/,
      );
      expect(bus.lastSeq()).toBe(seq);
      bus.depositExternal(task.id, "reviewer", "trail", 1);
      expect(() => bus.depositExternal(task.id, "reviewer", "doubt", 1)).toThrow(/stored-signal/);
      expect(bus.depositedTotals(task.id).alarm).toBe(4);
      expect(bus.effectiveConcentrations(task.id).alarm).toBe(2);
      expect(bus.unresolvedAlarms(task.id)).toEqual([expired.id, live.id]);
      expect(bus.taskGet(task.id).signals).toHaveLength(5);
      expect(bus.taskList().data).toMatchObject([
        { id: task.id, acceptanceEvidence: "late review" },
      ]);
      expect(store.getProjection("task", task.id)).toHaveProperty("terminalRecordedAt", 100);
      const scan = vi.spyOn(store, "scanProjections");
      try {
        expect(bus.state(task.id).tasks).toHaveLength(1);
        expect(scan.mock.calls.filter(([kind]) => kind === "signal")).toHaveLength(1);
      } finally {
        scan.mockRestore();
      }
      expect(bus.state().tasks).toEqual([]);
    }));

  it("keeps warm renewal and working-set reads free of history scans and rejects duplicate ownership", () =>
    fixture((store) => {
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock, { store });
      expect(() => new PheromoneBus(clock, { store })).toThrow(BusStorageError);
      expect(store.isOpen).toBe(true);
      const task = bus.submit({ title: "warm" });
      bus.claim(task.id, "worker");
      const scan = vi.spyOn(store, "scanProjections");
      try {
        bus.renew(task.id, "worker", 1);
        bus.state();
        bus.sniff();
        bus.sweep();
        expect(scan).not.toHaveBeenCalled();
      } finally {
        scan.mockRestore();
      }
      expect(() => bus.taskGet("")).toThrow(BusError);
      expect(() => bus.state("missing")).toThrow(BusError);
      expect(() => bus.subscribe(0, () => undefined)).toThrow(BusError);
      for (const limit of [0, 101, NaN])
        expect(() => bus.taskList(undefined, limit)).toThrow(/limit/);
      expect(bus.taskList("").data).toEqual([]);
      expect(bus.taskList("missing").data).toEqual([]);
      expect(bus.taskGet(task.id).task.status).toBe("claimed");
    }));

  it.each(["closed", "cold-corrupt"] as const)(
    "blocks warm and cold public access after %s",
    (mode) =>
      fixture((store, path) => {
        const clock = new FakeClock(100);
        const bus = new PheromoneBus(clock, { store });
        const cold = bus.submit({ title: "cold" });
        bus.cancel(cold.id);
        clock.advance(600);
        bus.sweep();
        const warm = bus.submit({ title: "warm" });
        if (mode === "closed") store.close();
        else {
          const db = new DatabaseSync(path);
          try {
            db.prepare("UPDATE tasks SET payload=? WHERE id=?").run("{}", cold.id);
          } finally {
            db.close();
          }
          expect(() => bus.taskGet(cold.id)).toThrow(BusStorageError);
        }
        for (const action of [
          () => bus.taskGet(warm.id),
          () => bus.taskGet(cold.id),
          () => bus.state(),
          () => bus.taskList(),
          () => bus.effectiveConcentrations(warm.id),
          () => bus.depositedTotals(warm.id),
          () => bus.unresolvedAlarms(warm.id),
          () => bus.lastSeq(),
          () => bus.subscribe(undefined, () => undefined),
          () => bus.hasActiveWork(),
          () => bus.submit({ title: "blocked" }),
        ])
          expect(action).toThrow(BusStorageError);
      }),
  );

  it.each(["facts", "append", "tail"] as const)(
    "rejects startup %s failure without closing or reusing the borrowed store",
    (mode) =>
      fixture((store, path) => {
        const original = new PheromoneBus(new FakeClock(100), { store });
        const task = original.submit({ title: "interrupted" });
        store.close();
        reopen(path, (next) => {
          if (mode === "facts") {
            const db = new DatabaseSync(path);
            try {
              db.prepare("UPDATE journal SET facts=?").run("{}");
            } finally {
              db.close();
            }
          }
          const cause = new Error("startup fault");
          const read = next.readEvents.bind(next);
          const fault =
            mode === "append"
              ? vi.spyOn(next, "append").mockImplementation(() => {
                  throw cause;
                })
              : mode === "tail"
                ? vi.spyOn(next, "readEvents").mockImplementation((from, limit) => {
                    if (limit !== 128) throw cause;
                    return read(from, limit);
                  })
                : undefined;
          try {
            expect(() => new PheromoneBus(new FakeClock(200), { store: next })).toThrow(
              expect.objectContaining({
                name: "BusStorageError",
                cause: mode === "facts" ? expect.any(Error) : cause,
              }),
            );
          } finally {
            fault?.mockRestore();
          }
          expect(next.isOpen).toBe(true);
          expect(() => new PheromoneBus(new FakeClock(201), { store: next })).toThrow(
            BusStorageError,
          );
          expect(next.getProjection("task", task.id)).toHaveProperty(
            "value.status",
            mode === "tail" ? "failed" : "pending",
          );
          expect(next.watermarks.lastJournalSeq).toBe(mode === "tail" ? 2 : 1);
        });
      }),
  );
});
