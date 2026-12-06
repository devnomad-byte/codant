import { createInterface } from "node:readline";
import { lstat, mkdir, mkdtemp, readFile, realpath, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isAbsolute, relative, resolve } from "node:path";
import type * as FileSystem from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type * as Net from "node:net";
import type * as nodeModule from "node:module";
import type * as sqliteModule from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";
import { runtimePaths } from "@codant/core/platform";
import { ModelClient, ModelFailure } from "@codant/core/model";
import type { NeutralStreamEvent, ToolCallBlock } from "@codant/core/model";

import { startDaemon as actualStartDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import { ScoutRuntime } from "../src/scout.js";
import { HookEngine } from "@codant/core/hooks";
import type { SessionManager } from "@codant/core/ant";
import { LogicalHistorySource } from "@codant/core/ant";
import { MemoryStore, projectScope } from "@codant/core/memory";
import { SessionEventRouter } from "../src/session-events.js";
import type { SessionEventWire } from "../src/protocol.js";
import { approvalNoticeLegacySchema } from "../src/approval-notice-protocol.js";
import type { Socket } from "node:net";
import { connect as socketConnect } from "node:net";

const io = vi.hoisted(() => ({
  check: (_path: unknown): string => {
    void _path;
    throw new Error("Fixture path not installed");
  },
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden");
  }),
  files: new Map<FileHandle, { close?: Promise<void> }>(),
  databases: new Set<DatabaseSync>(),
  endpoints: new Set<string>(),
  locks: new Set<string>(),
  sockets: new Map<Socket, { closed: Promise<void>; errors: unknown[] }>(),
  card: undefined as { path: string; dev: number; ino: number } | undefined,
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
vi.mock("../../core/dist/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("node:module", async (original) => {
  const module = await original<typeof nodeModule>();
  return {
    ...module,
    createRequire: (...args: Parameters<typeof module.createRequire>) => {
      const require = module.createRequire(...args);
      return Object.assign((name: string): unknown => {
        if (name !== "node:sqlite") return io.denied();
        const sqlite = require(name) as typeof sqliteModule;
        return {
          ...sqlite,
          DatabaseSync: new Proxy(sqlite.DatabaseSync, {
            construct(target, values) {
              io.check(values[0]);
              const db = Reflect.construct(target, values) as DatabaseSync;
              io.databases.add(db);
              return db;
            },
          }),
        };
      }, require);
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FileSystem>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      io.check(args[0]);
      const file = await fs.open(...args),
        receipt: { close?: Promise<void> } = {};
      io.files.set(file, receipt);
      const close = file.close.bind(file);
      vi.spyOn(file, "close").mockImplementation(() => {
        const pending = close();
        receipt.close ??= pending;
        void pending.catch(() => undefined);
        return pending;
      });
      return file;
    },
    unlink: (...args: Parameters<typeof fs.unlink>) => {
      if (!io.locks.has(io.check(args[0]))) return io.denied();
      return fs.unlink(...args);
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      const path = io.check(args[0]),
        card = io.card;
      if (args[1]?.recursive || card === undefined || card.path !== path) return io.denied();
      const facts = await fs.lstat(path);
      if (
        !facts.isFile() ||
        facts.isSymbolicLink() ||
        facts.dev !== card.dev ||
        facts.ino !== card.ino ||
        (await fs.realpath(path)) !== path
      )
        return io.denied();
      await fs.rm(...args);
    },
    rmdir: io.denied,
  };
});
vi.mock("node:net", async (original) => {
  const net = await original<typeof Net>();
  const own = (socket: Socket): Socket => {
    const errors: unknown[] = [];
    io.sockets.set(socket, {
      errors,
      closed: new Promise<void>((done) => socket.once("close", () => done())),
    });
    socket.on("error", (cause) => errors.push(cause));
    return socket;
  };
  const connect = (...args: Parameters<typeof net.createConnection>): Socket => {
    if (typeof args[0] !== "string" || !io.endpoints.has(args[0])) return io.denied();
    return own(net.createConnection(...args));
  };
  return {
    ...net,
    connect,
    createConnection: connect,
    createServer: (...args: Parameters<typeof net.createServer>) => {
      const server = net.createServer(...args),
        listen = server.listen.bind(server);
      server.prependListener("connection", own);
      vi.spyOn(server, "listen").mockImplementation((...values: Parameters<typeof listen>) => {
        if (typeof values[0] !== "string" || !io.endpoints.has(values[0])) return io.denied();
        return listen(...values);
      });
      return server;
    },
  };
});
const roots: string[] = [];
const models = new Set<ModelClient>(),
  responses = new Set<Response>();
const modelDrains = new Map<ModelClient, Promise<void>>();
const controls = new Set<ReturnType<typeof streamControl>>();
const slowControls = new WeakMap<ModelClient, ReturnType<typeof streamControl>>();
const runtimes = new Set<ScoutRuntime>(),
  hooks = new Set<HookEngine>(),
  memories = new Set<MemoryStore>();
const hostedRuntimes = new Set<ScoutRuntime>();
const memoryDrains = new Map<MemoryStore, Promise<void>>();
const daemons = new Map<
  Daemon,
  { closed: Promise<void>; close?: Promise<void>; terminal: boolean }
>();
const readers = new Map<
  ReturnType<typeof createInterface>,
  { closed: Promise<void>; started: boolean }
>();
const operations = new Set<Promise<unknown>>(),
  unconfirmed: unknown[] = [];
let retained: AggregateError | undefined;
let fixtureRoot: string;
beforeEach(async () => {
  if (retained !== undefined) throw retained;
  expect(
    models.size +
      responses.size +
      modelDrains.size +
      runtimes.size +
      hooks.size +
      memories.size +
      daemons.size +
      readers.size +
      operations.size +
      io.sockets.size +
      io.files.size +
      io.databases.size +
      unconfirmed.length,
  ).toBe(0);
  io.denied.mockClear();
  fixtureRoot = await mkdtemp(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-events-"),
  );
  io.check = (value) => {
    if (typeof value !== "string" || !isAbsolute(value)) return io.denied();
    const path = resolve(value),
      part = relative(fixtureRoot, path);
    if (part === ".." || part.startsWith("../") || part.startsWith("..\\") || isAbsolute(part))
      return io.denied();
    return path;
  };
  vi.stubGlobal("fetch", io.denied);
  const temp = join(fixtureRoot, "temp");
  await mkdir(temp);
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("CODANT_DATA_DIR", fixtureRoot);
  vi.stubEnv("CODANT_CONFIG_FILE", join(fixtureRoot, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(fixtureRoot, "auth-missing.toml"));
  vi.stubEnv("CODANT_MEMORY", "off");
  await writeFile(
    join(fixtureRoot, "config.toml"),
    [
      'default_model="fixture"',
      "[providers.fixture]",
      'type="openai-chat-completions"',
      'base_url="https://events.fixture.invalid/v1"',
      'auth="none"',
      "request_max_retries=0",
      "[models.fixture]",
      'provider="fixture"',
      'model="events-model"',
      "context_window=131072",
      'capabilities=["tool_use","streaming"]',
      "[scheduler]",
      "enabled=false",
    ].join("\n"),
    { flag: "wx" },
  );
});
afterEach(async () => {
  const failures: unknown[] = [];
  const attempt = async (operation: () => unknown) => {
    try {
      await operation();
    } catch (cause) {
      failures.push(cause);
    }
  };
  for (const control of controls) control.release();
  await closeConnections();
  for (const daemon of daemons.keys()) await retireDaemon(daemon);
  for (const result of await Promise.allSettled(operations))
    if (result.status === "rejected") failures.push(result.reason);
  failures.push(...unconfirmed);
  // The daemon already stopped/drained its injected Runtime. Only unhosted helpers need their first drain.
  for (const runtime of runtimes) {
    if (!hostedRuntimes.has(runtime)) {
      await attempt(() => runtime.stop());
      await attempt(() => runtime.drain());
    }
    await attempt(() => expect(runtime.hasActiveWork()).toBe(false));
  }
  for (const model of models)
    await attempt(async () => {
      const original = modelDrains.get(model) ?? model.drain();
      await original;
      expect(modelDrains.get(model)).toBe(original);
      expect(model.hasActiveWork).toBe(false);
      expect(model.capacitySnapshot().status).toBe("closed");
    });
  for (const hook of hooks) {
    await attempt(() => hook.close());
    await attempt(() => hook.drain());
    await attempt(() => expect(hook.hasActiveWork).toBe(false));
  }
  if (failures.length === 0)
    for (const memory of memories)
      await attempt(async () => {
        await (memoryDrains.get(memory) ?? memory.drain());
        memory.close();
      });
  for (const [file, receipt] of io.files)
    await attempt(async () => {
      if (receipt.close === undefined) throw new Error("Original fixture FD has no close receipt");
      await receipt.close;
      expect(file.fd).toBe(-1);
    });
  await attempt(() => {
    for (const db of io.databases) expect(db.isOpen).toBe(false);
    for (const response of responses) {
      expect(response.bodyUsed).toBe(true);
      expect(response.body?.locked).toBe(false);
    }
    expect(io.denied).not.toHaveBeenCalled();
  });
  if (failures.length) {
    retained = new AggregateError(failures, "Original event fixture owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  roots.length = 0;
  for (const collection of [
    models,
    responses,
    modelDrains,
    controls,
    runtimes,
    hooks,
    memories,
    memoryDrains,
    daemons,
    hostedRuntimes,
    readers,
    operations,
    io.sockets,
    io.files,
    io.databases,
    io.endpoints,
    io.locks,
  ])
    collection.clear();
  io.card = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function own<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.catch(() => undefined);
  return promise;
}
function ownedRuntime(options: ConstructorParameters<typeof ScoutRuntime>[0]): ScoutRuntime {
  const hook = new HookEngine(undefined);
  hooks.add(hook);
  if (options.memory !== undefined) {
    const memory = options.memory;
    memories.add(memory);
    const drain = memory.drain.bind(memory);
    vi.spyOn(memory, "drain").mockImplementation(() => {
      const original = drain();
      if (!memoryDrains.has(memory)) memoryDrains.set(memory, original);
      void original.catch(() => undefined);
      return original;
    });
  }
  const runtime = new ScoutRuntime({ ...options, hooks: hook });
  runtimes.add(runtime);
  return runtime;
}
async function startDaemon(options: Parameters<typeof actualStartDaemon>[0]): Promise<Daemon> {
  if (options === undefined || typeof options === "string" || options.swarm === undefined)
    return io.denied();
  const paths = runtimePaths(io.check(options.dataDirectory));
  io.endpoints.add(paths.endpoint);
  io.locks.add(paths.lock);
  if (options.swarm.scoutRuntime instanceof ScoutRuntime)
    hostedRuntimes.add(options.swarm.scoutRuntime);
  let daemon: Daemon;
  try {
    daemon = await actualStartDaemon(options);
  } catch (cause) {
    unconfirmed.push(cause);
    throw cause;
  }
  const receipt = { closed: daemon.closed, terminal: false } as {
    closed: Promise<void>;
    close?: Promise<void>;
    terminal: boolean;
  };
  daemons.set(daemon, receipt);
  void daemon.closed.then(
    () => {
      receipt.terminal = true;
    },
    (cause: unknown) => {
      receipt.terminal = true;
      unconfirmed.push(cause);
    },
  );
  const close = daemon.close.bind(daemon);
  vi.spyOn(daemon, "close").mockImplementation(() => {
    const original = close();
    receipt.close ??= original;
    void original.catch(() => undefined);
    return original;
  });
  return daemon;
}
async function retireDaemon(daemon: Daemon): Promise<void> {
  const receipt = daemons.get(daemon);
  if (receipt === undefined) throw new Error("Unregistered original daemon");
  await closeConnections();
  try {
    if (!receipt.terminal) await (receipt.close ?? daemon.close());
    await receipt.closed;
  } catch (cause) {
    if (!unconfirmed.includes(cause)) unconfirmed.push(cause);
    // Preserve this first failure for afterEach; never retry close/confirmClose.
  }
}
async function closeConnections(): Promise<void> {
  for (const [reader, receipt] of readers)
    try {
      if (!receipt.started) {
        receipt.started = true;
        reader.close();
      }
      await receipt.closed;
    } catch (cause) {
      if (!unconfirmed.includes(cause)) unconfirmed.push(cause);
    }
  for (const [socket, receipt] of io.sockets)
    try {
      if (!socket.destroyed) socket.destroy();
      await receipt.closed;
    } catch (cause) {
      if (!unconfirmed.includes(cause)) unconfirmed.push(cause);
    }
}
function readLines(socket: Socket): AsyncIterator<string> {
  const reader = createInterface({ input: socket });
  readers.set(reader, {
    started: false,
    closed: new Promise<void>((done) => reader.once("close", () => done())),
  });
  const failed = new Promise<never>((_resolve, reject) => {
    socket.once("error", reject);
    reader.once("error", reject);
  });
  void failed.catch(() => undefined);
  const original = reader[Symbol.asyncIterator]();
  return { next: () => own(Promise.race([own(original.next()), failed])) };
}

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-events-"));
  roots.push(root);
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "Only handle the current owned fixture request.\n", {
    flag: "wx",
  });
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

function streamControl() {
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reading, ready, entered, release };
}
/** Only HTTP bytes are scripted; binding, capacity, SSE parsing and Worker stay real. */
function fakeModelClient(
  script: NeutralStreamEvent[][],
  control?: ReturnType<typeof streamControl>,
): ModelClient {
  let call = 0;
  const model = new ModelClient({
    configFile: join(fixtureRoot, "config.toml"),
    authFile: join(fixtureRoot, "auth-missing.toml"),
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe("https://events.fixture.invalid/v1/chat/completions");
      expect(init?.method).toBe("POST");
      if (typeof init?.body !== "string") throw new Error("Missing fixed RAM request");
      expect((JSON.parse(init.body) as { stream?: boolean }).stream).toBe(true);
      const events = script[call++] ?? [{ kind: "finish" as const, reason: "stop" as const }];
      const frames = events.map((event): object => {
        switch (event.kind) {
          case "text-delta":
            return { choices: [{ delta: { content: event.text } }] };
          case "reasoning-delta":
            return { choices: [{ delta: { reasoning_content: event.text } }] };
          case "tool-call":
            return {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: event.call.callId,
                        type: "function",
                        function: { name: event.call.name, arguments: event.call.arguments },
                      },
                    ],
                  },
                },
              ],
            };
          case "usage":
            return {
              choices: [],
              usage: {
                prompt_tokens: event.usage.inputTokens,
                completion_tokens: event.usage.outputTokens,
              },
            };
          case "finish":
            return event.reason === "error"
              ? { error: { type: "invalid_request_error", message: event.failure?.message } }
              : {
                  choices: [
                    {
                      delta: {},
                      finish_reason: event.reason === "tool_use" ? "tool_calls" : event.reason,
                    },
                  ],
                };
          default:
            throw new Error("Unsupported fixture SSE instruction");
        }
      });
      const bytes = new TextEncoder().encode(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      );
      let cancelled = false;
      const body =
        control === undefined
          ? bytes
          : new ReadableStream<Uint8Array>(
              {
                async pull(controller) {
                  control.entered();
                  await control.ready;
                  if (!cancelled) {
                    controller.enqueue(bytes);
                    controller.close();
                  }
                },
                cancel() {
                  cancelled = true;
                  control.release();
                },
              },
              { highWaterMark: 0 },
            );
      const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
      responses.add(response);
      return response;
    },
  });
  models.add(model);
  const drain = model.drain.bind(model);
  vi.spyOn(model, "drain").mockImplementation(() => {
    const original = drain();
    if (!modelDrains.has(model)) modelDrains.set(model, original);
    void original.catch(() => undefined);
    return original;
  });
  return model;
}

