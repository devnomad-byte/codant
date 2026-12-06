import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import type * as nodeModule from "node:module";
import type * as sqliteModule from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import { HookEngine } from "@codant/core/hooks";
import { ModelClient } from "@codant/core/model";
import { LogicalHistorySource } from "@codant/core/ant";
import type { ScoutSession } from "@codant/core/ant";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { daemonPaths } from "../src/client.js";
import { acceptConnection } from "../src/connection.js";
import { JsonLineDecoder } from "../src/framing.js";
import { ScoutRuntime } from "../src/scout.js";
import { SessionEventRouter } from "../src/session-events.js";
import { ConnectionProtocol } from "../src/protocol-initialization.js";
import {
  CAPABILITIES,
  initializeResponseSchema,
  initializeV2ResponseSchema,
  sessionAttachResponseSchema,
  sessionStateNotificationSchema,
  sessionResumeResponseSchema,
  sessionStartResponseSchema,
} from "../src/protocol.js";
import type { SessionEventWire } from "../src/protocol.js";

// No Git process, hooks, execution tools or live model endpoint is used.
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External execution forbidden");
  }),
  databases: new Set<DatabaseSync>(),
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
              const database = Reflect.construct(target, values) as DatabaseSync;
              io.databases.add(database);
              return database;
            },
          }),
        };
      }, require);
    },
  };
});
vi.mock("../../core/dist/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
const sockets: Socket[] = [],
  servers: Server[] = [];
const runtimes: ScoutRuntime[] = [],
  stores: TaskStore[] = [];
const models: ModelClient[] = [],
  hooks: HookEngine[] = [];
const operations = new Set<Promise<unknown>>(),
  responses = new Set<Response>();
const socketCloses = new Map<Socket, Promise<void>>();
const historySources = new Set<LogicalHistorySource>();
const historyCloses = new Map<LogicalHistorySource, Promise<void>>();
const historyFailures: { close: () => Promise<void>; cause: unknown }[] = [];
let retained: AggregateError | undefined;
const modelControls: {
  hold: boolean;
  requests: number;
  gates: ReturnType<typeof deferred<undefined>>[];
}[] = [];
function own<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.catch(() => undefined);
  return promise;
}
function ownSocket(socket: Socket): void {
  sockets.push(socket);
  socketCloses.set(
    socket,
    new Promise<void>((resolve, reject) => {
      socket.once("close", () => resolve());
      socket.on("error", reject);
    }),
  );
  void socketCloses.get(socket)?.catch(() => undefined);
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(
    sockets.length +
      servers.length +
      runtimes.length +
      stores.length +
      models.length +
      hooks.length +
      operations.size +
      responses.size +
      io.databases.size +
      historySources.size +
      historyCloses.size +
      historyFailures.length,
  ).toBe(0);
  io.denied.mockClear();
  vi.stubGlobal("fetch", io.denied);
});
afterEach(async () => {
  const failures: unknown[] = [];
  const attempt = async (run: () => unknown) => {
    try {
      await run();
    } catch (cause) {
      failures.push(cause);
    }
  };
  for (const control of modelControls) {
    control.hold = false;
    for (const gate of control.gates) gate.resolve(undefined);
  }
  for (const runtime of runtimes) await attempt(() => runtime.stop());
  for (const socket of sockets) socket.destroy();
  for (const closing of socketCloses.values()) await attempt(() => closing);
  for (const server of servers) {
    await attempt(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((cause) => (cause ? reject(cause) : resolve()));
        }),
    );
    await attempt(() => expect(server.listening).toBe(false));
  }
  for (const result of await Promise.allSettled(operations))
    if (result.status === "rejected") failures.push(result.reason);
  for (const runtime of runtimes) {
    await attempt(() => runtime.drain());
    await attempt(() => expect(runtime.hasActiveWork()).toBe(false));
  }
  for (const model of models) {
    await attempt(() => model.close());
    await attempt(() => model.drain());
    await attempt(() => expect(model.hasActiveWork).toBe(false));
  }
  for (const hook of hooks) {
    await attempt(() => hook.close());
    await attempt(() => hook.drain());
    await attempt(() => expect(hook.hasActiveWork).toBe(false));
  }
  failures.push(...historyFailures.map((failure) => failure.cause));
  for (const closing of historyCloses.values()) await attempt(() => closing);
  await attempt(() => {
    for (const response of responses) {
      expect(response.bodyUsed).toBe(true);
      expect(response.body?.locked).toBe(false);
    }
    expect(io.denied).not.toHaveBeenCalled();
    expect(historySources.size).toBe(0);
  });
  if (failures.length === 0) for (const store of stores) await attempt(() => store.close());
  await attempt(() => {
    for (const database of io.databases) expect(database.isOpen).toBe(false);
    for (const socket of sockets) expect(socket.destroyed).toBe(true);
  });
  if (failures.length) {
    retained = new AggregateError(failures, "Original binding owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  sockets.length =
    servers.length =
    runtimes.length =
    stores.length =
    models.length =
    hooks.length =
      0;
  modelControls.length = 0;
  socketCloses.clear();
  operations.clear();
  responses.clear();
  io.databases.clear();
  historyCloses.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}); // Retain all fixture files; never delete test data.

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const evidence = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = mkdtempSync(join(evidence, "codant-binding-"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_MEMORY", "off");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "AGENTS.md"), "Answer only the current fixture question.\n", {
    flag: "wx",
  });
  const configFile = join(root, "config.toml");
  writeFileSync(
    configFile,
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n[scheduler]\nenabled=false\n',
  );
  const modelControl = {
    hold: false,
    requests: 0,
    gates: [] as ReturnType<typeof deferred<undefined>>[],
  };
  modelControls.push(modelControl);
  const modelClient = new ModelClient({
    configFile,
    authFile: join(root, "auth-missing.toml"),
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:11434/v1/chat/completions");
      expect(init?.method).toBe("POST");
      expect(typeof init?.body).toBe("string");
      modelControl.requests++;
      if (modelControl.hold) {
        const gate = deferred<undefined>();
        modelControl.gates.push(gate);
        await gate.promise;
      }
      const response = new Response(
        'data: {"choices":[{"delta":{"content":"binding reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
      responses.add(response);
      return response;
    },
  });
  models.push(modelClient);
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const router = new SessionEventRouter();
  const hook = new HookEngine(undefined);
  hooks.push(hook);
  const runtime = new ScoutRuntime({
    bus,
    modelClient,
    hooks: hook,
    createSink: (id) => router.sinkFor(id),
  });
  runtimes.push(runtime);
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    ownSocket(socket);
    accepted.push(socket);
    acceptConnection(socket, "binding-fixture", {
      bus,
      modelClient,
      scoutRuntime: runtime,
      sessionEvents: router,
    });
  });
  servers.push(server);
  const paths = daemonPaths(root);
  mkdirSync(paths.directory, { recursive: true });
  server.listen(paths.endpoint);
  await once(server, "listening");
  async function peer(protocolVersion = "0.1", initialize = true) {
    const socket = createConnection(paths.endpoint);
    ownSocket(socket);
    const frames: {
      id?: string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number };
    }[] = [];
    const events: SessionEventWire[] = [];
    const states: unknown[] = [];
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        const frame = JSON.parse(line) as {
          id?: string;
          method?: string;
          params?: SessionEventWire;
          result?: unknown;
          error?: { code: number };
        };
        frames.push(frame);
        if (frame.method === "session/event" && frame.params !== undefined)
          events.push(frame.params);
        if (frame.method === "session/state") states.push(frame.params);
      }
    });
    await once(socket, "connect");
    let next = 0;
    function request(method: string, params: object = {}) {
      const id = String(++next);
      own(
        new Promise<void>((resolve, reject) =>
          socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (cause) =>
            cause ? reject(cause) : resolve(),
          ),
        ),
      );
      return id;
    }
    function rpc(method: string, params: object = {}) {
      return own(
        (async () => {
          const id = request(method, params);
          await vi.waitFor(() => expect(frames.some((frame) => frame.id === id)).toBe(true));
          const frame = frames.find((item) => item.id === id);
          if (frame === undefined) throw new Error("Missing RPC response");
          return frame;
        })(),
      );
    }
    const initialization = initialize
      ? await rpc("daemon/initialize", { protocolVersion })
      : undefined;
    return { socket, events, states, frames, initialization, rpc, request };
  }
  return { root, runtime, router, accepted, peer, modelControl, modelClient };
}
type Peer = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["peer"]>>;
async function start(peer: Peer, root: string): Promise<string> {
  return sessionStartResponseSchema.parse((await peer.rpc("session/start", { cwd: root })).result)
    .sessionId;
}
async function send(peer: Peer, sessionId: string) {
  const response = await peer.rpc("session/send", { sessionId, text: "safe question" });
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ reply: "binding reply" });
}
async function history(root: string, sessionId: string) {
  const source = await LogicalHistorySource.open(
    join(root, "sessions", `${sessionId}.jsonl`),
    undefined,
    undefined,
    (close, cause) => {
      historyFailures.push({ close, cause });
    },
  );
  historySources.add(source);
  let cause: unknown;
  try {
    const bytes = (await source.stat({ bigint: true })).size;
    expect(bytes).toBeGreaterThan(0n);
    expect(bytes).toBeLessThan(64n * 1024n);
    let raw = "";
    for await (const line of source.lines()) raw += line.raw;
    expect(BigInt(Buffer.byteLength(raw))).toBe(bytes);
    return { raw, bytes, digest: await source.hash() };
  } catch (error) {
    cause = error;
    throw error;
  } finally {
    const closing = source.close();
    historyCloses.set(source, closing);
    try {
      await closing;
      historySources.delete(source);
    } catch (error) {
      throw new AggregateError(
        cause === undefined ? [error] : [cause, error],
        "Original binding history retained",
        { cause: cause ?? error },
      );
    }
  }
}
function transitions(peer: Peer, sessionId: string, mode: "confirm" | "plan") {
  const states = peer.states.map((value) => sessionStateNotificationSchema.parse(value));
  for (const state of states) {
    expect(state.sessionId).toBe(sessionId);
    if (state.status !== "unavailable") expect(state.mode).toBe(mode);
  }
  return states
    .map((state) => state.status)
    .filter((status, index, all) => index === 0 || status !== all[index - 1]);
}

