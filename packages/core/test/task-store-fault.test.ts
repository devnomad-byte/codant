import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { TaskStore } from "../src/bus/task-store.js";
import type { AppendInput } from "../src/bus/task-store.js";

const tables = ["meta", "journal", "bus_events", "tasks", "signals", "agents"];
const seed: AppendInput = {
  command: "seed",
  recordedAt: 1,
  facts: [
    {
      kind: "task.create",
      task: {
        id: "t",
        rootTaskId: "t",
        title: "original",
        acceptance: "",
        status: "pending",
        dependencies: [],
        acceptanceMet: false,
        createdAt: 1,
        updatedAt: 1,
        nextGeneration: 0,
      },
    },
    {
      kind: "signal.add",
      signal: {
        id: "s",
        type: "alarm",
        taskId: "t",
        depositor: "a",
        amount: 1,
        depositedAt: 1,
        expiresAt: 9,
      },
    },
    { kind: "agent.register", agent: { id: "a", caste: "worker", status: "idle", heartbeatAt: 1 } },
  ],
  events: [{ kind: "task/created", taskId: "t", emittedAt: 1 }],
};
function change(command: string): AppendInput {
  return {
    command,
    recordedAt: 2,
    facts: [
      { kind: "task.patch", id: "t", set: { title: "changed", updatedAt: 2 } },
      { kind: "signal.resolve", id: "s", resolved: { by: "a", at: 2 } },
      { kind: "agent.patch", id: "a", set: { status: "busy", currentTaskId: "t", heartbeatAt: 2 } },
    ],
    events: [
      { kind: "task/statusChanged", taskId: "t", emittedAt: 2 },
      { kind: "signal/resolved", signalId: "s", emittedAt: 2 },
      { kind: "agent/statusChanged", agentId: "a", emittedAt: 2 },
    ],
  };
}
function fixture(run: (store: TaskStore, path: string) => void): void {
  // Keep these dedicated files for inspection; only connections are closed.
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-fault-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    store.append(seed);
    run(store, path);
  } finally {
    store.close();
  }
}
function snapshot(path: string, extra: string[] = []): unknown[][] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return [...tables, ...extra].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  } finally {
    db.close();
  }
}
function install(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(sql);
  } finally {
    db.close();
  }
}
function failure(run: () => unknown): AggregateError {
  try {
    run();
  } catch (error) {
    if (error instanceof AggregateError) return error;
    throw error;
  }
  throw new Error("Expected an aggregate append failure");
}
const lateStatementFailure = `
  CREATE TRIGGER fail_late_meta BEFORE UPDATE ON meta
  WHEN EXISTS (SELECT 1 FROM journal WHERE command='statement-fail')
    AND EXISTS (SELECT 1 FROM bus_events WHERE seq=4)
    AND EXISTS (SELECT 1 FROM tasks WHERE json_extract(payload,'$.title')='changed')
    AND EXISTS (SELECT 1 FROM signals WHERE json_extract(payload,'$.resolved.at')=2)
    AND EXISTS (SELECT 1 FROM agents WHERE json_extract(payload,'$.status')='busy')
  BEGIN SELECT RAISE(ABORT, 'late-meta-statement-fail'); END;
`;

