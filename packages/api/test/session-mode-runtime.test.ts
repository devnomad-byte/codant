import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Socket } from "node:net";
import type * as nodeModule from "node:module";
import type * as sqliteModule from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { HookEngine, initHooks } from "@codant/core/hooks";
import { SandboxManager } from "@codant/core/sandbox";
import type * as AntModule from "@codant/core/ant";
import type * as PlatformModule from "@codant/core/platform";
import { ScoutRuntime } from "../src/scout.js";
import { acceptConnection } from "../src/connection.js";
import type { SwarmDeps } from "../src/connection-types.js";
import { SessionQueueRuntime } from "../src/session-queue-runtime.js";
import { SessionQueueCoordinator } from "../src/session-queue-coordinator.js";
import { SessionQueueGuidanceRegistry } from "../src/session-queue-guidance-registry.js";
import { ExecTransferPool } from "../src/exec-transfer.js";

// Git/worktree helpers never execute; model IO is replayed through the real adapter.
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External execution forbidden");
  }),
  databases: new Set<DatabaseSync>(),
  privateFixtureRoot: undefined as string | undefined,
}));
vi.mock("@codant/core/platform", async (original) => {
  const platform = await original<typeof PlatformModule>();
  return {
    ...platform,
    assertPrivateRuntimePath: async (
      ...args: Parameters<typeof platform.assertPrivateRuntimePath>
    ) => {
      const root = io.privateFixtureRoot;
      if (root === undefined) return platform.assertPrivateRuntimePath(...args);
      const child = relative(root, args[0]);
      if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
        throw new Error("Privacy fixture path escaped its dedicated root");
      // Only the Windows DACL check is substituted for this dedicated D: fixture.
    },
  };
});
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
const preparation = vi.hoisted(() => ({
  run: undefined as (() => Promise<undefined>) | undefined,
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof AntModule>()),
  prepareWorktree: () => preparation.run?.() ?? Promise.resolve(undefined),
}));
const runtimes: ScoutRuntime[] = [],
  stores: TaskStore[] = [],
  sockets: Duplex[] = [];
const models: ModelClient[] = [],
  hooks: HookEngine[] = [];
const operations = new Set<Promise<unknown>>(),
  responses = new Set<Response>();