interface Collected {
  events: SessionEventWire[];
  reply: string | undefined;
  error: string | undefined;
  errorCode: number | undefined;
}

async function driveSession(
  script: NeutralStreamEvent[][],
  cwd: string,
  text: string,
): Promise<Collected> {
  const router = new SessionEventRouter();
  const clock = systemClock();
  const bus = new PheromoneBus(clock);
  const modelClient = fakeModelClient(script);
  const scoutRuntime = ownedRuntime({
    bus,
    modelClient,
    createSink: (sessionId) => router.sinkFor(sessionId),
  });
  const daemon = await startDaemon({
    swarm: { bus, modelClient, scoutRuntime, sessionEvents: router },
    dataDirectory: join(await mkdtemp(join(tmpdir(), "codant-events-run-")), "run"),
  });
  try {
    const socket = await connect(daemon.endpoint);
    const lines = readLines(socket);
    const events: SessionEventWire[] = [];
    await write(socket, {
      jsonrpc: "2.0",
      id: "1",
      method: "daemon/initialize",
      params: { protocolVersion: "0.1" },
    });
    await nextResponse(lines, "1");
    await write(socket, { jsonrpc: "2.0", id: "2", method: "session/start", params: { cwd } });
    const started = await nextResponse(lines, "2");
    const sessionId = (started.result as { sessionId: string }).sessionId;
    await write(socket, {
      jsonrpc: "2.0",
      id: "3",
      method: "session/send",
      params: { sessionId, text },
    });
    let reply: string | undefined;
    let error: string | undefined;
    let errorCode: number | undefined;
    for (;;) {
      const value = (await lines.next()).value;
      if (value === undefined) break;
      const frame = JSON.parse(value) as Record<string, unknown>;
      if (frame.method === "session/event") {
        events.push(frame.params as SessionEventWire);
        continue;
      }
      if (frame.id === "3") {
        if ("error" in frame) {
          const failure = frame.error as { message: string; code: number };
          error = failure.message;
          errorCode = failure.code;
        } else reply = (frame.result as { reply: string }).reply;
        break;
      }
    }
    socket.destroy();
    return { events, reply, error, errorCode };
  } finally {
    await retireDaemon(daemon);
  }
}

