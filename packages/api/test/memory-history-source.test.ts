import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import {
  JobQueue,
  MIGRATIONS,
  runMigrations,
  MemoryPipeline,
  MemoryAntibodyBindingError,
  projectScope,
} from "@codant/core/memory";
import type { MemoryHistorySource, MemoryStore, MemoryTaskCapture } from "@codant/core/memory";
import type { AntRegistry } from "@codant/core/ant";
import { LogicalHistorySource } from "@codant/core/ant";
import { ModelClient } from "@codant/core/model";
import { ScoutMemory } from "../src/scout-memory.js";
import type { MemoryDegradedNotice } from "../src/scout-memory.js";

// Real binding migrations/Queue/ScoutMemory/Scheduler/drain; source-reader,
// model-task processing and lstat are finite RAM ports. No real history/FD,
// subprocess/model or disk SQLite is opened by this fixture.
const ram = vi.hoisted(() => ({
  path: "",
  missing: false,
  deny: () => {
    throw new Error("Native IO is forbidden in memory source fixture");
  },
  stat: vi.fn(),
  read: vi.fn(),
}));
vi.mock("node:fs", async (original) => {
  const source = await original<Record<string, unknown>>();
  Object.assign(ram.deny, { native: ram.deny });
  const ports = Object.fromEntries(
    Object.entries(source)
      .filter(([key]) => key !== "default")
      .map(([key, value]) => [key, typeof value === "function" ? ram.deny : value]),
  );
  ports.promises = Object.fromEntries(
    Object.entries(source.promises as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === "function" ? ram.deny : value,
    ]),
  );
  return { ...ports, default: ports };
});
vi.mock("node:fs/promises", () => ({
  lstat: async (path: string) => {
    if (path !== ram.path) return ram.deny();
    ram.stat(path);
    if (ram.missing) throw Object.assign(new Error("RAM logical entry absent"), { code: "ENOENT" });
    return { isFile: () => true };
  },
  readFile: (...args: unknown[]) => ram.read(...args),
  writeFile: ram.deny,
  mkdir: ram.deny,
  open: ram.deny,
  stat: ram.deny,
  readdir: ram.deny,
  rename: ram.deny,
  unlink: ram.deny,
  rm: ram.deny,
}));
vi.mock("node:child_process", () => ({ spawn: ram.deny, exec: ram.deny, execFile: ram.deny }));
const resources: { memory: ScoutMemory; pending?: Promise<void>; expected?: unknown }[] = [];
const databases: DatabaseSync[] = [],
  queues: JobQueue[] = [];