it("routes real turn events after saved-history resume with the same ID and appended audit", async () => {
  const f = await fixture(),
    p = await f.peer("0.4");
  const source = await start(p, f.root);
  await send(p, source);
  await p.rpc("session/exit", { sessionId: source });
  const original = await history(f.root, source);
  const resumed = sessionResumeResponseSchema.parse(
    (await p.rpc("session/resume", { sessionId: source, cwd: f.root })).result,
  );
  expect(resumed.sessionId).toBe(source);
  expect(resumed.restored).toBeGreaterThan(0);
  expect(f.runtime.sessions.getPermissionMode(resumed.sessionId)).toBe("confirm");
  p.events.length = 0;
  await send(p, resumed.sessionId);
  expect(p.events.map((event) => event.type)).toEqual(
    expect.arrayContaining(["turn/started", "model/text-delta", "turn/completed"]),
  );
  expect(p.events.every((event) => event.sessionId === resumed.sessionId)).toBe(true);
  const continued = await history(f.root, source);
  expect(continued.raw.startsWith(original.raw)).toBe(true);
  expect(continued.bytes).toBeGreaterThan(original.bytes);
  expect(continued.digest).not.toBe(original.digest);
  expect(
    continued.raw
      .slice(original.raw.length)
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  ).toMatchObject([
    { role: "system", name: "codant_session_context", version: 1, workspaceRoot: f.root },
    { role: "user", sessionId: source, content: "safe question" },
    { role: "assistant", sessionId: source, content: "binding reply" },
  ]);
});