describe("TaskStore real SQLite transaction faults", () => {
  it("rolls back a late DML failure across all six tables without consuming sequences", () =>
    fixture((store, path) => {
      install(path, lateStatementFailure);
      const before = snapshot(path);
      const execute = DatabaseSync.prototype.exec;
      const trace: string[] = [];
      let rollbackActive: boolean | undefined;
      let rollbackEnded: boolean | undefined;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        trace.push(sql);
        if (sql === "ROLLBACK") rollbackActive = this.isTransaction;
        execute.call(this, sql);
        if (sql === "ROLLBACK") rollbackEnded = !this.isTransaction;
      });
      try {
        const error = failure(() => store.append(change("statement-fail")));
        expect(error.cause).toMatchObject({ message: "late-meta-statement-fail" });
        expect(error.errors).toEqual([error.cause]);
        expect(trace).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
        expect([rollbackActive, rollbackEnded]).toEqual([true, true]);
      } finally {
        spy.mockRestore();
      }
      expect(snapshot(path)).toEqual(before);
      expect(store.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 1 });
      expect(store.getProjection("task", "t")).toMatchObject({ value: { title: "original" } });
      expect(store.append(change("good"))).toMatchObject({
        journalSeq: 2,
        lastBusSeq: 4,
        events: [{ seq: 2 }, { seq: 3 }, { seq: 4 }],
      });
      const committed = snapshot(path);
      store.close();
      expect(snapshot(path)).toEqual(committed);
      expect(() => new TaskStore(path)).toThrow(
        expect.objectContaining({
          cause: expect.objectContaining({ message: expect.stringContaining("namespace") }),
        }),
      );
      expect(snapshot(path)).toEqual(committed);
    }));

  it("reaches a genuinely failing deferred-FK COMMIT and explicitly rolls it back", () =>
    fixture((store, path) => {
      install(
        path,
        `
      CREATE TABLE fault_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fault_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_deferred_commit AFTER INSERT ON journal WHEN NEW.command='commit-fail'
      BEGIN INSERT INTO fault_child VALUES (1, 99); END;
    `,
      );
      const extra = ["fault_parent", "fault_child"];
      const before = snapshot(path, extra);
      const execute = DatabaseSync.prototype.exec;
      const trace: string[] = [];
      let failedAt: string | undefined;
      let nativeError: unknown;
      let rollbackActive: boolean | undefined;
      let rollbackEnded: boolean | undefined;
      let beforeCommit: unknown;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        trace.push(sql);
        if (sql === "COMMIT")
          beforeCommit = {
            active: this.isTransaction,
            foreignKeys: this.prepare("PRAGMA foreign_keys").get()?.foreign_keys,
            meta: this.prepare("SELECT lastJournalSeq, lastBusSeq FROM meta").get(),
            child: this.prepare("SELECT * FROM fault_child").all(),
            title: this.prepare("SELECT json_extract(payload,'$.title') AS title FROM tasks").get(),
            eventCount: this.prepare("SELECT COUNT(*) AS count FROM bus_events").get(),
          };
        if (sql === "ROLLBACK") rollbackActive = this.isTransaction;
        try {
          execute.call(this, sql);
        } catch (error) {
          failedAt = sql;
          nativeError = error;
          throw error;
        }
        if (sql === "ROLLBACK") rollbackEnded = !this.isTransaction;
      });
      try {
        const error = failure(() => store.append(change("commit-fail")));
        expect(failedAt).toBe("COMMIT");
        expect(error.cause).toBe(nativeError);
        expect(error.cause).toMatchObject({ message: "FOREIGN KEY constraint failed" });
        expect(error.errors).toEqual([nativeError]);
        expect(beforeCommit).toEqual({
          active: true,
          foreignKeys: 1,
          meta: { lastJournalSeq: 2, lastBusSeq: 4 },
          child: [{ id: 1, parentId: 99 }],
          title: { title: "changed" },
          eventCount: { count: 4 },
        });
        expect(trace).toEqual(["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"]);
        expect([rollbackActive, rollbackEnded]).toEqual([true, true]);
      } finally {
        spy.mockRestore();
      }
      expect(snapshot(path, extra)).toEqual(before);
      expect(store.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 1 });
      expect(store.append(change("good"))).toMatchObject({ journalSeq: 2, lastBusSeq: 4 });
      const committed = snapshot(path, extra);
      store.close();
      expect(snapshot(path, extra)).toEqual(committed);
      expect(committed.at(-1)).toEqual([]);
    }));

  it.each([
    { rollback: "throws", closeFails: false },
    { rollback: "stays-active", closeFails: false },
    { rollback: "throws", closeFails: true },
    { rollback: "stays-active", closeFails: true },
  ])(
    "poisons the store if rollback $rollback, including close failure=$closeFails",
    ({ rollback, closeFails }) =>
      fixture((store, path) => {
        install(path, lateStatementFailure);
        const before = snapshot(path);
        const execute = DatabaseSync.prototype.exec;
        const close = DatabaseSync.prototype.close;
        const rollbackError = new Error("injected rollback failure");
        const closeError = new Error("injected close failure");
        const connection: { db?: DatabaseSync } = {};
        let rollbackActive: boolean | undefined;
        const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
          this: DatabaseSync,
          sql,
        ) {
          if (sql === "BEGIN IMMEDIATE") connection.db = this;
          if (sql === "ROLLBACK") {
            rollbackActive = this.isTransaction;
            if (rollback === "throws") throw rollbackError;
            return;
          }
          execute.call(this, sql);
        });
        const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
          this: DatabaseSync,
        ) {
          if (this === connection.db && closeFails) throw closeError;
          close.call(this);
        });
        try {
          const error = failure(() => store.append(change("statement-fail")));
          expect(error.cause).toMatchObject({ message: "late-meta-statement-fail" });
          expect(error.errors[0]).toBe(error.cause);
          expect(error.errors).toHaveLength(closeFails ? 3 : 2);
          if (rollback === "throws") expect(error.errors[1]).toBe(rollbackError);
          else
            expect(error.errors[1]).toMatchObject({
              message: "Task store rollback was not confirmed",
            });
          if (closeFails) expect(error.errors[2]).toBe(closeError);
          expect(rollbackActive).toBe(true);
          expect(connection.db?.isOpen).toBe(closeFails);
          if (closeFails) expect(connection.db?.isTransaction).toBe(true);
          expect(() => store.append(change("good"))).toThrow(/closed/i);
          expect(() => store.getProjection("task", "t")).toThrow(/closed/i);
          expect(() => store.watermarks).toThrow(/closed/i);
          expect(() => store.close()).not.toThrow();
          expect(closeSpy).toHaveBeenCalledTimes(1);
        } finally {
          execSpy.mockRestore();
          closeSpy.mockRestore();
          if (connection.db?.isOpen) close.call(connection.db);
        }
        expect(connection.db?.isOpen).toBe(false);
        expect(snapshot(path)).toEqual(before);
        expect(() => store.append(change("good"))).toThrow(/closed/i);
        expect(() => store.watermarks).toThrow(/closed/i);
      }),
  );
});
