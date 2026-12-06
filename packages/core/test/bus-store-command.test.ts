import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { BusCommands, BusStorageError } from "../src/bus/command-draft.js";
import { BusEvents } from "../src/bus/events.js";
import type { BusEvent } from "../src/bus/events.js";
import { BusError } from "../src/bus/signals.js";
import type { Signal } from "../src/bus/signals.js";
import type { TaskCard } from "../src/bus/task.js";
import { TaskStore } from "../src/bus/task-store.js";

function task(id = "t"): TaskCard {
  return {
    id,
    rootTaskId: "t",
    title: "original",
    acceptance: "done",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt: 1,
    updatedAt: 1,
    nextGeneration: 0,
  };
}
function fixture(run: (context: ReturnType<typeof setup>) => void): void {
  const context = setup();
  try {
    run(context);
  } finally {
    context.db.close();
    context.store.close();
  }
}
function setup() {
  // Dedicated real SQLite files are retained; only database connections are closed.
  const path = join(mkdtempSync(join(tmpdir(), "codant-bus-store-")), "tasks.sqlite");
  const store = new TaskStore(path);
  const signal: Signal = {
    id: "s",
    taskId: "t",
    type: "alarm",
    depositor: "a",
    amount: 1,
    depositedAt: 1,
    expiresAt: 100,
  };
  const agent = {
    id: "a",
    caste: "worker",
    status: "busy" as const,
    heartbeatAt: 1,
    currentTaskId: "t",
  };
  const receipt = store.append({
    command: "seed",
    recordedAt: 1,
    facts: [
      { kind: "task.create", task: task() },
      { kind: "signal.add", signal },
      { kind: "agent.register", agent },
    ],
    events: [{ kind: "task/created", taskId: "t", emittedAt: 1 }],
  });
  if (!receipt) throw new Error("Expected seed receipt");
  const live: ConstructorParameters<typeof BusCommands>[0] = {
    tasks: new Map([["t", task()]]),
    signals: new Map([["t", [signal]]]),
    signalIndex: new Map([["s", { taskId: "t", signal }]]),
    children: new Map(),
    agents: new Map([["a", agent]]),
    terminatedAt: new Map(),
  };
  const events = new BusEvents(20, { lastSeq: 1, events: receipt.events });
  const commands = new BusCommands(live, events, store);
  const db = new DatabaseSync(path);
  return { path, store, live, events, commands, db };
}
function change(commands: BusCommands) {
  const draft = commands.draft("change");
  draft.sample(2);
  draft.add(
    { kind: "task.patch", id: "t", set: { status: "failed", updatedAt: 2 } },
    { kind: "task.create", task: { ...task("child"), parentTaskId: "t" } },
    { kind: "signal.resolve", id: "s", resolved: { by: "a", at: 2 } },
    { kind: "agent.patch", id: "a", set: { status: "idle" }, clear: ["currentTaskId"] },
  );
  for (const kind of ["task/statusChanged", "signal/resolved", "agent/statusChanged"] as const)
    draft.emit({ kind, emittedAt: 2, taskId: "t" });
  return draft;
}
function snapshot(path: string): unknown {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return ["meta", "journal", "bus_events", "tasks", "signals", "agents"].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  } finally {
    db.close();
  }
}
function failure(run: () => void): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected failure");
}