const socketCloses = new Map<Duplex, Promise<void>>();
let retained: AggregateError | undefined;
function own<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.catch(() => undefined);
  return promise;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(
    runtimes.length +
      stores.length +
      sockets.length +
      models.length +
      hooks.length +
      operations.size +
      responses.size +
      io.databases.size,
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
  for (const runtime of runtimes) await attempt(() => runtime.stop());
  for (const socket of sockets) socket.destroy();
  for (const closing of socketCloses.values()) await attempt(() => closing);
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
  await attempt(() => {
    for (const response of responses) {
      expect(response.bodyUsed).toBe(true);
      expect(response.body?.locked).toBe(false);
    }
    expect(io.denied).not.toHaveBeenCalled();
  });
  if (failures.length === 0) for (const store of stores) await attempt(() => store.close());
  await attempt(() => {
    for (const database of io.databases) expect(database.isOpen).toBe(false);
    for (const socket of sockets) expect(socket.destroyed).toBe(true);
  });
  if (failures.length) {
    retained = new AggregateError(failures, "Original mode owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  runtimes.length = stores.length = sockets.length = models.length = hooks.length = 0;
  operations.clear();
  responses.clear();
  socketCloses.clear();
  io.databases.clear();
  preparation.run = undefined;
  io.privateFixtureRoot = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}); // Fixtures retained; no deletion, daemon, OS sandbox or execution command.

type Request = { stream?: boolean; messages: { role: string; content: unknown }[] };
const text = (body: Request | undefined): string => {
  if (body === undefined) throw new Error("Expected a model request");
  return JSON.stringify(body.messages);
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function answer(
  write?: string,
  stream = true,
  tool: "write_file" | "bash" = "write_file",
): Response {
  const delta =
    write === undefined
      ? { content: "done" }
      : {
          tool_calls: [
            {
              index: 0,
              id: "call-one",
              type: "function",
              function: {
                name: tool,
                arguments: JSON.stringify(
                  tool === "bash" ? { command: write } : { path: write, content: "safe fixture" },
                ),
              },
            },
          ],
        };
  if (!stream)
    return Response.json({
      choices: [
        {
          message: {
            role: "assistant",
            content: write ? "" : "done",
            ...(write ? { tool_calls: "tool_calls" in delta ? delta.tool_calls : [] } : {}),
          },
          finish_reason: write ? "tool_calls" : "stop",
        },
      ],
    });
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: write ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}
function fixture(
  respond: (body: Request) => Response | Promise<Response> = (body) =>
    answer(
      body.messages.at(-1)?.role === "user"
        ? String(body.messages.at(-1)?.content).match(/write (\w+\.txt)/)?.[1]
        : undefined,
      body.stream === true,
    ),
  withPreparation = false,
) {
  hooks.push(initHooks(undefined));
  const evidence = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = mkdtempSync(join(evidence, "codant-session-mode-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "AGENTS.md"), "Only edit the current fixture's requested text file.\n", {
    flag: "wx",
  });
  const configFile = join(root, "config.toml");
  writeFileSync(
    configFile,
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n[scheduler]\nenabled=false\n',
  );
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", configFile);
  vi.stubEnv("CODANT_MEMORY", "off");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const requests: Request[] = [];
  const modelClient = new ModelClient({
    configFile,
    authFile: join(root, "auth-missing.toml"),
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:11434/v1/chat/completions");
      expect(init?.method).toBe("POST");
      if (typeof init?.body !== "string") throw new Error("Missing replay request");
      const body = JSON.parse(init.body) as Request;
      requests.push(body);
      const response = await respond(body);
      responses.add(response);
      return response;
    },
  });
  models.push(modelClient);
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const hook = new HookEngine(undefined);
  hooks.push(hook);
  const runtime = new ScoutRuntime({
    bus,
    modelClient,
    hooks: hook,
    ...(withPreparation ? { dataDir: root } : {}),
  });
  runtimes.push(runtime);
  const send = runtime.sessions.send.bind(runtime.sessions);
  vi.spyOn(runtime.sessions, "send").mockImplementation((...args) => own(send(...args)));
  return { root, runtime, bus, modelClient, requests };
}
function connection(
  f: ReturnType<typeof fixture>,
  withoutRuntime = false,
  extras: Partial<SwarmDeps> = {},
) {
  const frames: {
    id?: string;
    method?: string;
    params?: { approvalId?: string; tool?: string; path?: string };
    result?: { sessionId?: string; mode?: string; reply?: string };
    error?: { code: number };
  }[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      frames.push(JSON.parse(chunk.toString("utf8")));
      callback();
    },
  });
  sockets.push(socket);
  socketCloses.set(
    socket,
    new Promise<void>((resolve, reject) => {
      socket.once("close", () => resolve());
      socket.on("error", reject);
    }),
  );
  void socketCloses.get(socket)?.catch(() => undefined);
  acceptConnection(socket as Socket, "fixture", {
    bus: f.bus,
    modelClient: f.modelClient,
    ...(withoutRuntime ? {} : { scoutRuntime: f.runtime }),
    ...extras,
  });
  let next = 0;
  function request(method: string, params: object = {}) {
    const id = String(++next);
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    return id;
  }
  function rpc(method: string, params: object = {}) {
    return own(
      (async () => {
        const id = request(method, params);
        await vi.waitFor(() => expect(frames.some((frame) => frame.id === id)).toBe(true));
        return frames.find((frame) => frame.id === id);
      })(),
    );
  }
  return {
    frames,
    request,
    rpc,
    ready: () => rpc("daemon/initialize", { protocolVersion: "0.1" }),
    close: () => {
      socket.destroy();
      return socketCloses.get(socket);
    },
  };
}