it.each([
  ["the first turn without saved history", false],
  ["a later turn with saved history", true],
] as const)(
  "resumes and attaches the live session during %s without replaying the turn",
  async (_scenario, previouslySaved) => {
    const f = await fixture(),
      source = await f.peer("0.4"),
      observer = await f.peer("0.4");
    const id = await start(source, f.root);
    if (previouslySaved) await send(source, id);
    const originalHistory = previouslySaved ? await history(f.root, id) : undefined;
    const changingMode = vi.spyOn(f.runtime.sessions, "setPermissionMode");
    source.events.length = 0;
    f.modelControl.hold = true;
    const turnRequest = source.request("session/send", {
      sessionId: id,
      text: "held safe question",
    });
    let originalTurnId: string | undefined;
    let requestCount = 0;
    let legacy: Peer | undefined;
    let legacyRequest: string | undefined;
    try {
      await vi.waitFor(() => expect(f.modelControl.gates).toHaveLength(1));
      await vi.waitFor(() =>
        expect(source.events.some((event) => event.type === "turn/started")).toBe(true),
      );
      originalTurnId = source.events.find((event) => event.type === "turn/started")?.turnId;
      expect(originalTurnId).toBeDefined();
      const originalSession = f.runtime.sessions.get(id)?.session;
      expect(originalSession).toBeDefined();
      const originalTask = originalSession?.taskId;
      expect(typeof originalTask).toBe("string");
      requestCount = f.modelControl.requests;
      expect(requestCount).toBe(previouslySaved ? 2 : 1);
      expect(f.runtime.sessions.status(id)).toMatchObject({ busy: true });
      if (originalHistory === undefined)
        expect((await f.runtime.sessions.listSaved()).some((session) => session.id === id)).toBe(
          false,
        );
      else expect(await history(f.root, id)).toEqual(originalHistory);

      // A different workspace must not acquire this live session while its original turn is held.
      const wrongRoot = join(f.root, "other-workspace");
      mkdirSync(wrongRoot);
      const wrong = await f.peer("0.4");
      const wrongRequest = wrong.request("session/resumeSelection", {
        sessionId: id,
        cwd: wrongRoot,
      });
      await vi.waitFor(
        () => expect(wrong.frames.some((frame) => frame.id === wrongRequest)).toBe(true),
        { timeout: 3000 },
      );
      expect(wrong.frames.find((frame) => frame.id === wrongRequest)?.error?.code).toBe(-32022);
      expect(f.runtime.sessions.get(id)?.session).toBe(originalSession);

      const resumeRequest = observer.request("session/resumeSelection", { cwd: f.root });
      await vi.waitFor(
        () => expect(observer.frames.some((frame) => frame.id === resumeRequest)).toBe(true),
        { timeout: 3000 },
      );
      const resumeFrame = observer.frames.find((frame) => frame.id === resumeRequest);
      expect(resumeFrame?.error).toBeUndefined();
      expect(resumeFrame?.result).toMatchObject({
        sessionId: id,
        restored: expect.any(Number),
        preview: expect.any(Array),
        selection: "live",
      });
      expect(f.runtime.sessions.get(id)?.session).toBe(originalSession);
      expect(originalSession?.taskId).toBe(originalTask);
      expect(f.runtime.sessions.getPermissionMode(id)).toBe("confirm");
      expect(changingMode).not.toHaveBeenCalled();
      expect(f.modelControl.requests).toBe(requestCount);
      expect(source.frames.some((frame) => frame.id === turnRequest)).toBe(false);
      if (originalHistory !== undefined) expect(await history(f.root, id)).toEqual(originalHistory);

      const attachRequest = observer.request("session/attach", { sessionId: id });
      await vi.waitFor(
        () => expect(observer.frames.some((frame) => frame.id === attachRequest)).toBe(true),
        { timeout: 3000 },
      );
      const attachFrame = observer.frames.find((frame) => frame.id === attachRequest);
      expect(attachFrame?.error).toBeUndefined();
      expect(sessionAttachResponseSchema.parse(attachFrame?.result)).toEqual({
        sessionId: id,
        status: "busy",
        mode: "confirm",
      });
      expect(f.runtime.sessions.list().map((session) => session.id)).toEqual([id]);
      expect(f.modelControl.requests).toBe(requestCount);
      expect(source.frames.some((frame) => frame.id === turnRequest)).toBe(false);
      if (previouslySaved) {
        legacy = await f.peer("0.4");
        legacyRequest = legacy.request("session/resume", { sessionId: id, cwd: f.root });
        expect((await legacy.rpc("daemon/ping")).error).toBeUndefined();
        // The old method must keep its original FIFO semantics while the model remains gated.
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        expect(legacy.frames.some((frame) => frame.id === legacyRequest)).toBe(false);
      }
    } finally {
      f.modelControl.hold = false;
      for (const gate of f.modelControl.gates) gate.resolve(undefined);
      await vi.waitFor(
        () => expect(source.frames.some((frame) => frame.id === turnRequest)).toBe(true),
        { timeout: 5000 },
      );
      if (legacy !== undefined && legacyRequest !== undefined)
        await vi.waitFor(
          () => expect(legacy?.frames.some((frame) => frame.id === legacyRequest)).toBe(true),
          { timeout: 5000 },
        );
    }

    expect(source.frames.find((frame) => frame.id === turnRequest)?.result).toMatchObject({
      reply: "binding reply",
    });
    await vi.waitFor(() =>
      expect(
        observer.events.some(
          (event) => event.type === "turn/completed" && event.turnId === originalTurnId,
        ),
      ).toBe(true),
    );
    expect(f.modelControl.requests).toBe(requestCount);
    if (legacy !== undefined && legacyRequest !== undefined) {
      const frame = legacy.frames.find((item) => item.id === legacyRequest);
      expect(frame?.error).toBeUndefined();
      expect(sessionResumeResponseSchema.parse(frame?.result).sessionId).toBe(id);
    }
    const continued = await history(f.root, id);
    if (originalHistory !== undefined)
      expect(continued.raw.startsWith(originalHistory.raw)).toBe(true);
    expect(continued.raw).toContain('"content":"held safe question"');
  },
);

