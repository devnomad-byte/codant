import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusCommands, BusStorageError } from "../src/bus/command-draft.js";
import type { CommandDraft } from "../src/bus/command-draft.js";
import { BusEvents } from "../src/bus/events.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";
import type { AppendInput } from "../src/bus/task-store.js";
import type { TaskCard } from "../src/bus/task.js";

function fixture(run: (store: TaskStore) => void): void {
  const store = new TaskStore(
    join(mkdtempSync(join(tmpdir(), "codant-transaction-")), "tasks.sqlite"),
  );
  try {
    run(store);
  } finally {
    store.close();
  } // Retain all dedicated fixture files.
}

describe("DDD04 transaction-local command preparation", () => {
  it("prepares acceptance from persisted state and samples clocks only after BEGIN", () =>
    fixture((store) => {
      let observing = false;
      let inTransaction = () => false;
      const bus = new PheromoneBus(
        {
          now: () => {
            if (observing) expect(inTransaction()).toBe(true);
            return 100;
          },
        },
        { store },
      );
      const task = bus.submit({ title: "acceptance" });
      bus.claim(task.id, "worker");
      const execute = DatabaseSync.prototype.exec;
      const trace: string[] = [];
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        trace.push(sql);
        execute.call(this, sql);
        if (sql === "BEGIN IMMEDIATE") inTransaction = () => this.isTransaction;
      });
      const get = store.getProjection.bind(store);
      const read = vi.spyOn(store, "getProjection").mockImplementation((kind, id) => {
        expect(inTransaction()).toBe(true);
        return get(kind, id);
      });
      try {
        observing = true;
        bus.setAcceptance(task.id, "worker", 1);
        expect(read).toHaveBeenCalled();
      } finally {
        observing = false;
        read.mockRestore();
        spy.mockRestore();
      }
      expect(trace).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
      expect(store.getProjection("task", task.id)).toHaveProperty("value.acceptanceGeneration", 1);
    }));

  it("rejects a lease expiring while acquiring the write lock without poisoning the bus", () =>
    fixture((store) => {
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock, { store });
      const task = bus.submit({ title: "late lock" });
      bus.claim(task.id, "worker");
      const before = store.watermarks;
      const execute = DatabaseSync.prototype.exec;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        execute.call(this, sql);
        if (sql === "BEGIN IMMEDIATE") clock.advance(120);
      });
      try {
        expect(() => bus.setAcceptance(task.id, "worker", 1)).toThrow(BusError);
      } finally {
        spy.mockRestore();
      }
      expect(store.watermarks).toEqual(before);
      expect(store.getProjection("task", task.id)).toHaveProperty("value.acceptanceMet", false);
      expect(bus.submit({ title: "still usable" }).status).toBe("pending");
    }));

  it("runs an empty producer once inside a transaction without allocating audit sequences", () =>
    fixture((store) => {
      const before = store.watermarks;
      const prepare = vi.fn(() => ({
        command: "validate",
        recordedAt: 100,
        facts: [],
        events: [],
      }));
      expect(store.append(prepare)).toBeUndefined();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(store.watermarks).toEqual(before);
    }));

  it("preserves a producer's business rejection only after confirmed rollback", () =>
    fixture((store) => {
      const rejected = new BusError("invalidTaskState", "cancelled");
      const prepare = vi.fn(() => {
        throw rejected;
      });
      expect(() => store.append(prepare)).toThrow(rejected);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(store.isOpen).toBe(true);
      expect(store.watermarks).toEqual({ lastJournalSeq: 0, lastBusSeq: 0 });
    }));

  it("freezes the bus if rollback of a validation rejection fails", () =>
    fixture((store) => {
      const bus = new PheromoneBus(new FakeClock(100), { store });
      const task = bus.submit({ title: "rollback fault" });
      bus.claim(task.id, "worker");
      const execute = DatabaseSync.prototype.exec;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        if (sql === "ROLLBACK") throw new Error("rollback unavailable");
        execute.call(this, sql);
      });
      try {
        expect(() => bus.setAcceptance(task.id, "other", 1)).toThrow(BusStorageError);
      } finally {
        spy.mockRestore();
      }
      expect(store.isOpen).toBe(false);
      expect(() => bus.taskList()).toThrow(BusStorageError);
    }));

  it("keeps memory-mode business rejection usable and supports following acceptance", () => {
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "memory" });
    bus.claim(task.id, "worker");
    expect(() => bus.setAcceptance(task.id, "other", 1)).toThrow(BusError);
    bus.setAcceptance(task.id, "worker", 1);
    bus.release(task.id, "worker", 1);
    expect(bus.taskGet(task.id).task.status).toBe("completed");
  });

  it("uses a persisted lease instead of the warm copy and preserves input rejection", () =>
    fixture((store) => {
      const bus = new PheromoneBus(new FakeClock(100), { store });
      const task = bus.submit({ title: "authoritative" });
      bus.claim(task.id, "worker");
      store.append({
        command: "persisted lease",
        recordedAt: 100,
        facts: [
          {
            kind: "task.patch",
            id: task.id,
            set: { lease: { agentId: "other", generation: 2, expiresAt: 220 }, nextGeneration: 2 },
          },
        ],
        events: [],
      });
      expect(() => bus.setAcceptance(task.id, "worker", 1)).toThrow(BusError);
      expect(() => bus.setAcceptance(task.id, "other", 2, 12 as unknown as string)).toThrow();
      bus.setAcceptance(task.id, "other", 2, "current");
      expect(bus.taskGet(task.id).lease?.generation).toBe(2);
      expect(store.getProjection("task", task.id)).toHaveProperty("value.acceptanceGeneration", 2);
    }));

  it("does not call a producer if BEGIN fails", () =>
    fixture((store) => {
      const prepare = vi.fn(() => ({
        command: "validate",
        recordedAt: 100,
        facts: [],
        events: [],
      }));
      const execute = DatabaseSync.prototype.exec;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        if (sql === "BEGIN IMMEDIATE") throw new Error("lock unavailable");
        execute.call(this, sql);
      });
      try {
        expect(() => store.append(prepare)).toThrow(/append failed/);
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }));

  it("rejects an async producer without leaving a transaction or an unhandled rejection", () =>
    fixture((store) => {
      const invalid = (async () => {
        throw new Error("invalid async preparation");
      }) as unknown as () => AppendInput;
      expect(() => store.append(invalid)).toThrow();
      expect(
        store.append(() => ({ command: "following", recordedAt: 100, facts: [], events: [] })),
      ).toBeUndefined();
      expect(store.watermarks).toEqual({ lastJournalSeq: 0, lastBusSeq: 0 });
    }));

  it.each(["legacy", "prepared"] as const)(
    "captures installation targets before %s commit",
    (mode) =>
      fixture((store) => {
        const task: TaskCard = {
          id: "task",
          rootTaskId: "task",
          title: "target",
          acceptance: "",
          status: "pending",
          dependencies: [],
          acceptanceMet: false,
          createdAt: 1,
          updatedAt: 1,
          nextGeneration: 0,
        };
        store.append({
          command: "seed",
          recordedAt: 1,
          facts: [{ kind: "task.create", task }],
          events: [],
        });
        const tasks = new Map([[task.id, task]]);
        const commands = new BusCommands(
          {
            tasks,
            signals: new Map(),
            signalIndex: new Map(),
            children: new Map(),
            agents: new Map(),
            terminatedAt: new Map(),
          },
          new BusEvents(16),
          store,
        );
        const stage = (draft: CommandDraft): undefined => {
          draft.sample(2);
          draft.add({ kind: "task.patch", id: task.id, set: { title: "changed" } });
        };
        const draft = commands.draft("change");
        stage(draft);
        const before = store.watermarks;
        const cause = new Error("cannot capture target");
        const fault = vi.spyOn(tasks, "has").mockImplementation(() => {
          throw cause;
        });
        try {
          expect(() =>
            mode === "legacy" ? commands.commit(draft) : commands.execute("change", stage),
          ).toThrow(cause);
        } finally {
          fault.mockRestore();
        }
        expect(store.watermarks).toEqual(before);
        expect(store.getProjection("task", task.id)).toHaveProperty("value.title", "target");
        commands.execute("change", stage);
        expect(tasks.get(task.id)?.title).toBe("changed");
      }),
  );
});