it("routes the permission snapshot through the original queue protocol connection", async () => {
  const release = deferred<undefined>();
  let entered = false;
  const f = fixture((body) => {
    entered = true;
    return release.promise.then(() => answer(undefined, body.stream === true));
  });
  const queue = new SessionQueueRuntime(f.root);
  const guidance = new SessionQueueGuidanceRegistry({
    runtime: queue,
    sessions: f.runtime.sessions,
    bus: f.bus,
  });
  const coordinator = new SessionQueueCoordinator({
    runtime: queue,
    sessions: f.runtime.sessions,
    bus: f.bus,
    guidance,
  });
  const execTransfers = new ExecTransferPool();
  const unavailable = async (): Promise<never> => {
    throw new Error("Unrelated execution was requested");
  };
  const client = connection(f, false, {
    inputQueue: queue,
    inputCoordinator: coordinator,
    execTransfers,
    execRuntime: { supportsPermissionCeiling: true } as SwarmDeps["execRuntime"],
    taskExecutor: { supportsPermissionCeiling: true, submit: unavailable, submitHunt: unavailable },
  });
  let running: Promise<string> | undefined;
  try {
    io.privateFixtureRoot = f.root;
    await queue.open();
    const handshake = await client.rpc("daemon/initialize", {
      protocolVersion: "0.14",
      requestPermissionCeiling: true,
      nonInteractive: false,
    });
    expect(handshake?.error).toBeUndefined();
    const session = await f.runtime.sessions.start(f.root);
    expect(
      (await client.rpc("session/activityPermissions", { sessionId: session.id }))?.result,
    ).toMatchObject({ version: 1, sessionId: session.id, sessionMode: "confirm", state: "idle" });
    running = f.runtime.sessions.send(session.id, "hold the real session turn");
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
    expect(
      (await client.rpc("mode/set", { sessionId: session.id, mode: "full" }))?.error,
    ).toBeUndefined();
    expect(
      (await client.rpc("session/activityPermissions", { sessionId: session.id }))?.result,
    ).toMatchObject({
      version: 1,
      sessionMode: "full",
      state: "active",
      ceiling: "confirm",
      effective: "confirm",
    });
  } finally {
    release.resolve(undefined);
    if (running !== undefined) await running;
    await client.close();
    coordinator.stop();
    await coordinator.drain();
    await queue.close();
    execTransfers.close();
    io.privateFixtureRoot = undefined;
  }
});

it("observes the original running turn ceiling across another client's mode changes", async () => {
  const release = deferred<undefined>();
  let entered = false;
  const f = fixture((body) => {
    entered = true;
    return release.promise.then(() => answer(undefined, body.stream === true));
  });
  const other = connection(f);
  await other.ready();
  const session = await f.runtime.sessions.start(f.root);
  expect(f.runtime.sessions.permissionSnapshot(session.id)).toMatchObject({
    sessionMode: "confirm",
    state: "idle",
  });
  const changes: string[] = [];
  const unobserve = f.runtime.sessions.observe(session.id, () => changes.push("changed"));
  const running = f.runtime.sessions.send(session.id, "observe the original turn");
  try {
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
    const original = f.runtime.sessions.permissionSnapshot(session.id);
    expect(original).toMatchObject({ state: "active", ceiling: "confirm", effective: "confirm" });
    expect(
      (await other.rpc("mode/set", { sessionId: session.id, mode: "full" }))?.result?.mode,
    ).toBe("full");
    expect(f.runtime.sessions.permissionSnapshot(session.id)).toMatchObject({
      sessionMode: "full",
      state: "active",
      ceiling: "confirm",
      effective: "confirm",
    });
    expect(
      (await other.rpc("mode/set", { sessionId: session.id, mode: "plan" }))?.result?.mode,
    ).toBe("plan");
    expect(f.runtime.sessions.permissionSnapshot(session.id)).toMatchObject({
      sessionMode: "plan",
      state: "active",
      ceiling: "confirm",
      effective: "plan",
    });
    expect(changes.length).toBeGreaterThan(1);
  } finally {
    release.resolve(undefined);
    await running;
    unobserve();
  }
  await vi.waitFor(() =>
    expect(f.runtime.sessions.permissionSnapshot(session.id).state).toBe("idle"),
  );
});

it("keeps two actual Worker modes independent, including safe auto write and confirm notification", async () => {
  const f = fixture();
  const a = await f.runtime.sessions.start(f.root);
  const b = await f.runtime.sessions.start(f.root);
  f.runtime.setPermissionMode("auto", a.id);
  const notices: string[] = [];
  f.runtime.approvals.connect("owner", (request) => {
    notices.push(request.path);
    expect(existsSync(join(f.root, "b.txt"))).toBe(false);
    f.runtime.approvals.resolveApproval(request.approvalId, "approved", "owner");
  });
  await f.runtime.approvals.run("owner", () => f.runtime.sessions.send(a.id, "write a.txt"));
  expect(notices).toEqual([]);
  await f.runtime.approvals.run("owner", () => f.runtime.sessions.send(b.id, "write b.txt"));
  expect(notices).toHaveLength(1);
  expect(text(f.requests[0])).toContain("自动编辑（auto）");
  expect(f.requests.some((body) => text(body).includes("变更前确认（confirm）"))).toBe(true);
  expect(readFileSync(join(f.root, "a.txt"), "utf8")).toBe("safe fixture");
  expect(readFileSync(join(f.root, "b.txt"), "utf8")).toBe("safe fixture");
  f.runtime.setPermissionMode("plan", a.id);
  await f.runtime.sessions.send(a.id, "write blocked.txt");
  expect(existsSync(join(f.root, "blocked.txt"))).toBe(false);
  expect(f.requests.some((body) => text(body).includes("计划模式（plan）"))).toBe(true);
});