it.each(["session/start", "session/resume"])(
  "%s switches only this connection and a failed resume preserves its binding",
  async (method) => {
    const f = await fixture(),
      p = await f.peer("0.4"),
      other = await f.peer();
    const old = await start(p, f.root),
      independent = await start(other, f.root);
    await send(p, old);
    let saved = old;
    if (method === "session/resume") {
      const issuer = await f.peer("0.4");
      saved = await start(issuer, f.root);
      await send(issuer, saved);
      await issuer.rpc("session/exit", { sessionId: saved });
      expect((await history(f.root, saved)).raw).toContain("binding reply");
    }
    const response = await p.rpc(
      method,
      method === "session/start" ? { cwd: f.root } : { sessionId: saved, cwd: f.root },
    );
    const current = (
      method === "session/start" ? sessionStartResponseSchema : sessionResumeResponseSchema
    ).parse(response.result).sessionId;
    expect(current).not.toBe(old);
    p.events.length = 0;
    await send(p, old); // Accepted work remains usable, but is no longer this connection's view.
    expect(p.events).toEqual([]);
    expect((await p.rpc("session/resume", { sessionId: "missing", cwd: f.root })).error?.code).toBe(
      -32022,
    );
    await send(p, current);
    expect(p.events.some((event) => event.type === "turn/completed")).toBe(true);
    expect(p.events.every((event) => event.sessionId === current)).toBe(true);
    await send(other, independent);
    expect(
      other.events.some(
        (event) => event.type === "turn/completed" && event.sessionId === independent,
      ),
    ).toBe(true);
    expect(p.events.every((event) => event.sessionId === current)).toBe(true);
  },
);