function connect(endpoint: string): Promise<Socket> {
  return own(
    new Promise((resolve, reject) => {
      const socket = socketConnect(endpoint);
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    }),
  );
}

function write(socket: Socket, value: unknown): Promise<void> {
  return own(
    new Promise((resolve, reject) =>
      socket.write(JSON.stringify(value) + "\n", (cause) => (cause ? reject(cause) : resolve())),
    ),
  );
}

async function nextResponse(
  lines: AsyncIterator<string>,
  id: string,
): Promise<Record<string, unknown>> {
  for (;;) {
    const value = (await lines.next()).value;
    if (value === undefined) throw new Error(`connection ended before response ${id}`);
    const frame = JSON.parse(value) as Record<string, unknown>;
    if (frame.id === id) return frame;
  }
}

describe("DDD09 session/event notifications", () => {
  it("emits ordered turn/model/delta events with monotonic seq (U02)", async () => {
    const collected = await driveSession(
      [
        [
          { kind: "reasoning-delta", text: "想一下" },
          { kind: "text-delta", text: "你" },
          { kind: "text-delta", text: "好" },
          { kind: "usage", usage: { inputTokens: 10, outputTokens: 2 } },
          { kind: "finish", reason: "stop" },
        ],
      ],
      await workspace({}),
      "你好",
    );
    expect(collected.error).toBeUndefined();
    expect(collected.reply).toBe("你好");
    const types = collected.events.map((event) => event.type);
    expect(types).toEqual([
      "turn/started",
      "model/started",
      "model/reasoning-delta",
      "model/text-delta",
      "model/text-delta",
      "model/completed",
      "turn/completed",
    ]);
    const seqs = collected.events.map((event) => event.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    const completed = collected.events.at(-1);
    expect(completed?.reply).toBe("你好");
    expect(completed?.durationMs).toBeGreaterThanOrEqual(0);
    const modelCompleted = collected.events.find((event) => event.type === "model/completed");
    expect(modelCompleted?.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
  });

  it("emits tool events with sanitized summary and bounded preview (U10/U03)", async () => {
    const root = await workspace({ "src/app.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
    const toolCall: ToolCallBlock = {
      callId: "call-1",
      name: "read_file",
      arguments: JSON.stringify({ path: "src/app.ts" }),
    };
    const collected = await driveSession(
      [
        [
          { kind: "tool-call", call: toolCall },
          { kind: "finish", reason: "tool_use" },
        ],
        [
          { kind: "text-delta", text: "读完了" },
          { kind: "finish", reason: "stop" },
        ],
      ],
      root,
      "读一下",
    );
    const toolStarted = collected.events.find((event) => event.type === "tool/started");
    expect(toolStarted?.tool).toBe("read_file");
    expect(toolStarted?.summary).toBe("src/app.ts");
    expect(JSON.stringify(toolStarted)).not.toContain('"args"');
    const toolCompleted = collected.events.find((event) => event.type === "tool/completed");
    expect(toolCompleted?.preview).toBeDefined();
    expect((toolCompleted?.preview ?? "").split("\n").length).toBeLessThanOrEqual(4);
    expect(JSON.stringify(toolCompleted)).not.toContain('"result"');
    expect(collected.reply).toBe("读完了");
  });

  it("emits turn/failed on model failure and resets (U06)", async () => {
    const collected = await driveSession(
      [
        [
          { kind: "text-delta", text: "半句" },
          {
            kind: "finish",
            reason: "error",
            failure: new ModelFailure("TRANSPORT", "mock stream broke"),
          },
        ],
      ],
      await workspace({}),
      "触发失败",
    );
    expect(collected.errorCode).toBe(-32020);
    expect(collected.error).toContain("模型请求或响应无效");
    expect(collected.error).not.toContain("mock stream broke");
    const failed = collected.events.find((event) => event.type === "turn/failed");
    expect(failed?.error).toContain("模型请求或响应无效");
    expect(failed?.error).not.toContain("mock stream broke");
    expect(
      collected.events.some((event) => event.type === "model/text-delta" && event.delta === "半句"),
    ).toBe(true);
    expect(collected.events.map((event) => event.seq)).toEqual(
      collected.events.map((_, index) => index + 1),
    );
    const last = collected.events.at(-1);
    expect(last?.type).toBe("turn/failed");
  });
});

// —— 真端点烟测（DDD09 阶段 C）：env 门控，CODANT_SMOKE_REAL=1 时跑真模型流式全链。 ——
describe.skipIf(process.env.CODANT_SMOKE_REAL !== "1")("DDD09 real-model streaming smoke", () => {
  it("emits streaming events with a real DeepSeek endpoint", async () => {
    const runRoot = await mkdtemp(join(tmpdir(), "codant-events-real-"));
    const daemon = await startDaemon(runRoot);
    try {
      const socket = await connect(daemon.endpoint);
      const lines = readLines(socket);
      await write(socket, {
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      });
      await nextResponse(lines, "1");
      await write(socket, {
        jsonrpc: "2.0",
        id: "2",
        method: "session/start",
        params: { cwd: process.cwd() },
      });
      const started = await nextResponse(lines, "2");
      const sessionId = (started.result as { sessionId: string }).sessionId;
      await write(socket, {
        jsonrpc: "2.0",
        id: "3",
        method: "session/send",
        params: { sessionId, text: "请只回复两个字：收到" },
      });
      const events: SessionEventWire[] = [];
      let reply: string | undefined;
      for (;;) {
        const value = (await lines.next()).value;
        if (value === undefined) break;
        const frame = JSON.parse(value) as Record<string, unknown>;
        if (frame.method === "session/event") {
          events.push(frame.params as SessionEventWire);
          continue;
        }
        if (frame.id === "3") {
          reply = (frame.result as { reply: string }).reply;
          break;
        }
      }
      socket.destroy();
      const types = events.map((event) => event.type);
      expect(types[0]).toBe("turn/started");
      expect(types).toContain("model/started");
      expect(types).toContain("model/text-delta");
      expect(types.at(-1)).toBe("turn/completed");
      const final = events.at(-1);
      expect(final?.reply).toBe(reply);
      expect(reply).toContain("收到");
      // 事件形状断言即烟测结论：types 序列+delta 计数+耗时不在断言内（观察值人工核对）。
    } finally {
      await retireDaemon(daemon);
    }
  });
});

describe("DDD08 U10 approval settlement on session exit", () => {
  it("session/exit settles pending approvals as abort", async () => {
    const router = new SessionEventRouter();
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const cwd = await workspace({});
    const target = join(cwd, "pending.txt");
    const modelClient = fakeModelClient([
      [
        {
          kind: "tool-call",
          call: {
            callId: "pending-write",
            name: "write_file",
            arguments: JSON.stringify({ path: "pending.txt", content: "must not be written" }),
          },
        },
        { kind: "finish", reason: "tool_use" },
      ],
    ]);
    const scoutRuntime = ownedRuntime({
      bus,
      modelClient,
      createSink: (sessionId) => router.sinkFor(sessionId),
    });
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime, sessionEvents: router },
      dataDirectory: join(await mkdtemp(join(tmpdir(), "codant-exit-")), "run"),
    });
    try {
      const socket = await connect(daemon.endpoint);
      const lines = readLines(socket);
      await write(socket, {
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      });
      await nextResponse(lines, "1");
      await write(socket, {
        jsonrpc: "2.0",
        id: "2",
        method: "session/start",
        params: { cwd },
      });
      const started = await nextResponse(lines, "2");
      const sessionId = (started.result as { sessionId: string }).sessionId;

      const request = scoutRuntime.requestApproval;
      const approval = vi
        .spyOn(scoutRuntime, "requestApproval")
        .mockImplementation((value) => own(request(value)));
      await write(socket, {
        jsonrpc: "2.0",
        id: "3",
        method: "session/send",
        params: { sessionId, text: "Create pending.txt only after approval." },
      });
      let notice: ReturnType<typeof approvalNoticeLegacySchema.parse> | undefined;
      while (notice === undefined) {
        const line = (await lines.next()).value;
        if (line === undefined) throw new Error("Connection ended before original approval");
        const frame = JSON.parse(line) as { method?: string; id?: string; params?: unknown };
        if (frame.id === "3") throw new Error("Original turn settled before approval");
        if (frame.method === "approval/request")
          notice = approvalNoticeLegacySchema.parse(frame.params);
      }
      expect(notice.tool).toBe("write_file");
      expect(resolve(cwd, notice.path)).toBe(target);
      expect(approval).toHaveBeenCalledTimes(1);
      const pending = approval.mock.results[0];
      if (pending?.type !== "return") throw new Error("Missing original approval promise");
      let settled = false;
      void pending.value.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(settled).toBe(false);

      // 会话退出：未决审批应立即结算为 abort，不留 120s 悬挂
      await write(socket, {
        jsonrpc: "2.0",
        id: "4",
        method: "session/exit",
        params: { sessionId },
      });
      const replies = new Map<string, Record<string, unknown>>();
      while (!replies.has("3") || !replies.has("4")) {
        const line = (await lines.next()).value;
        if (line === undefined)
          throw new Error("Connection ended before original exit/turn settled");
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (frame.id === "3" || frame.id === "4") replies.set(frame.id, frame);
      }
      expect(replies.get("4")?.result).toEqual({ ok: true });
      expect(await pending.value).toBe("abort");
      expect(replies.get("3")?.result).toBeUndefined();
      expect(replies.get("3")?.error).toBeDefined();
      await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });

      // 结算后再 respond 应找不到
      await write(socket, {
        jsonrpc: "2.0",
        id: "5",
        method: "approval/respond",
        params: { approvalId: notice.approvalId, decision: "approved" },
      });
      const responded = await nextResponse(lines, "5");
      expect(responded.result).toBeUndefined();
      expect(responded.error).toEqual({
        code: -32012,
        message: "Approval is unavailable, expired or belongs to another connection",
      });
      socket.destroy();
    } finally {
      await retireDaemon(daemon);
    }
  });
});