describe("DDD04 B2g1 durable BusCommands boundary", () => {
  it.each(["statement", "commit"] as const)(
    "keeps all live state untouched when real SQLite %s fails",
    (mode) =>
      fixture(({ commands, store, live, events, db, path }) => {
        db.exec(
          mode === "statement"
            ? `
      CREATE TRIGGER late_failure BEFORE UPDATE ON meta
      WHEN EXISTS (SELECT 1 FROM tasks WHERE id='child')
        AND EXISTS (SELECT 1 FROM signals WHERE json_extract(payload,'$.resolved.at')=2)
        AND EXISTS (SELECT 1 FROM agents WHERE json_extract(payload,'$.status')='idle')
        AND EXISTS (SELECT 1 FROM bus_events WHERE seq=4)
      BEGIN SELECT RAISE(ABORT, 'late statement failure'); END;
    `
            : `
      CREATE TABLE fault_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fault_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER deferred_failure AFTER INSERT ON journal WHEN NEW.command='change'
      BEGIN INSERT INTO fault_child VALUES (1, 99); END;
    `,
        );
        const before = structuredClone(live);
        const stored = snapshot(path);
        const observed: BusEvent[] = [];
        events.subscribe(undefined, (event) => observed.push(event));
        const draft = change(commands);
        const execute = DatabaseSync.prototype.exec;
        const trace: string[] = [];
        const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
          this: DatabaseSync,
          sql,
        ) {
          trace.push(sql);
          if (sql === "COMMIT") {
            expect(this.isTransaction).toBe(true);
            expect(live).toEqual(before);
            expect(events.lastSeq()).toBe(1);
          }
          execute.call(this, sql);
        });
        try {
          const error = failure(() => commands.commit(draft));
          expect(error).toBeInstanceOf(BusStorageError);
          expect(error).toMatchObject({
            name: "BusStorageError",
            cause: expect.any(AggregateError),
          });
          expect(error.cause).toMatchObject({
            cause: {
              message:
                mode === "commit" ? "FOREIGN KEY constraint failed" : "late statement failure",
            },
          });
          expect(trace).toEqual(
            mode === "commit"
              ? ["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"]
              : ["BEGIN IMMEDIATE", "ROLLBACK"],
          );
          expect(() => commands.assertReady()).toThrow(error);
        } finally {
          spy.mockRestore();
        }
        expect(live).toEqual(before);
        expect(snapshot(path)).toEqual(stored);
        expect(store.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 1 });
        expect(events.lastSeq()).toBe(1);
        expect(observed).toEqual([]);
        if (mode === "commit") expect(db.prepare("SELECT * FROM fault_child").all()).toEqual([]);
      }),
  );

  it("installs authoritative receipt rows and all indexes before the first notification without post-commit reads", () =>
    fixture(({ commands, store, live, events }) => {
      store.append({
        command: "stored",
        recordedAt: 2,
        facts: [{ kind: "task.patch", id: "t", set: { title: "stored title" } }],
        events: [],
      });
      const draft = change(commands);
      const append = store.append.bind(store);
      let committed = false;
      const writer = vi.spyOn(store, "append").mockImplementation((input) => {
        const receipt = append(input);
        committed = true;
        return receipt;
      });
      const get = store.getProjection.bind(store);
      const reader = vi.spyOn(store, "getProjection").mockImplementation((kind, id) => {
        if (committed) throw new Error("post-commit read");
        return get(kind, id);
      });
      let observed: unknown;
      events.subscribe(undefined, () => {
        observed ??= structuredClone(live);
      });
      try {
        commands.commit(draft);
      } finally {
        writer.mockRestore();
        reader.mockRestore();
      }
      expect(observed).toEqual(live);
      expect(live.tasks.get("t")).toMatchObject({ title: "stored title", status: "failed" });
      expect(live.children.get("t")).toEqual(["child"]);
      expect(live.signals.get("t")?.[0]).toBe(live.signalIndex.get("s")?.signal);
      expect(live.terminatedAt.get("t")).toBe(2);
      expect(events.subscribe(2, () => undefined).replay).toEqual(store.readEvents(2, 10));
    }));

  it.each(["install", "log"] as const)(
    "freezes after known-committed %s failure without replaying",
    (mode) =>
      fixture(({ commands, store, live, events }) => {
        const draft = change(commands);
        const cause = new Error("installation failed");
        const observed: BusEvent[] = [];
        events.subscribe(undefined, (event) => observed.push(event));
        const spy =
          mode === "install"
            ? vi.spyOn(live.children, "set").mockImplementationOnce(() => {
                throw cause;
              })
            : vi.spyOn(events, "publishCommitted").mockImplementationOnce(() => {
                throw cause;
              });
        try {
          const error = failure(() => commands.commit(draft));
          expect(error).toBeInstanceOf(BusStorageError);
          expect(error).toMatchObject({ name: "BusStorageError", cause });
          expect(() => commands.commit(draft)).toThrow(error);
          expect(() => commands.read("task", "t")).toThrow(error);
        } finally {
          spy.mockRestore();
        }
        expect(store.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 4 });
        expect(store.getProjection("task", "t")).toMatchObject({ value: { status: "failed" } });
        expect(events.lastSeq()).toBe(1);
        expect(observed).toEqual([]);
      }),
  );

  it("reads and patches cold history without repopulating task or signal caches", () =>
    fixture(({ commands, live, store }) => {
      live.tasks.clear();
      live.signals.clear();
      live.signalIndex.clear();
      const before = structuredClone(live);
      const draft = commands.draft("cold evidence");
      expect(draft.read("task", "t")).toMatchObject({ value: { title: "original" } });
      draft.sample(2);
      draft.add(
        { kind: "task.patch", id: "t", set: { acceptanceEvidence: "late proof" } },
        { kind: "signal.resolve", id: "s", resolved: { by: "a", at: 2 } },
        { kind: "agent.patch", id: "a", set: { status: "idle" }, clear: ["currentTaskId"] },
      );
      commands.commit(draft);
      expect(live.tasks).toEqual(before.tasks);
      expect(live.signals).toEqual(before.signals);
      expect(live.signalIndex).toEqual(before.signalIndex);
      expect(live.children).toEqual(before.children);
      expect(live.terminatedAt).toEqual(before.terminatedAt);
      expect(live.agents.get("a")).not.toHaveProperty("currentTaskId");
      expect(store.getProjection("task", "t")).toMatchObject({
        value: { acceptanceEvidence: "late proof" },
      });
      expect(store.getProjection("signal", "s")).toMatchObject({ value: { resolved: { at: 2 } } });
    }));

  it("checks closure in constant time and blocks warm reads, writes and subscription guards", () =>
    fixture(({ commands, store, events }) => {
      const draft = change(commands);
      const metadata = vi.spyOn(store, "watermarks", "get");
      const reads = vi.spyOn(store, "getProjection");
      try {
        commands.assertReady();
        commands.read("task", "t");
        expect(metadata).not.toHaveBeenCalled();
        expect(reads).not.toHaveBeenCalled();
        expect(store.isOpen).toBe(true);
        store.close();
        expect(store.isOpen).toBe(false);
        for (const action of [
          () => commands.assertReady(),
          () => commands.read("task", "t"),
          () => commands.commit(draft),
          () => commands.hasActiveWork(),
          () => commands.guardStorage(() => events.subscribe(undefined, () => undefined)),
        ])
          expect(action).toThrow(
            expect.objectContaining({ name: "BusStorageError", cause: expect.any(Error) }),
          );
      } finally {
        metadata.mockRestore();
        reads.mockRestore();
      }
    }));

  it("freezes bad cold payload reads but preserves unknown IDs and business errors", () =>
    fixture(({ commands, live, db }) => {
      expect(commands.read("task", "")).toBeUndefined();
      expect(commands.read("task", "missing")).toBeUndefined();
      const business = new BusError("invalidTaskState", "Unknown task");
      expect(() =>
        commands.guardStorage(() => {
          throw business;
        }),
      ).toThrow(business);
      commands.assertReady();
      live.tasks.clear();
      db.prepare("UPDATE tasks SET payload=? WHERE id='t'").run("{}");
      const error = failure(() => commands.read("task", "t"));
      expect(error).toMatchObject({ name: "BusStorageError", cause: expect.any(Error) });
      expect(() => commands.read("agent", "a")).toThrow(error);
    }));

  it("keeps invalid finalize nonfatal and commits fact-only, event-only and empty drafts correctly", () =>
    fixture(({ commands, store, events }) => {
      expect(() => commands.commit(commands.draft(""))).toThrow(/Empty command/);
      commands.assertReady();
      const empty = commands.draft("empty");
      empty.sample(2);
      const append = vi.spyOn(store, "append");
      const emit = vi.spyOn(events, "publishCommitted");
      try {
        commands.commit(empty);
        expect(append).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
      } finally {
        append.mockRestore();
        emit.mockRestore();
      }
      const facts = commands.draft("facts");
      facts.sample(2);
      facts.add({ kind: "task.patch", id: "t", set: { acceptanceEvidence: "proof" } });
      commands.commit(facts);
      expect(store.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 1 });
      const audit = commands.draft("audit");
      audit.emit({ kind: "signal/rejected", emittedAt: 3, amount: 1.5 });
      commands.commit(audit);
      expect(store.watermarks).toEqual({ lastJournalSeq: 3, lastBusSeq: 2 });
      expect(events.subscribe(2, () => undefined).replay[0]).toMatchObject({ seq: 2, amount: 1.5 });
    }));
});