it("a late old exit preserves the new binding; exiting the selected session detaches only its writer", async () => {
  const f = await fixture(),
    p = await f.peer(),
    other = await f.peer();
  const old = await start(p, f.root),
    independent = await start(other, f.root);
  const entered = deferred<undefined>(),
    release = deferred<undefined>();
  const original = f.runtime.sessions.exit.bind(f.runtime.sessions);
  vi.spyOn(f.runtime.sessions, "exit").mockImplementationOnce(async (id) => {
    await original(id);
    entered.resolve(undefined);
    await release.promise;
  });
  const exiting = p.rpc("session/exit", { sessionId: old });
  try {
    await entered.promise;
    const current = await start(p, f.root);
    release.resolve(undefined);
    await exiting;
    await send(p, current);
    expect(
      p.events.some((event) => event.type === "turn/completed" && event.sessionId === current),
    ).toBe(true);
    expect((await p.rpc("session/exit", { sessionId: current })).error).toBeUndefined();
    p.events.length = 0;
    // A retained sink cannot deliver a late event after this connection has exited.
    f.router
      .sinkFor(current)
      .emit({ sessionId: current, turnId: "late", seq: 1, at: 1, type: "turn/completed" });
    await p.rpc("daemon/ping");
    expect(p.events).toEqual([]);
    await send(other, independent);
    expect(
      other.events.some(
        (event) => event.type === "turn/completed" && event.sessionId === independent,
      ),
    ).toBe(true);
  } finally {
    release.resolve(undefined);
    await exiting;
  }
});