// —— DDD10 空闲自退：关窗=停止；进行中轮次跑完再退。 ——
function alive(endpoint: string): Promise<boolean> {
  return own(
    new Promise((resolve, reject) => {
      const probe = socketConnect(endpoint);
      const closed = io.sockets.get(probe)?.closed;
      if (closed === undefined) throw new Error("Probe lacks original close receipt");
      probe.once("error", (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT" && cause.code !== "ECONNREFUSED") {
          reject(cause);
          return;
        }
        void closed.then(() => resolve(false));
      });
      probe.once("connect", () => {
        probe.destroy();
        void closed.then(() => resolve(true));
      });
    }),
  );
}

/** Hold the actual body read; the consuming idle case releases this original gate. */
function slowModelClient(_delayMs: number): ModelClient {
  void _delayMs;
  const control = streamControl();
  controls.add(control);
  const model = fakeModelClient(
    [
      [
        { kind: "text-delta", text: "慢" },
        { kind: "finish", reason: "stop" },
      ],
    ],
    control,
  );
  slowControls.set(model, control);
  return model;
}

describe("DDD10 daemon idle exit", () => {
  it("exits after grace when last client disconnects and no work is active", async () => {
    const runRoot = await mkdtemp(join(tmpdir(), "codant-idle-"));
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const modelClient = fakeModelClient([]);
    const scoutRuntime = ownedRuntime({ bus, modelClient });
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime },
      dataDirectory: join(runRoot, "run"),
      idleExitMs: 300,
    });
    const socket = await connect(daemon.endpoint);
    await write(socket, {
      jsonrpc: "2.0",
      id: "1",
      method: "daemon/initialize",
      params: { protocolVersion: "0.1" },
    });
    socket.destroy();
    await new Promise((r) => setTimeout(r, 900));
    expect(await alive(daemon.endpoint)).toBe(false);
    await retireDaemon(daemon);
  });

  it("stays alive while a turn is in flight and exits after completion", async () => {
    const runRoot = await mkdtemp(join(tmpdir(), "codant-idle2-"));
    const router = new SessionEventRouter();
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const modelClient = slowModelClient(900);
    const scoutRuntime = ownedRuntime({
      bus,
      modelClient,
      createSink: (sessionId) => router.sinkFor(sessionId),
    });
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime, sessionEvents: router },
      dataDirectory: join(runRoot, "run"),
      idleExitMs: 300,
    });
    const control = slowControls.get(modelClient);
    if (control === undefined) throw new Error("Missing original stream control");
    let entered!: () => void, sending: ReturnType<SessionManager["send"]> | undefined;
    const dispatched = new Promise<void>((done) => {
      entered = done;
    });
    const send = scoutRuntime.sessions.send.bind(scoutRuntime.sessions);
    vi.spyOn(scoutRuntime.sessions, "send").mockImplementation((...args) => {
      sending = own(send(...args));
      entered();
      return sending;
    });
    try {
      const socket = await connect(daemon.endpoint);
      const lines = readLines(socket);
      await write(socket, {
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      });
      await nextResponse(lines, "1");
      await write(socket, {
        jsonrpc: "2.0",
        id: "2",
        method: "session/start",
        params: { cwd: await workspace({}) },
      });
      const started = await nextResponse(lines, "2");
      const sessionId = (started.result as { sessionId: string }).sessionId;
      // 发起慢轮次后立即断开：宽限期 300ms 会到期，但轮次在跑 → daemon 必须仍活
      await write(socket, {
        jsonrpc: "2.0",
        id: "3",
        method: "session/send",
        params: { sessionId, text: "hi" },
      });
      await Promise.race([
        control.reading,
        dispatched
          .then(() => sending)
          .then(() => {
            throw new Error("Original turn settled before its held body read");
          }),
      ]);
      socket.destroy();
      await new Promise((r) => setTimeout(r, 500)); // 宽限期已过，轮次仍在跑
      expect(await alive(daemon.endpoint)).toBe(true);
      control.release();
      if (sending === undefined) throw new Error("Original send was not observed");
      await sending;
      await daemon.closed;
      expect(await alive(daemon.endpoint)).toBe(false);
    } finally {
      control.release();
      await retireDaemon(daemon);
    }
  }, 15_000);

  it("does not idle-exit when disabled (idleExitMs: 0)", async () => {
    const runRoot = await mkdtemp(join(tmpdir(), "codant-idle3-"));
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const modelClient = fakeModelClient([]);
    const scoutRuntime = ownedRuntime({ bus, modelClient });
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime },
      dataDirectory: join(runRoot, "run"),
      idleExitMs: 0,
    });
    const socket = await connect(daemon.endpoint);
    socket.destroy();
    await new Promise((r) => setTimeout(r, 600));
    expect(await alive(daemon.endpoint)).toBe(true);
    await retireDaemon(daemon);
  });
});

