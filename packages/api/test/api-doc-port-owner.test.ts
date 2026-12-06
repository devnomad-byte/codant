/** Two original API doc-port failures; real compiled core/API owners and new D-only history. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AntRegistry,
  DEFAULT_PROJECT_DOC_CONFIG,
  LogicalHistorySource,
  Mailbox,
  SessionHistoryWriter,
  WorkerAnt,
  antMessageSchema,
  envelopesOf,
  recordOf,
} from "@codant/core/ant";
import type { AntMailProjection, AntMessage } from "@codant/core/ant";
import { PheromoneBus, systemClock } from "@codant/core/bus";
import { HookEngine } from "@codant/core/hooks";
import type { ModelClient, NeutralMessage, ModelRequest, WireAdapter } from "@codant/core/model";

import { ScoutRuntime } from "../src/scout.js";

const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in API doc-port fixture");
  }),
  git: vi.fn(async () => undefined),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));
// Only the internal leaf of the same current public core build is replaced; no native fallback.
vi.mock("../../core/dist/ant/git-info.js", () => ({ collectGitInfo: external.git }));

const operations = new Set<Promise<unknown>>();
const writers = new Set<SessionHistoryWriter>();
const readerCloses = new Set<() => Promise<void>>();
const controllers = new Set<AbortController>();
const intervals = new Set<NodeJS.Timeout>();
const runtimes = new Map<ScoutRuntime, AntRegistry>();
const workers = new Map<
  WorkerAnt,
  { registry: AntRegistry; antId: string; bus: PheromoneBus; taskId?: string }
>();
const observers = new Set<{ dispose: () => void; mailbox: Mailbox; path: string }>();
let blockedCleanup: AggregateError | undefined;
let data: string, workspace: string, model: ModelClient;
let calls: ModelRequest[];
let bind: ReturnType<typeof vi.fn>, adapterFor: ReturnType<typeof vi.fn>;
const policy = "API acceptance fixture: ordinary text only.\n";

function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.catch(() => undefined); // Observed again by the same original owner during cleanup.
  return operation;
}
async function historyBytes(dir: string, id: string): Promise<string> {
  const source = await own(
    LogicalHistorySource.open(join(dir, id + ".jsonl"), undefined, undefined, (close) =>
      readerCloses.add(close),
    ),
  );
  const close = () => source.close();
  readerCloses.add(close);
  try {
    const size = Number((await own(source.stat({ bigint: true }))).size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024)
      throw new Error("Original API history outside fixture bound");
    let raw = "";
    for await (const line of source.lines()) raw += line.raw;
    expect(Buffer.byteLength(raw)).toBe(size);
    return raw;
  } finally {
    await own(close());
    readerCloses.delete(close);
  }
}

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    operations.size ||
    writers.size ||
    readerCloses.size ||
    controllers.size ||
    intervals.size ||
    runtimes.size ||
    workers.size ||
    observers.size
  )
    throw new Error("Original API owners retained");
  const set = globalThis.setInterval,
    clear = globalThis.clearInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay, ...args) => {
    const handle = set(callback, delay, ...args);
    intervals.add(handle);
    return handle;
  });
  vi.spyOn(globalThis, "clearInterval").mockImplementation((handle) => {
    clear(handle);
    if (typeof handle === "object" && handle !== null) intervals.delete(handle);
  });
  const root = mkdtempSync(join(tmpdir(), "codant-api-doc-port-"));
  data = join(root, "data");
  workspace = join(root, "workspace");
  mkdirSync(data);
  mkdirSync(workspace);
  mkdirSync(join(workspace, ".git"));
  writeFileSync(join(workspace, "AGENTS.md"), policy, { flag: "wx" });
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
  external.git.mockClear();
  calls = [];
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete: async (_bound, request) => {
      if (calls.length !== 0) throw new Error("Only one original RAM model request is allowed");
      calls.push(request);
      return { text: "收到，照办", toolCalls: [], finishReason: "stop", usage: {}, model: "m" };
    },
    stream: external.denied,
  };
  bind = vi.fn(async () => ({
    alias: "m",
    provider: "fixture",
    wire: "openai-chat-completions",
    model: "m",
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  }));
  adapterFor = vi.fn(() => adapter);
  model = {
    readProjectDocConfig: async () => structuredClone(DEFAULT_PROJECT_DOC_CONFIG),
    bind,
    adapterFor,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }) as const,
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
});

afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const controller of controllers) controller.abort(new Error("API fixture cleanup"));
  for (const runtime of runtimes.keys()) {
    try {
      runtime.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const worker of workers.keys()) {
    try {
      worker.stopSandbox();
    } catch (error) {
      failures.push(error);
    }
  }
  const settled = await Promise.allSettled(operations);
  for (const result of settled) if (result.status === "rejected") failures.push(result.reason);
  for (const [runtime, registry] of runtimes) {
    try {
      await runtime.drain();
      expect(runtime.hasActiveWork()).toBe(false);
      expect(runtime.sessions.activeTurns).toBe(0);
      expect(registry.list()).toEqual([]);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const [worker, owner] of workers) {
    try {
      await worker.drainSandbox();
      worker.assertSandboxSettled();
      const reads = await worker.readResources.drain();
      const images = await worker.imageFiles.drain();
      if (reads.length || images.length) throw new AggregateError([...reads, ...images]);
      worker.readResources.assertSettled(worker);
      worker.imageFiles.assertSettled(worker);
      if (owner.taskId !== undefined && owner.bus.taskGet(owner.taskId).task.status === "claimed")
        owner.bus.cancel(owner.taskId, "API fixture host closes original task");
      owner.registry.unregister(owner.antId, "fixture-completed");
      expect(owner.registry.list()).toEqual([]);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) {
    for (const writer of writers) {
      try {
        await writer.drain();
        expect(writer.hasUnconfirmedWork).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const close of readerCloses) {
      try {
        await close();
        readerCloses.delete(close);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const observer of observers) {
      try {
        expect(observer.mailbox.hasUnread(observer.path)).toBe(false);
        observer.dispose();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (intervals.size) failures.push(new Error("Original interval was not cleared by its owner"));
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original API owners retained");
    throw blockedCleanup;
  }
  operations.clear();
  writers.clear();
  controllers.clear();
  runtimes.clear();
  workers.clear();
  observers.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // All fixture history and directories remain available; no recursive cleanup or timer wipe.
});

describe("W-Q3 mailbox 语义（D 组，worker 直测）", () => {
  it("WorkerAnt.runTask 轮首采用同 ID 的结构化邮箱消息", async () => {
    const bus = new PheromoneBus(systemClock());
    const registry = new AntRegistry();
    const handle = registry.register("worker");
    const controller = new AbortController();
    controllers.add(controller);
    const mailbox = new Mailbox();
    const worker = new WorkerAnt({
      id: handle.id,
      bus,
      modelClient: model,
      workspaceRoot: workspace,
      getMode: () => "auto",
      hooks: new HookEngine(undefined),
      signal: controller.signal,
    });
    const owner = { registry, antId: handle.id, bus, taskId: undefined as string | undefined };
    workers.set(worker, owner);
    worker.attachMailbox(mailbox, handle.agentPath);
    mailbox.send("/queen", handle.agentPath, "优先用 pnpm", "queue");
    const original = mailbox.peek(handle.agentPath)[0];
    if (original === undefined) throw new Error("Original queued mail missing");
    expect(antMessageSchema.parse(original)).toEqual(original);
    const history: NeutralMessage[] = [];
    const task = bus.submit({ title: "t", acceptance: "a" });
    owner.taskId = task.id;
    const lease = bus.claim(task.id, worker.id);
    const writer = new SessionHistoryWriter(join(data, "tasks"), task.id, {
      segmented: true,
    });
    writers.add(writer);
    let persisted = 0;
    const stored: { path: string; messages: readonly AntMessage[]; raw: string }[] = [];
    const submitted: {
      path: string;
      projections: readonly AntMailProjection[];
      receiver: { taskId: string; generation: number };
    }[] = [];
    const dispose = mailbox.observe({
      stored: async (path, messages) => {
        stored.push({ path, messages, raw: await own(historyBytes(writer.dir, writer.sessionId)) });
      },
      submitted: async (path, projections, receiver) => {
        submitted.push({ path, projections, receiver });
      },
    });
    observers.add({ dispose, mailbox, path: handle.agentPath });
    const running = own(
      worker.runTask(task.id, true, {
        history,
        persistHistory: async () => {
          const entries = envelopesOf(history);
          const suffix = entries.slice(persisted);
          if (suffix.length === 0) return;
          const payload = suffix
            .map((item) => JSON.stringify(recordOf(item.message, item.source, item)) + "\n")
            .join("");
          await own(writer.append(payload));
          persisted = entries.length;
        },
      }),
    );
    await expect(running).resolves.toMatchObject({
      kind: "answer",
      reply: "收到，照办",
      hadToolActivity: false,
    });
    await own(writer.drain());
    expect(writer.hasUnconfirmedWork).toBe(false);
    expect(persisted).toBe(history.length);
    expect(calls).toHaveLength(1);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.path).toBe(handle.agentPath);
    expect(stored[0]?.messages[0]).toBe(original);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      path: handle.agentPath,
      projections: [
        {
          message: original,
          totalBytes: Buffer.byteLength(original.content),
          visibleBytes: Buffer.byteLength(original.content),
          truncated: false,
        },
      ],
      receiver: { taskId: task.id, generation: lease.generation },
    });
    const requestMail = calls[0]?.messages.find(
      (message) =>
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.startsWith('{"version":1,"source":"ant-mailbox",'),
    );
    if (requestMail === undefined || typeof requestMail.content !== "string")
      throw new Error("Original typed request mail missing");
    const projection = JSON.parse(requestMail.content) as Record<string, unknown>;
    expect(projection).toMatchObject({
      version: 1,
      source: "ant-mailbox",
      message: original,
      totalBytes: Buffer.byteLength(original.content),
      visibleBytes: Buffer.byteLength(original.content),
      truncated: false,
    });
    expect(antMessageSchema.parse(projection.message)).toEqual(original);
    const raw = await own(historyBytes(writer.dir, writer.sessionId));
    expect(raw.startsWith(stored[0]?.raw ?? "missing original stored receipt")).toBe(true);
    const rows = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { role: string; content: string; recordId: string });
    const mailRows = rows.filter(
      (row) =>
        row.role === "user" && row.content.startsWith('{"version":1,"source":"ant-mailbox",'),
    );
    expect(mailRows).toHaveLength(1);
    const rawMail = JSON.parse(mailRows[0]?.content ?? "null") as Record<string, unknown>;
    expect(rawMail).toMatchObject({ version: 1, source: "ant-mailbox", message: original });
    expect(antMessageSchema.parse(rawMail.message)).toEqual(original);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ role: "user", content: task.title });
    expect(rows[2]).toMatchObject({ role: "assistant", content: "收到，照办" });
    expect(mailbox.hasUnread(handle.agentPath)).toBe(false);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(bus.taskGet(task.id).lease).toMatchObject({
      agentId: handle.id,
      generation: lease.generation,
    });
    expect(external.git).toHaveBeenCalledTimes(1);
  });
});

describe("DDD11 session persistence", () => {
  it("resumes by id with history rebuilt (U02)", async () => {
    const writer = new SessionHistoryWriter(join(data, "sessions"), "chat-torestore", {
      segmented: true,
    });
    writers.add(writer);
    const seed =
      JSON.stringify({ ts: 1, role: "user", content: "我叫小明" }) +
      "\n" +
      JSON.stringify({ ts: 1, role: "assistant", content: "你好小明" }) +
      "\n";
    await own(writer.append(seed));
    await own(writer.drain());
    expect(writer.hasUnconfirmedWork).toBe(false);
    const prefix = await own(historyBytes(writer.dir, writer.sessionId));
    expect(prefix).toBe(seed);
    const bus = new PheromoneBus(systemClock()),
      registry = new AntRegistry();
    const runtime = new ScoutRuntime({
      bus,
      modelClient: model,
      registry,
      dataDir: data,
      hooks: new HookEngine(undefined),
    });
    runtimes.set(runtime, registry);
    const restored = await own(runtime.sessions.resume("chat-torestore", workspace));
    expect(restored.id).toBe("chat-torestore");
    expect(restored.history).toEqual([
      { role: "user", content: "我叫小明" },
      { role: "assistant", content: "你好小明" },
    ]);
    expect(restored.projectDoc).toEqual({
      content: policy,
      files: [join(workspace, "AGENTS.md")],
      truncated: false,
    });
    expect(registry.list()).toHaveLength(1);
    expect(await own(historyBytes(writer.dir, writer.sessionId))).toBe(prefix);
    runtime.stop();
    await own(runtime.drain());
    expect(runtime.hasActiveWork()).toBe(false);
    expect(runtime.sessions.activeTurns).toBe(0);
    expect(registry.list()).toEqual([]);
    expect((await own(historyBytes(writer.dir, writer.sessionId))).startsWith(prefix)).toBe(true);
    expect(bind).not.toHaveBeenCalled();
    expect(adapterFor).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(external.git).not.toHaveBeenCalled();
  });
});