it("a closed connection cannot bind a late successful resume or cancel its accepted session", async () => {
  const f = await fixture(),
    p = await f.peer("0.4");
  const source = await start(p, f.root);
  await send(p, source);
  await p.rpc("session/exit", { sessionId: source });
  const entered = deferred<ScoutSession>(),
    release = deferred<undefined>();
  const original = f.runtime.sessions.resume.bind(f.runtime.sessions);
  const resuming = vi
    .spyOn(f.runtime.sessions, "resume")
    .mockImplementationOnce(async (id, cwd) => {
      const session = await original(id, cwd);
      entered.resolve(session);
      await release.promise;
      return session;
    });
  const bind = vi.spyOn(f.router, "bind");
  p.request("session/resume", { sessionId: source, cwd: f.root });
  try {
    const resumed = await entered.promise;
    const serverSocket = f.accepted[0];
    if (serverSocket === undefined) throw new Error("No accepted connection");
    const closed = once(serverSocket, "close");
    p.socket.destroy();
    await closed;
    release.resolve(undefined);
    const pending = resuming.mock.results[0];
    if (pending?.type !== "return") throw new Error("Missing original resume promise");
    await pending.value;
    expect(bind).not.toHaveBeenCalled();
    expect(f.runtime.sessions.get(resumed.id)?.session).toBe(resumed);
  } finally {
    release.resolve(undefined);
  }
});

it("activity attach negotiates v2 without changing legacy capabilities or accepting unsupported versions", async () => {
  const f = await fixture(),
    legacy = await f.peer(),
    modern = await f.peer("0.1", false);
  expect(initializeResponseSchema.parse(legacy.initialization?.result).capabilities).toEqual(
    CAPABILITIES,
  );
  expect((await legacy.rpc("session/attach", { sessionId: "missing" })).error?.code).toBe(-32601);
  expect((await modern.rpc("daemon/initialize", { protocolVersion: "unknown" })).error?.code).toBe(
    -32001,
  );
  const initialized = await modern.rpc("daemon/initialize", { protocolVersion: "0.2" });
  expect(initialized.error).toBeUndefined();
  expect(initializeV2ResponseSchema.parse(initialized.result).capabilities).toEqual([
    ...CAPABILITIES,
    "session/attach",
    "session/state",
  ]);
  expect((await modern.rpc("daemon/initialize", { protocolVersion: "0.2" })).error?.code).toBe(
    -32003,
  );
});