// —— DDD11 会话持久化：按 id 恢复+列表+清理（CODANT_DATA_DIR 隔离，不碰真实会话）。 ——
async function withIsolatedSessions<T>(fn: (sessions: SessionManager) => Promise<T>): Promise<T> {
  const runRoot = await mkdtemp(join(tmpdir(), "codant-ddd11-"));
  vi.stubEnv("CODANT_DATA_DIR", runRoot);
  const clock = systemClock();
  const bus = new PheromoneBus(clock);
  const modelClient = fakeModelClient([]);
  const scoutRuntime = ownedRuntime({ bus, modelClient });
  return fn(scoutRuntime.sessions);
}
async function historySnapshot(directory: string, id: string) {
  const source = await LogicalHistorySource.open(
    join(directory, `${id}.jsonl`),
    undefined,
    undefined,
    (close, cause) => {
      unconfirmed.push({ close, cause });
    },
  );
  let primary: unknown;
  try {
    const bytes = (await source.stat({ bigint: true })).size;
    expect(bytes).toBeGreaterThan(0n);
    expect(bytes).toBeLessThan(64n * 1024n);
    let raw = "";
    for await (const line of source.lines()) raw += line.raw;
    expect(BigInt(Buffer.byteLength(raw))).toBe(bytes);
    return { raw, bytes, hash: await source.hash() };
  } catch (cause) {
    primary = cause;
    throw cause;
  } finally {
    const closing = own(source.close());
    try {
      await closing;
    } catch (cause) {
      unconfirmed.push({ source, closing, cause });
      throw new AggregateError(
        primary === undefined ? [cause] : [primary, cause],
        "Original IPC history source retained",
        { cause: primary ?? cause },
      );
    }
  }
}

