import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JobQueue, MIGRATIONS, runMigrations } from "../src/memory/jobs.js";
import { queryMemoryUsage } from "../src/memory/usage-query.js";
import { MemoryUsageStorageError } from "../src/memory/usage-ledger.js";
import { MemoryScheduler } from "../src/memory/scheduler.js";
import type { MemoryProcessor } from "../src/memory/scheduler.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import type { MemoryStore } from "../src/memory/store.js";
import { ModelClient } from "../src/model/client.js";
import type { ModelAttemptAccounting } from "../src/model/attempt-accounting.js";
import type { ModelRequestLogEvent } from "../src/model/request-log.js";

// The only database is native SQLite :memory:. Config/source IO and HTTP are
// RAM ports; production migration, queue, scheduler, pipeline and model wire run.
const ram = vi.hoisted(() => ({
  lines: [] as string[],
  opened: 0,
  closed: 0,
  config:
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=1\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
  deny: () => {
    throw new Error("Native IO is forbidden in background usage fixture");
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string) => {
    if (!path.endsWith("ram-usage-config.toml")) return ram.deny();
    return ram.config;
  },
  writeFile: ram.deny,
  mkdir: ram.deny,
  rename: ram.deny,
  unlink: ram.deny,
  rm: ram.deny,
  open: ram.deny,
  stat: ram.deny,
  lstat: ram.deny,
  readdir: ram.deny,
}));
vi.mock("node:child_process", () => ({ spawn: ram.deny, exec: ram.deny, execFile: ram.deny }));
vi.mock("../src/model/credential-manager.js", () => ({
  CredentialManager: class {
    readonly hasActiveWork = false;
    resolve = ram.deny;
    getMetadata = ram.deny;
    async drain() {}
  },
  classifyCredentialResolutionFailure: ram.deny,
}));
vi.mock("../src/ant/history-source.js", () => ({
  HistorySource: {
    async open() {
      ram.opened++;
      const captured = [...ram.lines];
      let closed = false;
      return {
        async *lines() {
          for (const raw of captured) yield { raw };
        },
        async close() {
          if (!closed) ram.closed++;
          closed = true;
        },
      };
    },
  },
}));