let sourceJourney: object | undefined;
beforeEach(() => {
  if (sourceJourney !== undefined)
    throw new Error("Original arc journey retained", { cause: sourceJourney });
  vi.stubGlobal("fetch", ram.deny);
  ram.missing = false;
  ram.stat.mockReset();
  ram.read.mockReset().mockImplementation(ram.deny);
  vi.spyOn(MemoryPipeline.prototype, "listPending").mockResolvedValue([]);
  vi.spyOn(MemoryPipeline.prototype, "runForTask").mockResolvedValue(undefined);
  vi.spyOn(MemoryPipeline.prototype, "runAntibody").mockResolvedValue(undefined);
});
afterEach(async () => {
  if (sourceJourney !== undefined)
    throw new Error("Original arc journey retained", { cause: sourceJourney });
  const failures: unknown[] = [];
  for (const item of resources.splice(0)) {
    item.pending ??= item.memory.drain();
    try {
      await item.pending;
    } catch (cause) {
      if (cause !== item.expected) failures.push(cause);
    }
    if (item.memory.hasActiveWork) failures.push(new Error("RAM memory resources remain active"));
  }
  for (const item of queues.splice(0)) {
    try {
      item.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const db of databases.splice(0)) {
    try {
      if (db.isOpen) db.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (failures.length) throw new AggregateError(failures, "RAM memory source cleanup failed");
});
function database(migrate = true) {
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  databases.push(db);
  if (migrate) runMigrations(db);
  return db;
}
function queue(db: DatabaseSync) {
  const value = new JobQueue(db);
  queues.push(value);
  return value;
}
function fixture(source?: MemoryHistorySource, sessionId?: string) {
  const db = database(),
    jobs = queue(db),
    bus = new PheromoneBus(new FakeClock()),
    workspace = resolve("RAM-WORKSPACE"),
    root = resolve("RAM-DATA/memory");
  const task = bus.submit({
    title: "RAM terminal original",
    ...(sessionId === undefined
      ? {}
      : {
          sessionSubmission: {
            version: 1 as const,
            submissionId: randomUUID(),
            sessionId,
            kind: "message" as const,
            requestFingerprint: "a".repeat(64),
          },
        }),
  });
  const lease = bus.claim(task.id, "ram-agent");
  bus.fail(task.id, "ram-agent", lease.generation, "RAM known failure");
  jobs.registerAntibodyTask(task.id, workspace, source);
  ram.path = join(resolve(root, ".."), "task-history", task.id + ".jsonl");
  const notices: MemoryDegradedNotice[] = [];
  const memory = new ScoutMemory({
    bus,
    jobQueue: jobs,
    modelClient: {} as ModelClient,
    memory: { root, writeEnabled: true, drain: async () => {} } as MemoryStore,
    registry: {
      register: () => ({ id: "ram-nurse" }),
      setStatus() {},
      setDetail() {},
      unregister() {},
      capacityOf: () => ({ slotsFree: true, totalFree: true, depthOk: true }),
    } as unknown as AntRegistry,
    onDegraded: (notice) => {
      notices.push(notice);
    },
  });
  const owned = { memory } as (typeof resources)[number];
  resources.push(owned);
  return { db, jobs, bus, workspace, taskId: task.id, memory, notices, owned };
}
async function drain(f: ReturnType<typeof fixture>, expected?: unknown) {
  f.owned.pending = f.memory.drain();
  if (expected === undefined) await f.owned.pending;
  else {
    const error = await f.owned.pending.then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toContain(expected);
    f.owned.expected = error;
  }
}

describe("A08 history namespace is durable and ordinary Session sources do not poison Task drain", () => {
  it("migrates old null sources without changing rows and conditionally fills only consistent provenance", () => {
    const db = database(false),
      workspace = resolve("RAM-WORKSPACE");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 8)) db.exec(migration.sql);
    db.exec(
      "CREATE TABLE schema_version(version INTEGER NOT NULL); INSERT INTO schema_version VALUES(8)",
    );
    db.prepare(
      "INSERT INTO memory_antibody_tasks(task_id,workspace_root,scan_order) VALUES(?,?,7)",
    ).run("old-task", workspace);
    runMigrations(db);
    const jobs = queue(db);
    expect(jobs.antibodyBinding("old-task")).toEqual({
      taskId: "old-task",
      workspaceRoot: workspace,
    });
    expect(db.prepare("SELECT scan_order,history_source FROM memory_antibody_tasks").get()).toEqual(
      { scan_order: 7, history_source: null },
    );
    const source = { version: 1, kind: "session", sessionId: "legacy-chat" } as const;
    jobs.registerAntibodyTask("old-task", workspace, source);
    jobs.registerAntibodyTask("old-task", workspace, source);
    jobs.registerAntibodyTask("old-task", workspace);
    expect(jobs.antibodyBinding("old-task")?.historySource).toEqual(source);
    expect(() =>
      jobs.registerAntibodyTask("old-task", workspace, { version: 1, kind: "task" }),
    ).toThrow(MemoryAntibodyBindingError);
    expect(() =>
      jobs.registerAntibodyTask("old-task", resolve("OTHER-RAM-WORKSPACE"), source),
    ).toThrow(MemoryAntibodyBindingError);
    expect(db.prepare("SELECT scan_order FROM memory_antibody_tasks").get()?.scan_order).toBe(7);
    db.exec("UPDATE memory_antibody_tasks SET history_source='broken-json'");
    expect(() => jobs.antibodyBinding("old-task")).toThrow(MemoryAntibodyBindingError);
  });

  it("skips Session Task reading during discovery while retaining real failed-task antibody admission and normal drain", async () => {
    const f = fixture({ version: 1, kind: "session", sessionId: "original-session" });
    const read = vi.spyOn(MemoryPipeline.prototype, "taskSource").mockImplementation(ram.deny);
    await f.memory.sweepMemories(resolve("RAM-SESSIONS"), false);
    expect(read).not.toHaveBeenCalled();
    expect(ram.stat).not.toHaveBeenCalled();
    expect(MemoryPipeline.prototype.runAntibody).toHaveBeenCalledOnce();
    expect(f.db.prepare("SELECT kind,status FROM jobs").all()).toEqual([
      { kind: "memory-antibody", status: "done" },
    ]);
    expect(f.notices).toEqual([]);
    await drain(f);
  });

  it("uses immutable sessionSubmission as positive evidence for an old unknown binding", async () => {
    const f = fixture(undefined, "original-accepted-session");
    const read = vi.spyOn(MemoryPipeline.prototype, "taskSource").mockImplementation(ram.deny);
    await f.memory.scheduleTaskMemory(f.taskId, f.workspace);
    expect(f.jobs.antibodyBinding(f.taskId)?.historySource).toEqual({
      version: 1,
      kind: "session",
      sessionId: "original-accepted-session",
    });
    expect(read).not.toHaveBeenCalled();
    expect(ram.stat).not.toHaveBeenCalled();
    await drain(f);
  });

  it("treats only an old unknown missing logical entry as unclassified, preserving the binding and drain", async () => {
    const f = fixture();
    ram.missing = true;
    const read = vi.spyOn(MemoryPipeline.prototype, "taskSource").mockImplementation(ram.deny);
    await f.memory.sweepMemories(resolve("RAM-SESSIONS"), false);
    expect(read).not.toHaveBeenCalled();
    expect(ram.stat).toHaveBeenCalledWith(ram.path);
    const notice = f.notices.find((item) => item.reason === "task_source_unclassified");
    expect(notice).toBeDefined();
    expect(notice).not.toHaveProperty("cause");
    expect(f.jobs.antibodyBinding(f.taskId)?.historySource).toBeUndefined();
    await drain(f);
  });

  it.each([
    "known-task-missing",
    "unknown-existing-entry-missing-segment",
    "unknown-existing-entry-corrupt",
  ] as const)("retains the original strong cause for %s", async (kind) => {
    const f = fixture(kind === "known-task-missing" ? { version: 1, kind: "task" } : undefined);
    const error = kind.endsWith("corrupt")
      ? new Error("RAM identity mismatch")
      : Object.assign(new Error("RAM reader source absent"), { code: "ENOENT" });
    vi.spyOn(MemoryPipeline.prototype, "taskSource").mockRejectedValue(error);
    await f.memory.scheduleTaskMemory(f.taskId, f.workspace);
    expect(ram.stat).toHaveBeenCalledTimes(kind === "known-task-missing" ? 0 : 1);
    expect(f.notices.find((item) => item.reason === "task_source_unavailable")?.cause).toBe(error);
    expect(f.notices.some((item) => item.reason === "task_source_unclassified")).toBe(false);
    await drain(f, error);
  });

  it("fills Task only after the complete reader port succeeds and keeps the accepted frozen source on rediscovery", async () => {
    const f = fixture();
    const read = vi
      .spyOn(MemoryPipeline.prototype, "taskSource")
      .mockImplementation(async (_directory, capture: MemoryTaskCapture) => ({
        ...capture,
        agentId: "original-task-agent",
        generation: 0,
        watermark: "sha256-v1:" + "b".repeat(64),
      }));
    await f.memory.scheduleTaskMemory(f.taskId, f.workspace);
    await f.memory.sweepMemories(resolve("RAM-SESSIONS"), false);
    expect(f.jobs.antibodyBinding(f.taskId)?.historySource).toEqual({ version: 1, kind: "task" });
    const before = f.db.prepare("SELECT job_key FROM jobs WHERE kind='memory-task'").all();
    expect(before).toHaveLength(1);
    await f.memory.sweepMemories(resolve("RAM-SESSIONS"), false);
    expect(f.db.prepare("SELECT job_key FROM jobs WHERE kind='memory-task'").all()).toEqual(before);
    expect(MemoryPipeline.prototype.runForTask).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalled();
    await drain(f);
  });
});

it("DDD13 accepted compact arc keeps its original source binding through its own successful sweep", async () => {
  const work: {
    original: Promise<unknown>;
    observer?: Promise<void>;
    done: boolean;
    failure?: { reason: unknown };
  }[] = [];
  const graph: Record<string, unknown> = { work };
  sourceJourney = graph;
  function own<T>(original: Promise<T>): Promise<T> {
    const record: (typeof work)[number] = { original, done: false };
    work.push(record);
    record.observer = original.then(
      () => {
        record.done = true;
      },
      (reason: unknown) => {
        record.done = true;
        record.failure = { reason };
      },
    );
    return original;
  }
  try {
    const root = resolve("RAM-ARC-DATA"),
      workspace = resolve(root, "workspace"),
      sessions = resolve(root, "sessions"),
      name = "accepted.arc-1.jsonl",
      path = join(sessions, name),
      configPath = join(root, "config.toml");
    const lines = Object.freeze(
      [
        { role: "system", name: "codant_session_context", version: 1, workspaceRoot: workspace },
        {
          role: "user",
          content:
            "Keep this stable project convention. " +
            "Original source evidence. ".repeat(150) +
            " FULL_SOURCE_END",
        },
        { role: "assistant", content: "The user supplied this project convention." },
      ].map((row) => JSON.stringify(row) + "\n"),
    );
    const bytes = Buffer.from(lines.join("")),
      watermark = "sha256-v1:" + createHash("sha256").update(bytes).digest("hex");
    graph.source = { path, bytes, lines, watermark };
    ram.path = path;
    const sources: { closes: number }[] = [];
    vi.spyOn(LogicalHistorySource, "open").mockImplementation((requested, _files, signal) => {
      if (requested !== path) return ram.deny();
      signal?.throwIfAborted();
      const source = { closes: 0 };
      sources.push(source);
      return own(
        Promise.resolve({
          async *lines(current?: AbortSignal) {
            for (const raw of lines) {
              current?.throwIfAborted();
              yield { raw };
            }
          },
          close: () => {
            source.closes++;
            return own(Promise.resolve());
          },
        } as unknown as LogicalHistorySource),
      );
    });
    const config =
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="https://memory.fixture.invalid/v1"\nauth="none"\nrequest_max_retries=0\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n';
    ram.read.mockImplementation((requested: unknown) => {
      if (requested !== configPath) return ram.deny();
      return own(Promise.resolve(config));
    });
    const candidate = {
      title: "Original archive convention",
      type: "project",
      importance: 8,
      content: "Keep the user's stable project convention.",
    };
    const requests: { url: string; body: string }[] = [];
    const client = new ModelClient({
      configFile: configPath,
      authFile: join(root, "auth.toml"),
      fetchImpl: (input, init) => {
        const url = String(input);
        if (url !== "https://memory.fixture.invalid/v1/chat/completions" || requests.length >= 2)
          return ram.deny();
        requests.push({ url, body: String(init?.body) });
        const content = requests.length === 1 ? [candidate] : { ops: [{ op: "ADD", candidate }] };
        return own(
          Promise.resolve(
            Response.json({
              model: "fixture",
              choices: [
                {
                  message: { role: "assistant", content: JSON.stringify(content) },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 5 },
            }),
          ),
        );
      },
    });
    graph.client = client;
    const db = new DatabaseSync(":memory:", { allowExtension: false });
    graph.db = db;
    runMigrations(db);
    const jobs = new JobQueue(db);
    graph.queue = jobs;
    type Source = Parameters<MemoryStore["prepareAutomatic"]>[0];
    type Mutations = Parameters<MemoryStore["prepareAutomatic"]>[1];
    type Plan = Awaited<ReturnType<MemoryStore["prepareAutomatic"]>>;
    const plans: { source: Source; ops: Mutations; plan: Plan }[] = [],
      cards: unknown[] = [],
      processed = new Map<string, string>();
    graph.publication = { plans, cards, processed };
    const store = {
      root: join(root, "memory"),
      writeEnabled: true,
      listUnprocessed: () => own(Promise.resolve([])),
      pendingAutomatic: () => own(Promise.resolve([])),
      knownAutomatic: () => own(Promise.resolve(undefined)),
      hasProcessed: (file: string, version: string) => processed.get(file) === version,
      consolidationCards: () => own(Promise.resolve([])),
      validateAutomatic: () => own(Promise.resolve()),
      prepareAutomatic: (source: Source, ops: Mutations) => {
        const plan = { source, ops } as unknown as Plan;
        plans.push({ source, ops, plan });
        return own(Promise.resolve(plan));
      },
      commitAutomatic: (plan: Plan, control: Parameters<MemoryStore["commitAutomatic"]>[1]) =>
        own(
          (async () => {
            const accepted = plans.find((entry) => entry.plan === plan);
            if (accepted === undefined || control === undefined) return ram.deny();
            await control.verifySource();
            for (const op of accepted.ops) {
              if (op.kind !== "ADD") return ram.deny();
              cards.push({ ...op.input });
            }
            return { added: accepted.ops.length, updated: 0, deleted: 0 };
          })(),
        ),
      markProcessed: (file: string, version: string) => {
        processed.set(file, version);
      },
      ratchet: vi.fn(() => own(Promise.resolve({ archived: 0, deleted: 0 }))),
      drain: () => own(Promise.resolve()),
    } as unknown as MemoryStore;
    const degraded = vi.fn(),
      fatal = vi.fn();
    const memory = new ScoutMemory({
      bus: new PheromoneBus(new FakeClock()),
      memory: store,
      jobQueue: jobs,
      modelClient: client,
      onDegraded: degraded,
      onFatal: fatal,
      registry: {
        register: () => ({ id: "ram-arc-nurse" }),
        setStatus() {},
        setDetail() {},
        unregister() {},
        capacityOf: () => ({ slotsFree: true, totalFree: true, depthOk: true }),
      } as unknown as AntRegistry,
    });
    graph.memory = memory;
    const sweeps: Promise<void>[] = [];
    graph.sweeps = sweeps;
    const originalSweep = memory.sweepMemories.bind(memory);
    vi.spyOn(memory, "sweepMemories").mockImplementation((...args) => {
      const original = own(originalSweep(...args));
      sweeps.push(original);
      return original;
    });
    const admission = own(
      memory.onCompacted("Summary is auxiliary, never the source", workspace, path),
    );
    graph.admission = admission;
    await admission;
    expect(sweeps).toHaveLength(1);
    const sweep = sweeps[0];
    if (sweep === undefined) throw new Error("Original admitted sweep missing");
    await sweep;
    expect(degraded).not.toHaveBeenCalled();
    expect(fatal).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(JSON.parse(request.body)).not.toHaveProperty("tools");
    expect(cards).toEqual([{ ...candidate, scope: projectScope(workspace), originSession: name }]);
    expect(plans).toHaveLength(1);
    expect(store.ratchet).toHaveBeenCalledOnce();
    expect(plans[0]?.source).toEqual({
      kind: "session",
      scope: projectScope(workspace),
      key: name,
      version: watermark,
    });
    expect([...processed]).toEqual([[name, watermark]]);
    const rows = db.prepare("SELECT kind,job_key,status,input_watermark FROM jobs").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "memory-session-exit",
      status: "done",
      input_watermark: watermark,
    });
    const queued = JSON.parse(String(rows[0]?.job_key));
    expect(queued).toMatchObject({ version: 1, name, workspaceRoot: workspace });
    expect(Object.keys(queued).sort()).toEqual(["name", "requestId", "version", "workspaceRoot"]);
    expect(queued.requestId).toMatch(/^[a-f0-9-]{36}$/u);
    expect(MemoryPipeline.prototype.runForTask).not.toHaveBeenCalled();
    expect(MemoryPipeline.prototype.runAntibody).not.toHaveBeenCalled();
    expect(Buffer.from(lines.join(""))).toEqual(bytes);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((source) => source.closes === 1)).toBe(true);
    graph.memoryDrain = own(memory.drain());
    await graph.memoryDrain;
    expect(memory.hasActiveWork).toBe(false);
    client.close();
    graph.clientDrain = own(client.drain());
    await graph.clientDrain;
    expect(client.hasActiveWork).toBe(false);
    expect(client.capacitySnapshot().status).toBe("closed");
    jobs.close();
    graph.queueClosed = true;
    db.close();
    graph.dbClosed = true;
    expect(db.isOpen).toBe(false);
    expect(work.every((record) => record.done && record.failure === undefined)).toBe(true);
    await Promise.all(work.map((record) => record.observer));
    sourceJourney = undefined;
  } catch (reason) {
    graph.failure = { reason };
    throw reason;
  }
});