describe("DDD11 session persistence", () => {
  it("lists saved sessions with firstUserMessage and updatedAt, newest first (U04)", async () => {
    await withIsolatedSessions(async (sessions) => {
      const dir = join(process.env.CODANT_DATA_DIR ?? "", "sessions");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "chat-old.jsonl"),
        JSON.stringify({ ts: 1, role: "user", content: "老会话的问题" }) +
          "\n" +
          JSON.stringify({ ts: 1, role: "assistant", content: "老回答" }) +
          "\n",
      );
      await writeFile(
        join(dir, "chat-new.jsonl"),
        JSON.stringify({ ts: 2, role: "user", content: "新会话的问题" }) + "\n",
      );
      const old = new Date(Date.now() - 7200 * 1000);
      const recent = new Date();
      await utimes(join(dir, "chat-old.jsonl"), old, old);
      await utimes(join(dir, "chat-new.jsonl"), recent, recent);
      const listed = await sessions.listSaved();
      expect(listed).toHaveLength(2);
      expect(listed[0]?.id).toBe("chat-new");
      expect(listed[0]?.firstUserMessage).toBe("新会话的问题");
      expect(listed[1]?.firstUserMessage).toBe("老会话的问题");
      expect(listed[1]?.messages).toBe(2);
      expect(listed[0]?.updatedAt).toBeGreaterThan(listed[1]?.updatedAt ?? 0);
    });
  }, 20_000);

  it("resume of unknown id rejects (U09)", async () => {
    await withIsolatedSessions(async (sessions) => {
      const dir = join(process.env.CODANT_DATA_DIR ?? "", "sessions");
      await mkdir(dir, { recursive: true });
      // 目录里有会话但 id 不匹配——命中"会话不存在"分支（空目录是另一条提示）
      await writeFile(join(dir, "chat-anchor.jsonl"), "{}\n");
      await expect(
        sessions.resume("chat-nonexistent-xyz", process.env.CODANT_DATA_DIR ?? ""),
      ).rejects.toThrow("会话不存在");
    });
  });

  it("sweepExpired rejects and preserves old and new files (U08)", async () => {
    await withIsolatedSessions(async (sessions) => {
      const dir = join(process.env.CODANT_DATA_DIR ?? "", "sessions");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "chat-sweepold.jsonl"), "{}\n");
      await writeFile(join(dir, "chat-sweepnew.jsonl"), "{}\n");
      const ancient = new Date(Date.now() - 40 * 86400 * 1000);
      const fresh = new Date();
      await utimes(join(dir, "chat-sweepold.jsonl"), ancient, ancient);
      await utimes(join(dir, "chat-sweepnew.jsonl"), fresh, fresh);
      await expect(sessions.sweepExpired()).rejects.toThrow("按期限自动删除已停用");
      await expect(readFile(join(dir, "chat-sweepold.jsonl"), "utf8")).resolves.toBe("{}\n");
      await expect(readFile(join(dir, "chat-sweepnew.jsonl"), "utf8")).resolves.toBe("{}\n");
    });
  }, 20_000);

  it("session/list and resume-by-id over real IPC (U04/U02 协议面)", async () => {
    const runRoot = await workspace({});
    vi.stubEnv("CODANT_DATA_DIR", runRoot);
    const router = new SessionEventRouter();
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const modelClient = fakeModelClient([]);
    const scoutRuntime = ownedRuntime({
      bus,
      modelClient,
      createSink: (id) => router.sinkFor(id),
    });
    const sessionsDir = join(runRoot, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, "chat-ipc.jsonl"),
      JSON.stringify({ ts: 1, role: "user", content: "ipc 恢复测试" }) + "\n",
    );
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime, sessionEvents: router },
      dataDirectory: join(runRoot, "run"),
    });
    try {
      const socket = await connect(daemon.endpoint);
      const lines = readLines(socket);
      await write(socket, {
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.4" },
      });
      await nextResponse(lines, "1");
      await write(socket, { jsonrpc: "2.0", id: "2", method: "session/list", params: {} });
      const listed = await nextResponse(lines, "2");
      const sessions = (listed.result as { sessions: { id: string; firstUserMessage?: string }[] })
        .sessions;
      expect(
        sessions.some((x) => x.id === "chat-ipc" && x.firstUserMessage === "ipc 恢复测试"),
      ).toBe(true);
      await write(socket, {
        jsonrpc: "2.0",
        id: "3",
        method: "session/resume",
        params: { sessionId: "chat-ipc", cwd: runRoot },
      });
      const resumed = await nextResponse(lines, "3");
      const result = resumed.result as {
        sessionId: string;
        restored: number;
        preview: { role: string; text: string }[];
      };
      expect(result.restored).toBe(1);
      expect(result.sessionId).toBe("chat-ipc");
      expect(result.preview).toEqual([{ role: "user", text: "ipc 恢复测试" }]);
      const entry = scoutRuntime.sessions.get("chat-ipc");
      if (entry === undefined) throw new Error("Missing original restored Session entry");
      expect(scoutRuntime.sessions.getPermissionMode("chat-ipc")).toBe("confirm");
      scoutRuntime.sessions.setPermissionMode("chat-ipc", "plan");
      const history = entry.session.history;
      const original = await historySnapshot(sessionsDir, "chat-ipc");
      // Active selection may recover/append the same writer, but cannot rebuild or replace this Entry.
      await write(socket, {
        jsonrpc: "2.0",
        id: "4",
        method: "session/resume",
        params: { cwd: runRoot },
      });
      const latest = await nextResponse(lines, "4");
      expect(latest.error).toBeUndefined();
      expect(latest.result).toEqual(result);
      expect(scoutRuntime.sessions.get("chat-ipc")).toBe(entry);
      expect(entry.session.history).toBe(history);
      expect(scoutRuntime.sessions.getPermissionMode("chat-ipc")).toBe("plan");
      expect(await historySnapshot(sessionsDir, "chat-ipc")).toEqual(original);
      socket.destroy();
    } finally {
      await retireDaemon(daemon);
    }
  }, 20_000);
});