const databases: DatabaseSync[] = [],
  queues: JobQueue[] = [],
  clients: ModelClient[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(async () => {
  // Model requests are awaited by every test before disposal. These databases
  // are caller-owned RAM connections; no filesystem removal is involved.
  for (const client of clients.splice(0)) await client.drain();
  for (const queue of queues.splice(0)) queue.close();
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  ram.lines = [];
  ram.opened = 0;
  ram.closed = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function database(migrate = true): DatabaseSync {
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  databases.push(db);
  if (migrate) runMigrations(db);
  return db;
}
function queue(db: DatabaseSync): JobQueue {
  const result = new JobQueue(db);
  queues.push(result);
  return result;
}
function claim(jobs: JobQueue, key = "private-session.jsonl") {
  jobs.enqueue("memory-phase1", key);
  const row = jobs.claim("memory-phase1");
  if (row === null) throw new Error("RAM job must be claimable");
  return row;
}
const attempt = {
  attempt: 1,
  provider: "fixture",
  model: "fixture",
  wire: "openai-chat-completions" as const,
  inputEstimate: 10,
  outputLimit: 20,
};
const actual = {
  prompt_tokens: 12,
  completion_tokens: 5,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 2 },
};
function model(fetchImpl: typeof fetch, events: ModelRequestLogEvent[] = []): ModelClient {
  const client = new ModelClient({
    configFile: resolve("ram-usage-config.toml"),
    fetchImpl,
    requestLog: {
      runtimeId: "11111111-1111-4111-8111-111111111111",
      emit: (event) => {
        events.push(event);
      },
    },
  });
  clients.push(client);
  return client;
}
function response(content = "done"): Response {
  return Response.json({
    model: "fixture",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: actual,
  });
}
async function call(client: ModelClient, accounting: ModelAttemptAccounting) {
  const bound = await client.bind(undefined, undefined, { purpose: "memory" }, accounting);
  expect(JSON.stringify(bound)).not.toMatch(/jobId|runId|requestId|accounting|ownership_token/u);
  return client
    .adapterFor(bound)
    .complete(bound, { messages: [{ role: "user", content: "ordinary safe request" }], tools: [] });
}
const registry = () => ({
  register: () => ({ id: "ram-nurse" }),
  setStatus: () => {},
  setDetail: () => {},
  unregister: () => {},
});

describe("WIKI011 durable independent background accounting", () => {
  it("exposes the original unsent proof only after the original model client drains", async () => {
    const jobs = queue(database()),
      job = claim(jobs),
      shutdown = new AbortController();
    const run = jobs.usageRun(job, () => {}, shutdown.signal),
      accounting = run.request("extract", {});
    const client = model(ram.deny as typeof fetch);
    const bound = await client.bind(undefined, undefined, { purpose: "memory" }, accounting);
    const capacity = client.capacityFor(bound);
    const original = capacity.owner.createRequest(capacity.binding, {
      purpose: "memory",
      demand: { kind: "tokens", input: 1, output: 1 },
      signal: shutdown.signal,
      accounting,
    });
    const held = await capacity.owner.acquire(original);
    shutdown.abort(new Error("original shutdown"));
    expect(held.signal.aborted).toBe(true);
    expect(capacity.owner.confirmsShutdownUnsent(accounting, shutdown.signal)).toBe(true);
    expect(client.confirmsShutdownUnsent(accounting, shutdown.signal)).toBe(false);
    await client.drain();
    expect(client.confirmsShutdownUnsent(accounting, shutdown.signal)).toBe(true);
  });

  it("migrates old RAM data and keeps original started tickets across run and lease changes", () => {
    const db = database(false);
    for (const migration of MIGRATIONS.filter((item) => item.version <= 7)) db.exec(migration.sql);
    db.exec(
      "CREATE TABLE schema_version(version INTEGER NOT NULL); INSERT INTO schema_version VALUES(7); INSERT INTO processed(session_file,processed_at) VALUES('old-original.jsonl',7)",
    );
    runMigrations(db);
    expect(db.prepare("SELECT session_file, processed_at FROM processed").get()).toEqual({
      session_file: "old-original.jsonl",
      processed_at: 7,
    });
    expect(queryMemoryUsage(db, {})).toMatchObject({
      coverage: "since-enabled",
      highwater: 0,
      data: [],
    });
    const jobs = queue(db),
      first = claim(jobs),
      run1 = jobs.usageRun(first, () => {});
    const request = run1.request("extract", {}),
      incurred = request.begin(attempt);
    expect(jobs.defer(first.kind, first.job_key, first.ownership_token)).toBe(true);
    incurred.settle(12, 5, actual); // Original incurred usage survives loss of the old lease.
    incurred.settle(12, 5, actual); // Idempotent confirmation appends no second outcome.
    expect(() => request.begin({ ...attempt, attempt: 2 })).toThrow();
    const second = claim(jobs),
      run2 = jobs.usageRun(second, () => {});
    expect(run2.jobId).toBe(run1.jobId);
    expect(run2.runId).not.toBe(run1.runId);
    run2.request("consolidate", {}).begin(attempt); // Simulated crash: no invented outcome.
    const reopened = queue(db),
      replacement = reopened.usageRun(second, () => {});
    expect(() => replacement.request("extract", {}).begin(attempt)).toThrow(
      MemoryUsageStorageError,
    );
    const page = queryMemoryUsage(db, {});
    expect(page.data.map((entry) => entry.state)).toEqual(["actual", "unconfirmed"]);
    expect(page.data[1]?.tokens.inputTokens).toBeNull();
    expect(JSON.stringify(page)).not.toContain(first.job_key);
    expect(db.prepare("SELECT COUNT(*) AS n FROM memory_usage_outcomes").get()?.n).toBe(1);
  });

  it("records each real HTTP retry once and keeps host identities out of the provider body", async () => {
    const db = database(),
      jobs = queue(db),
      row = claim(jobs),
      run = jobs.usageRun(row, () => {});
    const requests: string[] = [],
      events: ModelRequestLogEvent[] = [];
    const client = model(async (_url, init) => {
      requests.push(String(init?.body));
      const entries = queryMemoryUsage(db, {}).data;
      expect(entries).toHaveLength(requests.length);
      expect(entries.at(-1)?.state).toBe("unconfirmed");
      return requests.length === 1
        ? Response.json({ error: { message: "RAM temporary failure" } }, { status: 503 })
        : response();
    }, events);
    expect((await call(client, run.request("extract", {}))).text).toBe("done");
    const result = queryMemoryUsage(db, {});
    expect(result.data.map((entry) => [entry.attempt, entry.state])).toEqual([
      [1, "unknown"],
      [2, "actual"],
    ]);
    expect(new Set(result.data.map((entry) => entry.requestId)).size).toBe(1);
    expect(result.data[0]?.tokens.inputTokens).toBeNull();
    expect(result.data[1]?.tokens).toMatchObject({
      inputTokens: 12,
      outputTokens: 5,
      cacheReadTokens: 4,
      reasoningTokens: 2,
      cacheWriteTokens: null,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM memory_usage_outcomes").get()?.n).toBe(2);
    expect(requests.join("\n")).not.toMatch(/jobId|runId|requestId|ownership_token|sourceVersion/u);
    expect(
      events.some((event) => event.memory?.runId === run.runId && event.memory.phase === "extract"),
    ).toBe(true);
  });

  it("fails closed on storage faults and prevents scheduler retry of an unconfirmed paid request", async () => {
    for (const where of ["starts", "outcomes"] as const) {
      const db = database(),
        jobs = queue(db);
      db.exec(
        `CREATE TRIGGER fixture_failure BEFORE INSERT ON memory_usage_${where} BEGIN SELECT RAISE(ABORT,'RAM storage fault'); END`,
      );
      let sent = 0;
      const client = model(async () => {
        sent++;
        return response();
      });
      const processor: MemoryProcessor = {
        listPending: async () => ["failure.jsonl", "next.jsonl"],
        processOne: async (_name, _dir, _owner, control) => {
          if (control?.usage === undefined) throw new Error("Scheduler omitted accounting owner");
          await call(client, control.usage.request("extract", {}));
          return 0;
        },
      };
      const store = { drain: async () => {} } as unknown as MemoryStore;
      const scheduler = new MemoryScheduler({
        queue: jobs,
        store,
        processor,
        registry: registry(),
        maxJobsPerTick: 2,
      });
      try {
        const failure = await scheduler
          .tick("RAM-SESSIONS", false)
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(MemoryUsageStorageError);
        expect((failure as Error).cause).toBeInstanceOf(Error);
        expect(sent).toBe(where === "starts" ? 0 : 1);
        const row = db
          .prepare("SELECT status,retry_remaining FROM jobs WHERE job_key='failure.jsonl'")
          .get();
        expect(row).toEqual({ status: "failed", retry_remaining: 0 });
        expect(db.prepare("SELECT status FROM jobs WHERE job_key='next.jsonl'").get()?.status).toBe(
          "pending",
        );
        await expect(scheduler.tick("RAM-SESSIONS", false)).rejects.toBe(failure);
        expect(db.prepare("SELECT status FROM jobs WHERE job_key='next.jsonl'").get()?.status).toBe(
          "pending",
        );
        expect(sent).toBe(where === "starts" ? 0 : 1);
        const page = queryMemoryUsage(db, {});
        expect(page.data.map((entry) => entry.state)).toEqual(
          where === "starts" ? [] : ["unconfirmed"],
        );
        if (where === "outcomes") {
          const reopened = queue(db);
          reopened.enqueue("memory-phase1", "failure.jsonl");
          expect(reopened.claim("memory-phase1", ["next.jsonl"])).toBeNull();
        }
      } finally {
        await scheduler.drain();
      }
    }
  });

  it("attributes the actual scheduled Pipeline extract and consolidate to its captured source generation", async () => {
    const db = database(),
      jobs = queue(db),
      workspace = resolve("RAM-WORKSPACE");
    ram.lines = [
      { role: "system", name: "codant_session_context", version: 1, workspaceRoot: workspace },
      { role: "user", content: "remember this stable project convention" },
      { role: "assistant", content: "the existing convention is stable and useful" },
    ].map((record) => JSON.stringify(record) + "\n");
    const source = "sha256-v1:" + createHash("sha256").update(ram.lines.join("")).digest("hex");
    const savedSource = ram.lines.join("");
    const candidate = {
      type: "project",
      title: "convention",
      importance: 7,
      content: "stable convention",
    };
    let sent = 0,
      processed: string | undefined;
    const client = model(async () => {
      sent++;
      expect(processed).toBeUndefined();
      return response(sent === 1 ? JSON.stringify([candidate]) : JSON.stringify({ ops: [] }));
    });
    const store = {
      writeEnabled: true,
      listUnprocessed: async () => ["original.jsonl"],
      pendingAutomatic: async () => [],
      knownAutomatic: async () => undefined,
      hasProcessed: () => false,
      consolidationCards: async () => [],
      prepareAutomatic: async (identity: unknown, ops: readonly unknown[]) => ({
        source: identity,
        ops,
      }),
      commitAutomatic: async (_plan: unknown, control: { verifySource(): Promise<void> }) => {
        await control.verifySource();
        return { added: 0, updated: 0, deleted: 0 };
      },
      ratchet: async () => ({ archived: 0, deleted: 0 }),
      markProcessed: (_name: string, version: string) => {
        processed = version;
      },
      drain: async () => {},
    } as unknown as MemoryStore;
    const pipeline = new MemoryPipeline({ store, modelClient: client });
    const scheduler = new MemoryScheduler({
      queue: jobs,
      store,
      processor: pipeline,
      registry: registry(),
      maxJobsPerTick: 1,
    });
    try {
      expect((await scheduler.tick(resolve("RAM-SESSIONS"), false)).done).toBe(1);
      expect(sent).toBe(2);
      expect(processed).toBe(source);
      const entries = queryMemoryUsage(db, {}).data;
      expect(entries.map((entry) => entry.phase)).toEqual(["extract", "consolidate"]);
      expect(new Set(entries.map((entry) => entry.runId)).size).toBe(1);
      expect(new Set(entries.map((entry) => entry.requestId)).size).toBe(2);
      expect(
        entries.every((entry) => entry.sourceVersion === source && entry.state === "actual"),
      ).toBe(true);
      expect(
        entries.every((entry) => entry.taskId === undefined && entry.rootTaskId === undefined),
      ).toBe(true);
      expect(ram.lines.join("")).toBe(savedSource);
      expect(ram.closed).toBe(ram.opened);
    } finally {
      await scheduler.drain();
      await pipeline.drain();
    }
  });
});
