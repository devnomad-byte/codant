import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CompactionAudit, JobQueue, runMigrations } from "../src/memory/jobs.js";
import { MemoryStore } from "../src/memory/store.js";

// Owned fixtures are retained. No filesystem cleanup or external execution.
const fixture = () => mkdtempSync(join(tmpdir(), "codant-memory-ownership-"));
afterEach(() => vi.restoreAllMocks());

describe("memory connection ownership", () => {
  it("closes each independently opened connection, retaining the database and its data", () => {
    const root = fixture();
    const queue = JobQueue.open(root);
    const audit = CompactionAudit.open(root);
    const memory = new MemoryStore(root);
    memory.markProcessed("retained-session.jsonl");
    queue.enqueue("fixture", "retained-job");
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      queue.close();
      audit.close();
      memory.close();
      expect(close.mock.contexts).toHaveLength(3);
      expect((close.mock.contexts as DatabaseSync[]).every((db) => !db.isOpen)).toBe(true);
      queue.close();
      audit.close();
      memory.close();
      expect(close).toHaveBeenCalledTimes(3);
      expect(() => queue.pendingCount()).toThrow(/closed/i);
      expect(() => audit.count("session")).toThrow(/closed/i);
      expect(() => memory.markProcessed("late")).toThrow(/closed/i);
      const reopened = new DatabaseSync(join(root, "memory.db"), { readOnly: true });
      try {
        expect(reopened.prepare("SELECT job_key FROM jobs").get()?.job_key).toBe("retained-job");
        expect(reopened.prepare("SELECT session_file FROM processed").get()?.session_file).toBe(
          "retained-session.jsonl",
        );
      } finally {
        reopened.close();
      }
    } finally {
      // The prototype spy observes actual native close; it never substitutes it.
      queue.close();
      audit.close();
      memory.close();
    }
  });

  it("closes borrowed wrappers without closing their shared caller-owned database", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const queue = new JobQueue(db);
    const audit = new CompactionAudit(db);
    try {
      queue.close();
      expect(() => queue.enqueue("late", "job")).toThrow(/closed/i);
      expect(db.isOpen).toBe(true);
      expect(audit.count("session")).toBe(0);
      audit.close();
      expect(() =>
        audit.trace({ sessionId: "late", inputHistory: "", replacementHistory: "" }),
      ).toThrow(/closed/i);
      expect(db.prepare("SELECT 1 AS n").get()?.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it("cannot lazily open a MemoryStore after close, including direct settings writes", () => {
    const root = fixture();
    const store = new MemoryStore(root);
    store.close();
    expect(() => store.markProcessed("late")).toThrow(/closed/i);
    expect(() => store.setEnabled(true, true)).toThrow(/closed/i);
    expect(existsSync(join(root, "memory.db"))).toBe(false);
    expect(existsSync(join(root, "memory", "settings.json"))).toBe(false);
  });

  it.each(["queue", "audit", "memory"] as const)(
    "reclaims native connection after %s initialization fails",
    (kind) => {
      const root = fixture();
      const failure = new Error("fixture initialization failure");
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        if (sql === "PRAGMA journal_mode=WAL") throw failure;
        return exec.call(this, sql);
      });
      const close = vi.spyOn(DatabaseSync.prototype, "close");
      const open = () => {
        if (kind === "queue") return JobQueue.open(root);
        if (kind === "audit") return CompactionAudit.open(root);
        return new MemoryStore(root).markProcessed("fixture");
      };
      expect(open).toThrow(failure);
      expect(close.mock.contexts).toHaveLength(1);
      expect((close.mock.contexts[0] as DatabaseSync).isOpen).toBe(false);
    },
  );

  it("keeps the initialization cause when native cleanup also fails", () => {
    const root = fixture();
    const failure = new Error("fixture open failure");
    const cleanup = new Error("fixture close failure");
    const nativeClose = DatabaseSync.prototype.close;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (this: DatabaseSync) {
      nativeClose.call(this);
      throw cleanup;
    });
    try {
      JobQueue.open(root);
      expect.fail("open should reject");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).cause).toBe(failure);
      expect((error as AggregateError).errors).toEqual([failure, cleanup]);
    }
  });
});