it("activity attach keeps the same real session, mode, audit bytes and both event writers", async () => {
  const f = await fixture(),
    source = await f.peer(),
    observer = await f.peer("0.2");
  const id = await start(source, f.root),
    previous = await start(observer, f.root);
  await send(source, id);
  f.runtime.sessions.setPermissionMode(id, "plan");
  const original = await history(f.root, id);
  const starting = vi.spyOn(f.runtime.sessions, "start"),
    resuming = vi.spyOn(f.runtime.sessions, "resume"),
    changingMode = vi.spyOn(f.runtime.sessions, "setPermissionMode");
  const attached = await observer.rpc("session/attach", { sessionId: id });
  expect(attached.error).toBeUndefined();
  expect(sessionAttachResponseSchema.parse(attached.result)).toEqual({
    sessionId: id,
    status: "idle",
    mode: "plan",
  });
  expect(starting).not.toHaveBeenCalled();
  expect(resuming).not.toHaveBeenCalled();
  expect(changingMode).not.toHaveBeenCalled();
  expect(f.runtime.sessions.activeTurns).toBe(0);
  expect(await history(f.root, id)).toEqual(original);
  expect(f.runtime.sessions.get(previous)).toBeDefined();
  source.events.length = observer.events.length = 0;
  await send(source, id);
  await observer.rpc("daemon/ping");
  expect(source.events.some((event) => event.type === "turn/completed")).toBe(true);
  expect(observer.events.some((event) => event.type === "turn/completed")).toBe(true);
  expect(observer.events.every((event) => event.sessionId === id)).toBe(true);
  expect(transitions(observer, id, "plan")).toEqual(["busy", "idle"]);
});

it("capacity attach delivers an already queued session after its real response", async () => {
  // The regular .2 fixture has no queue owner: this replaces negotiation and the
  // model snapshot only. The connection, attach, socket framing and callback are real.
  const enabled = vi
    .spyOn(ConnectionProtocol.prototype, "modelCapacityEnabled", "get")
    .mockReturnValue(true);
  const f = await fixture(),
    source = await f.peer(),
    observer = await f.peer("0.2");
  const id = await start(source, f.root);
  const originalStatus = f.runtime.sessions.status.bind(f.runtime.sessions);
  vi.spyOn(f.runtime.sessions, "status").mockImplementation((sessionId) => ({
    ...originalStatus(sessionId),
    busy: sessionId === id,
  }));
  vi.spyOn(f.modelClient, "capacitySnapshot").mockReturnValue({
    seq: "2",
    configRevision: 1,
    observedMonoMs: 1000,
    startupUntilMonoMs: 61000,
    status: "ready",
    bodies: { count: 0, bytes: 0 },
    groups: [],
    requests: [
      {
        requestId: "fixture-request",
        context: { purpose: "subtask", sessionId: id },
        groupIds: [],
        phase: "queued",
        deadlineMonoMs: 90000,
        demand: "tokens",
      },
    ],
  });
  observer.frames.length = 0;
  const requestId = observer.request("session/attach", { sessionId: id });
  await vi.waitFor(() =>
    expect(observer.frames.some((frame) => frame.method === "model/capacityChanged")).toBe(true),
  );
  const responseIndex = observer.frames.findIndex((frame) => frame.id === requestId);
  const noticeIndex = observer.frames.findIndex(
    (frame) => frame.method === "model/capacityChanged",
  );
  expect(responseIndex).toBeGreaterThanOrEqual(0);
  expect(noticeIndex).toBeGreaterThan(responseIndex);
  expect(observer.frames[noticeIndex]?.params).toMatchObject({
    instanceId: "binding-fixture",
    seq: "2",
    activity: { sessionId: id, phase: "queued" },
  });
  enabled.mockRestore();
  const legacy = await f.peer("0.2");
  expect((await legacy.rpc("session/attach", { sessionId: id })).error).toBeUndefined();
  await legacy.rpc("daemon/ping");
  expect(legacy.frames.some((frame) => frame.method === "model/capacityChanged")).toBe(false);
});