// —— DDD12 记忆命令族（真实 IPC）。 ——
describe("DDD12 memory RPC", () => {
  it("save → list → show → forget roundtrip with toggles (U10/U11 RPC 面)", async () => {
    const runRoot = await mkdtemp(join(tmpdir(), "codant-memrpc-"));
    vi.stubEnv("CODANT_DATA_DIR", runRoot);
    vi.stubEnv("CODANT_MEMORY", "on");
    const cwd = await workspace({});
    const router = new SessionEventRouter();
    const clock = systemClock();
    const bus = new PheromoneBus(clock);
    const modelClient = fakeModelClient([]);
    const memory = new MemoryStore(runRoot);
    const scoutRuntime = ownedRuntime({
      bus,
      modelClient,
      createSink: (id) => router.sinkFor(id),
      memory,
    });
    const daemon = await startDaemon({
      swarm: { bus, modelClient, scoutRuntime, sessionEvents: router },
      dataDirectory: join(runRoot, "run"),
    });
    try {
      const socket = await connect(daemon.endpoint);
      const lines = readLines(socket);
      await write(socket, {
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      });
      await nextResponse(lines, "1");
      const call = async (
        id: string,
        method: string,
        params: unknown,
      ): Promise<Record<string, unknown>> => {
        await write(socket, { jsonrpc: "2.0", id, method, params });
        return (await nextResponse(lines, id)) as Record<string, unknown>;
      };
      const saved = await call("2", "memory/save", { text: "偏好：回答用中文", cwd });
      const cardId = (saved.result as { id: string }).id;
      expect(cardId).toMatch(/^mem-/);
      const listed = await call("3", "memory/list", { cwd });
      const cards = (listed.result as { cards: { id: string; title: string }[] }).cards;
      expect(cards.some((c) => c.id === cardId)).toBe(true);
      const shown = await call("4", "memory/show", { id: cardId });
      expect((shown.result as { content: string }).content).toContain("回答用中文");
      const toggled = await call("5", "memory/set", { write: false });
      expect(toggled.result).toEqual({ write: false, read: true });
      const restored = await call("6", "memory/set", { write: true, read: true });
      expect(restored.result).toEqual({ write: true, read: true });
      // Authorize only the exact newly saved card from this original SQLite row.
      expect(io.databases.size).toBe(1);
      const database = [...io.databases][0];
      if (database === undefined) throw new Error("Missing original Memory SQLite");
      const main = database
        .prepare("PRAGMA database_list")
        .all()
        .find((row) => row.name === "main");
      expect(resolve(String(main?.file))).toBe(join(runRoot, "memory.db"));
      const row = database.prepare("SELECT id, path FROM cards WHERE id = ?").get(cardId);
      if (row === undefined || row.id !== cardId || typeof row.path !== "string")
        throw new Error("Original Memory row not found");
      const path = io.check(row.path),
        facts = await lstat(path);
      expect(dirname(path)).toBe(join(memory.root, "projects", projectScope(cwd), "topics"));
      expect(await realpath(path)).toBe(path);
      expect(facts.isFile() && !facts.isSymbolicLink() && facts.nlink === 1).toBe(true);
      io.card = { path, dev: facts.dev, ino: facts.ino };
      const disabledBeforeDelete = await call("6-off", "memory/set", { write: false });
      expect(disabledBeforeDelete.result).toEqual({ write: false, read: true });
      const forgot = await call("7", "memory/forget", { id: cardId });
      expect((forgot.result as { ok: boolean }).ok).toBe(true);
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      socket.destroy();
    } finally {
      await retireDaemon(daemon);
    }
  }, 20_000);
});