it("keeps the accepted turn's confirm limit when another connection changes the session to full", async () => {
  const release = deferred<undefined>();
  let entered = false;
  const f = fixture((body) => {
    const last = body.messages.at(-1);
    if (last?.role === "tool") return answer(undefined, body.stream === true);
    if (last?.role === "user" && last.content === "write original.txt") {
      entered = true;
      return release.promise.then(() => answer("original.txt", body.stream === true));
    }
    if (last?.role === "user" && last.content === "write subsequent.txt")
      return answer("subsequent.txt", body.stream === true);
    throw new Error("Unexpected test model request");
  });
  const owner = connection(f),
    other = connection(f);
  await owner.ready();
  await other.ready();
  const sessionId = (await owner.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  if (sessionId === undefined) throw new Error("Fixture session was not started");
  expect((await owner.rpc("mode/set", { sessionId, mode: "confirm" }))?.result?.mode).toBe(
    "confirm",
  );
  const original = owner.request("session/send", { sessionId, text: "write original.txt" });
  let subsequent: string | undefined;
  const handled = new Set<string>();
  const pending = () =>
    owner.frames.find(
      (frame) =>
        frame.method === "approval/request" &&
        typeof frame.params?.approvalId === "string" &&
        !handled.has(frame.params.approvalId),
    );
  async function deny(approvalId: string) {
    const result = await owner.rpc("approval/respond", { approvalId, decision: "denied" });
    if (result?.error !== undefined) throw new Error("Could not deny the fixture approval");
    handled.add(approvalId);
  }
  async function settle(requestId: string) {
    while (!owner.frames.some((frame) => frame.id === requestId)) {
      await vi.waitFor(
        () =>
          expect(
            owner.frames.some((frame) => frame.id === requestId) || pending() !== undefined,
          ).toBe(true),
        { timeout: 5000 },
      );
      const approvalId = pending()?.params?.approvalId;
      if (approvalId !== undefined) await deny(approvalId);
    }
  }
  try {
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
    const session = f.runtime.sessions.get(sessionId)?.session;
    const taskId = session?.taskId;
    expect(taskId).toBeDefined();
    expect(f.runtime.sessions.getPermissionMode(sessionId)).toBe("confirm");
    expect(existsSync(join(f.root, "original.txt"))).toBe(false);

    expect((await other.rpc("mode/set", { sessionId, mode: "full" }))?.result?.mode).toBe("full");
    expect(f.runtime.sessions.getPermissionMode(sessionId)).toBe("full");
    release.resolve(undefined);

    await vi.waitFor(
      () =>
        expect(pending() !== undefined || owner.frames.some((frame) => frame.id === original)).toBe(
          true,
        ),
      { timeout: 5000 },
    );
    const notice = pending();
    expect(notice?.params?.tool).toBe("write_file");
    expect(notice?.params?.path).toBe("original.txt");
    expect(session?.taskId).toBe(taskId);
    expect(existsSync(join(f.root, "original.txt"))).toBe(false);
    expect(other.frames.some((frame) => frame.method === "approval/request")).toBe(false);
    const approvalId = notice?.params?.approvalId;
    if (approvalId === undefined) throw new Error("Original turn did not request approval");
    await deny(approvalId);
    await settle(original);
    const originalResult = owner.frames.find((frame) => frame.id === original);
    expect(originalResult?.error).toBeUndefined();
    expect(originalResult?.result?.reply).toBe("done");
    expect(existsSync(join(f.root, "original.txt"))).toBe(false);

    subsequent = owner.request("session/send", { sessionId, text: "write subsequent.txt" });
    await vi.waitFor(
      () =>
        expect(
          owner.frames.some((frame) => frame.id === subsequent) || pending() !== undefined,
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(pending()).toBeUndefined();
    const subsequentResult = owner.frames.find((frame) => frame.id === subsequent);
    expect(subsequentResult?.error).toBeUndefined();
    expect(subsequentResult?.result?.reply).toBe("done");
    expect(readFileSync(join(f.root, "subsequent.txt"), "utf8")).toBe("safe fixture");
  } finally {
    release.resolve(undefined);
    await settle(original);
    if (subsequent !== undefined) await settle(subsequent);
  }
});

it("blocks an approved file write when the session is tightened to plan during approval", async () => {
  const f = fixture(),
    owner = connection(f),
    other = connection(f);
  await owner.ready();
  await other.ready();
  const sessionId = (await owner.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  if (sessionId === undefined) throw new Error("Fixture session was not started");
  expect((await owner.rpc("mode/set", { sessionId, mode: "confirm" }))?.result?.mode).toBe(
    "confirm",
  );
  const requestId = owner.request("session/send", { sessionId, text: "write tightened.txt" });
  const approval = () => owner.frames.find((frame) => frame.method === "approval/request");
  const finished = () => owner.frames.some((frame) => frame.id === requestId);
  let answered = false;
  try {
    await vi.waitFor(() => expect(approval() !== undefined || finished()).toBe(true), {
      timeout: 5000,
    });
    const notice = approval();
    expect(notice?.params?.tool).toBe("write_file");
    expect(notice?.params?.path).toBe("tightened.txt");
    expect(existsSync(join(f.root, "tightened.txt"))).toBe(false);
    const approvalId = notice?.params?.approvalId;
    if (approvalId === undefined) throw new Error("The original file write did not ask approval");

    expect((await other.rpc("mode/set", { sessionId, mode: "plan" }))?.result?.mode).toBe("plan");
    expect(f.runtime.sessions.getPermissionMode(sessionId)).toBe("plan");
    const response = await owner.rpc("approval/respond", { approvalId, decision: "approved" });
    expect(response?.error).toBeUndefined();
    expect(response?.result).toBeDefined();
    answered = true;
    await vi.waitFor(() => expect(finished()).toBe(true), { timeout: 5000 });
    const result = owner.frames.find((frame) => frame.id === requestId);
    expect(result?.error).toBeUndefined();
    expect(result?.result?.reply).toBe("done");
    expect(f.requests.some((body) => text(body).includes("权限模式已收紧"))).toBe(true);
    expect(existsSync(join(f.root, "tightened.txt"))).toBe(false);
    await vi.waitFor(() => expect(f.runtime.hasActiveWork()).toBe(false), { timeout: 5000 });
  } finally {
    if (!answered) {
      await vi.waitFor(() => expect(approval() !== undefined || finished()).toBe(true), {
        timeout: 5000,
      });
      const approvalId = approval()?.params?.approvalId;
      if (!finished() && approvalId !== undefined) {
        const response = await owner.rpc("approval/respond", { approvalId, decision: "denied" });
        if (response?.error !== undefined) throw new Error("Could not deny the fixture approval");
      }
    }
    await vi.waitFor(() => expect(finished()).toBe(true), { timeout: 5000 });
  }
});

it("blocks an approved command when another client tightens the original session to plan", async () => {
  const f = fixture((body) =>
      answer(
        body.messages.at(-1)?.role === "user" ? "echo fixture" : undefined,
        body.stream === true,
        "bash",
      ),
    ),
    owner = connection(f),
    other = connection(f);
  const dispatch = vi
    .spyOn(SandboxManager.prototype, "execute")
    .mockRejectedValue(new Error("Fixture forbids sandbox dispatch"));
  await owner.ready();
  await other.ready();
  const sessionId = (await owner.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  if (sessionId === undefined) throw new Error("Fixture session was not started");
  expect((await owner.rpc("mode/set", { sessionId, mode: "confirm" }))?.result?.mode).toBe(
    "confirm",
  );
  const requestId = owner.request("session/send", { sessionId, text: "run safe fixture" });
  const approval = () => owner.frames.find((frame) => frame.method === "approval/request");
  const finished = () => owner.frames.some((frame) => frame.id === requestId);
  let answered = false;
  try {
    await vi.waitFor(() => expect(approval() !== undefined || finished()).toBe(true), {
      timeout: 5000,
    });
    const notice = approval();
    expect(notice?.params?.tool).toBe("bash");
    expect(notice?.params?.path).toBe("echo fixture");
    const approvalId = notice?.params?.approvalId;
    if (approvalId === undefined) throw new Error("The original command did not ask approval");
    expect((await other.rpc("mode/set", { sessionId, mode: "plan" }))?.result?.mode).toBe("plan");
    const response = await owner.rpc("approval/respond", { approvalId, decision: "approved" });
    expect(response?.error).toBeUndefined();
    answered = true;
    await vi.waitFor(() => expect(finished()).toBe(true), { timeout: 5000 });
    expect(owner.frames.find((frame) => frame.id === requestId)?.result?.reply).toBe("done");
    expect(f.requests.some((body) => text(body).includes("当前权限模式已禁止命令执行"))).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.runtime.hasActiveWork()).toBe(false), { timeout: 5000 });
  } finally {
    if (!answered) {
      await vi.waitFor(() => expect(approval() !== undefined || finished()).toBe(true), {
        timeout: 5000,
      });
      const approvalId = approval()?.params?.approvalId;
      if (!finished() && approvalId !== undefined)
        await owner.rpc("approval/respond", { approvalId, decision: "denied" });
    }
    await vi.waitFor(() => expect(finished()).toBe(true), { timeout: 5000 });
  }
});

it("does not replace another session created in the same millisecond", async () => {
  const f = fixture();
  vi.spyOn(Date, "now").mockReturnValue(12345678);
  const a = await f.runtime.sessions.start(f.root),
    b = await f.runtime.sessions.start(f.root);
  expect(a.id).not.toBe(b.id);
  expect(f.runtime.sessions.get(a.id)?.session).toBe(a);
  expect(f.runtime.sessions.get(b.id)?.session).toBe(b);
});

it("rejects missing, exited and stopped mode targets and does not inherit mode on resume", async () => {
  const f = fixture(),
    s = await f.runtime.sessions.start(f.root);
  f.runtime.setPermissionMode("auto", s.id);
  await f.runtime.sessions.send(s.id, "hello");
  const saved = readFileSync(join(f.root, "sessions", `${s.id}.jsonl`), "utf8");
  await f.runtime.sessions.exit(s.id);
  expect(() => f.runtime.setPermissionMode("plan", s.id)).toThrow();
  expect(() => f.runtime.setPermissionMode("plan", "missing")).toThrow();
  const restored = await f.runtime.sessions.resume(s.id, f.root);
  await f.runtime.sessions.send(restored.id, "continued");
  expect(text(f.requests.at(-1))).toContain("变更前确认（confirm）");
  expect(readFileSync(join(f.root, "sessions", `${s.id}.jsonl`), "utf8")).toBe(saved);
  f.runtime.stop();
  expect(() => f.runtime.setPermissionMode("plan", restored.id)).toThrow();
});

it("isolates legacy startup selection and implicit current target to their own connection", async () => {
  const f = fixture(),
    a = connection(f),
    b = connection(f);
  await a.ready();
  await b.ready();
  await a.rpc("mode/set", { mode: "plan" });
  const sb = (await b.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  const sa = (await a.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  expect(sb).toBeDefined();
  expect(sa).toBeDefined();
  await b.rpc("session/send", { sessionId: sb, text: "hello b" });
  expect(text(f.requests.at(-1))).toContain("变更前确认（confirm）");
  await a.rpc("session/send", { sessionId: sa, text: "hello a" });
  expect(text(f.requests.at(-1))).toContain("计划模式（plan）");
  await a.rpc("mode/set", { mode: "auto" });
  await b.rpc("session/send", { sessionId: sb, text: "still b" });
  expect(text(f.requests.at(-1))).toContain("变更前确认（confirm）");
  const fresh = (await a.rpc("session/start", { cwd: f.root }))?.result?.sessionId;
  await a.rpc("session/send", { sessionId: fresh, text: "new a" });
  expect(text(f.requests.at(-1))).toContain("变更前确认（confirm）");
  expect((await a.rpc("mode/set", { mode: "full", sessionId: "missing" }))?.error).toBeDefined();
});

it("reports unavailable runtime rather than claiming a mode change succeeded", async () => {
  const c = connection(fixture(), true);
  await c.ready();
  expect((await c.rpc("mode/set", { mode: "plan" }))?.error?.code).toBe(-32601);
});

it.each(["plan", "exit"])(
  "keeps old-root children bound when the parent mode changes to %s",
  async (change) => {
    const parent = deferred<Response>(),
      child = deferred<Response>();
    const entered = deferred<undefined>(),
      childEntered = deferred<undefined>();
    const f = fixture((body) => {
      if (body.messages.at(-1)?.role === "tool") return answer(undefined, body.stream === true);
      if (text(body).includes("held child")) {
        childEntered.resolve(undefined);
        return child.promise;
      }
      if (text(body).includes("held parent")) {
        entered.resolve(undefined);
        return parent.promise;
      }
      return answer();
    });
    const s = await f.runtime.sessions.start(f.root);
    f.runtime.setPermissionMode("auto", s.id);
    const send = f.runtime.sessions.send(s.id, "held parent").catch(() => undefined);
    let childId: string | undefined;
    try {
      await entered.promise;
      const rootTaskId = s.taskId;
      if (rootTaskId === undefined) throw new Error("Parent turn is not active");
      const spawned = await f.runtime.spawnSubtask({
        task: "held child",
        caste: "worker",
        kind: "code",
        files: ["late.txt"],
        turns: 2,
        parentTaskId: rootTaskId,
        parentSignal: undefined,
        workspaceRoot: f.root,
      });
      childId = spawned.taskId;
      expect(spawned.decision).toBe("dispatch");
      await childEntered.promise;
      expect(text(f.requests.at(-1))).toContain("自动编辑（auto）");
      parent.resolve(answer());
      await send; // The existing supervisor clears current taskId even with a remaining child.
      expect(s.taskId).toBeUndefined();
      if (change === "exit") await f.runtime.sessions.exit(s.id);
      else f.runtime.setPermissionMode("plan", s.id);
      child.resolve(answer("late.txt", false));
      await vi.waitFor(() => expect(f.runtime.hasActiveWork()).toBe(false));
      expect(existsSync(join(f.root, "late.txt"))).toBe(false);
      expect(childId).toBeDefined();
    } finally {
      parent.resolve(answer());
      child.resolve(answer(undefined, false));
      await send;
    }
  },
);

it("rejects accepted children after session exit during worktree preparation", async () => {
  const parent = deferred<Response>(),
    entered = deferred<undefined>();
  const preparing = deferred<undefined>(),
    prepared = deferred<undefined>();
  preparation.run = () => {
    preparing.resolve(undefined);
    return prepared.promise;
  };
  const f = fixture((body) => {
    if (body.messages.at(-1)?.role === "tool") return answer(undefined, body.stream === true);
    if (text(body).includes("preparing child")) return answer("prepared.txt", false);
    entered.resolve(undefined);
    return parent.promise;
  }, true);
  const s = await f.runtime.sessions.start(f.root);
  f.runtime.setPermissionMode("auto", s.id);
  const notices: string[] = [];
  f.runtime.approvals.connect("owner", (request) => {
    notices.push(request.path);
    f.runtime.approvals.resolveApproval(request.approvalId, "approved", "owner");
  });
  const send = f.runtime.sessions.send(s.id, "preparing parent").catch(() => undefined);
  try {
    await entered.promise;
    if (s.taskId === undefined) throw new Error("Parent turn is not active");
    const rootTaskId = s.taskId;
    const spawned = await f.runtime.approvals.run("owner", () =>
      f.runtime.spawnSubtask({
        task: "preparing child",
        caste: "worker",
        kind: "code",
        files: ["prepared.txt"],
        turns: 2,
        parentTaskId: rootTaskId,
        parentSignal: undefined,
        workspaceRoot: f.root,
      }),
    );
    expect(spawned.decision).toBe("dispatch");
    await preparing.promise;
    parent.resolve(answer());
    await send;
    await f.runtime.sessions.exit(s.id);
    prepared.resolve(undefined);
    await vi.waitFor(() => expect(f.runtime.hasActiveWork()).toBe(false));
    expect(existsSync(join(f.root, "prepared.txt"))).toBe(false);
    expect(notices).toEqual([]);
  } finally {
    parent.resolve(answer());
    prepared.resolve(undefined);
    await send;
  }
});