it("activity attach observes the last physical FIFO tail and reports closing or unavailable honestly", async () => {
  const f = await fixture(),
    source = await f.peer(),
    observer = await f.peer("0.2"),
    candidate = await f.peer("0.2");
  const id = await start(source, f.root);
  await send(source, id);
  f.modelControl.hold = true;
  try {
    const first = source.rpc("session/send", { sessionId: id, text: "first safe question" });
    await vi.waitFor(() => expect(f.modelControl.gates).toHaveLength(1));
    const attached = await observer.rpc("session/attach", { sessionId: id });
    expect(attached.error).toBeUndefined();
    expect(sessionAttachResponseSchema.parse(attached.result)).toMatchObject({
      sessionId: id,
      status: "busy",
      mode: "confirm",
    });
    const second = source.rpc("session/send", { sessionId: id, text: "second safe question" });
    await vi.waitFor(() => expect(f.runtime.sessions.activeTurns).toBe(2));
    f.modelControl.gates[0]?.resolve(undefined);
    expect((await first).error).toBeUndefined();
    await vi.waitFor(() => expect(f.modelControl.gates).toHaveLength(2));
    await observer.rpc("daemon/ping");
    expect(transitions(observer, id, "confirm")).toEqual(["busy"]);
    expect(f.runtime.sessions.status(id).busy).toBe(true);
    f.modelControl.gates[1]?.resolve(undefined);
    expect((await second).error).toBeUndefined();
    await vi.waitFor(() => expect(transitions(observer, id, "confirm")).toEqual(["busy", "idle"]));
    const third = source.rpc("session/send", { sessionId: id, text: "third safe question" });
    await vi.waitFor(() => expect(f.modelControl.gates).toHaveLength(3));
    const exiting = source.rpc("session/exit", { sessionId: id });
    await vi.waitFor(() => expect(() => f.runtime.sessions.status(id)).toThrow("退出"));
    expect((await candidate.rpc("session/attach", { sessionId: id })).error?.code).toBe(-32022);
    f.modelControl.gates[2]?.resolve(undefined);
    await third;
    await exiting;
    await vi.waitFor(() =>
      expect(transitions(observer, id, "confirm")).toEqual(["busy", "idle", "busy", "unavailable"]),
    );
    expect(() => f.runtime.sessions.status(id)).toThrow();
  } finally {
    f.modelControl.hold = false;
    for (const gate of f.modelControl.gates) gate.resolve(undefined);
  }
});

it("activity attach failures preserve the selected writer and switching or closing unregisters real observers", async () => {
  const f = await fixture(),
    source = await f.peer(),
    a = await f.peer("0.2"),
    b = await f.peer("0.2");
  const id = await start(source, f.root),
    notifications: number[] = [];
  const observe = f.runtime.sessions.observe.bind(f.runtime.sessions);
  let registered = 0;
  vi.spyOn(f.runtime.sessions, "observe").mockImplementation((sessionId, onChange) => {
    const index = ++registered;
    return observe(sessionId, () => {
      notifications.push(index);
      onChange();
    });
  });
  expect((await a.rpc("session/attach", { sessionId: id })).error).toBeUndefined();
  expect((await b.rpc("session/attach", { sessionId: id })).error).toBeUndefined();
  const current = await start(a, f.root);
  expect((await a.rpc("session/attach", { sessionId: "missing" })).error?.code).toBe(-32022);
  expect((await a.rpc("session/attach", { sessionId: current, mode: "full" })).error?.code).toBe(
    -32602,
  );
  a.events.length = 0;
  await send(source, id);
  await a.rpc("daemon/ping");
  expect(notifications.length).toBeGreaterThan(0);
  expect(notifications.every((index) => index === 2)).toBe(true);
  expect(transitions(b, id, "confirm")).toEqual(["busy", "idle"]);
  expect(a.events).toEqual([]);
  expect(a.states).toEqual([]);
  await send(a, current);
  expect(
    a.events.some((event) => event.sessionId === current && event.type === "turn/completed"),
  ).toBe(true);
  const accepted = f.accepted[2];
  if (!accepted) throw new Error("Missing observer socket");
  const closed = once(accepted, "close");
  b.socket.destroy();
  await closed;
  notifications.length = 0;
  await send(source, id);
  await source.rpc("daemon/ping");
  expect(notifications).toEqual([]);
});
