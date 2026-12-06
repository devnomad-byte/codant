import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JobQueue, runMigrations } from "../../core/src/memory/jobs.js";
import { requestOfflineMemoryUsage } from "../src/client.js";

// Real D-drive SQLite, including a live WAL, but no daemon, model, or network.
// A fixture is removed only after its original writer is closed and every
// offline reader settled without an unconfirmed close. Failures retain it.
async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  const parent = resolve(tmpdir());
  if (process.platform === "win32" && parse(parent).root.toLowerCase() !== "d:\\")
    throw new Error("Set TEMP/TMP to the dedicated D-drive acceptance directory before this test");
  const root = mkdtempSync(join(parent, "codant-memory-usage-offline-"));
  if (process.platform !== "win32") chmodSync(root, 0o700);
  let finished = false;
  try {
    await run(root);
    finished = true;
  } finally {
    if (finished) {
      const actualRoot = realpathSync(root);
      if (dirname(actualRoot).toLowerCase() !== realpathSync(parent).toLowerCase())
        throw new Error("Refusing to clean a fixture outside its original temp directory");
      rmSync(actualRoot, { recursive: true, force: false });
    }
  }
}

function privateFile(path: string): void {
  if (process.platform !== "win32" && existsSync(path)) chmodSync(path, 0o600);
}

async function rejectedWithoutCloseFailure(operation: Promise<unknown>): Promise<Error> {
  let failure: unknown;
  try {
    await operation;
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(AggregateError);
  const error = failure as Error;
  expect(error.message).not.toContain("关闭失败");
  return error;
}

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Network is forbidden in the offline memory usage fixture");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("memory usage offline SQLite contract", () => {
  it("reads the real uncheckpointed ledger and preserves all three states and the original cursor", async () => {
    await withFixture(async (root) => {
      const path = join(root, "memory.db");
      const db = new DatabaseSync(path);
      let jobs: JobQueue | undefined;
      try {
        db.exec("PRAGMA journal_mode=WAL");
        runMigrations(db);
        jobs = new JobQueue(db);
        jobs.enqueue("memory-phase1", "fictional-session.jsonl");
        const job = jobs.claim("memory-phase1");
        if (job === null) throw new Error("Fixture job was not claimed");
        const run = jobs.usageRun(job, () => {});
        const begin = () =>
          run.request("extract", {}).begin({
            attempt: 1,
            provider: "fixture",
            model: "fixture",
            wire: "openai-chat-completions",
            inputEstimate: 10,
            outputLimit: 20,
          });
        begin().settle(12, 5, { prompt_tokens: 12, completion_tokens: 5 });
        begin().unknown("http-failed");
        begin(); // An accepted start without a settlement must remain unconfirmed.
        for (const suffix of ["", "-wal", "-shm"]) privateFile(path + suffix);
        expect(statSync(path + "-wal").size).toBeGreaterThan(0);

        const before = db.prepare("SELECT COUNT(*) AS n FROM memory_usage_starts").get();
        const results = [];
        let cursor: string | undefined;
        do {
          const page = await requestOfflineMemoryUsage(
            { runId: run.runId, limit: 1, ...(cursor === undefined ? {} : { cursor }) },
            root,
          );
          expect(page.highwater).toBe(3);
          results.push(...page.data);
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        expect(results.map((row) => row.state)).toEqual(["actual", "unknown", "unconfirmed"]);
        expect(results[0]?.tokens).toMatchObject({ inputTokens: 12, outputTokens: 5 });
        expect(results[2]?.tokens.inputTokens).toBeNull();
        expect(db.prepare("SELECT COUNT(*) AS n FROM memory_usage_starts").get()).toEqual(before);
        expect(db.prepare("SELECT COUNT(*) AS n FROM memory_usage_outcomes").get()).toEqual({
          n: 2,
        });
      } finally {
        jobs?.close();
        if (db.isOpen) db.close();
        if (db.isOpen) throw new Error("Fixture writer did not close");
      }
    });
  });

  it("does not create a missing database or turn an old or damaged ledger into empty usage", async () => {
    await withFixture(async (root) => {
      const missing = join(root, "missing");
      mkdirSync(missing, { mode: 0o700 });
      await rejectedWithoutCloseFailure(requestOfflineMemoryUsage({}, missing));
      expect(existsSync(join(missing, "memory.db"))).toBe(false);

      const legacy = join(root, "legacy"),
        legacyDb = join(legacy, "memory.db");
      mkdirSync(legacy, { mode: 0o700 });
      const writer = new DatabaseSync(legacyDb);
      try {
        writer.exec(
          "CREATE TABLE schema_version(version INTEGER NOT NULL); INSERT INTO schema_version VALUES(7)",
        );
      } finally {
        writer.close();
      }
      privateFile(legacyDb);
      const oldError = await rejectedWithoutCloseFailure(requestOfflineMemoryUsage({}, legacy));
      expect(String(oldError.cause)).toContain("旧记忆数据库尚无用量账目");
      const check = new DatabaseSync(legacyDb, { readOnly: true });
      try {
        expect(check.prepare("SELECT version FROM schema_version").all()).toEqual([{ version: 7 }]);
        expect(
          check.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_usage_starts'").all(),
        ).toEqual([]);
      } finally {
        check.close();
      }

      const damaged = join(root, "damaged"),
        damagedDb = join(damaged, "memory.db");
      mkdirSync(damaged, { mode: 0o700 });
      writeFileSync(damagedDb, "not a SQLite database", { mode: 0o600, flag: "wx" });
      privateFile(damagedDb);
      await rejectedWithoutCloseFailure(requestOfflineMemoryUsage({}, damaged));
    });
  });
});
