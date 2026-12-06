import { once } from "node:events";
import { modelListFixture } from "./model-list-fixture.js";
import { mkdtemp, mkdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { createElement, useState } from "react";
import { render, renderToString, Text, type Instance } from "ink";
import stringWidth from "string-width";
import { daemonPaths } from "@codant/api/client";
import { JsonLineDecoder } from "@codant/api/framing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MEMORY_PROTOCOL_VERSION } from "@codant/api/protocol";
import { TuiDaemonClient, type SessionState } from "../../src/tui/connection.js";
import { bootstrapDaemon } from "../../src/tui/daemon-bootstrap.js";
import * as Bootstrap from "../../src/tui/daemon-bootstrap.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import { rememberMemory } from "../../src/tui/inventory-commands.js";
import { useDaemon } from "../../src/tui/useDaemon.js";
import type { DaemonHook, TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { fakeStdin, StandardTarget } from "./streams.js";

const { ensure } = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<string>>() }));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: ensure }));
const external = vi.hoisted(() => ({
  endpoints: new Set<string>(),
  failures: [] as Error[],
  deny: (): never => {
    const error = new Error("Unexpected external IO in bootstrap fixture");
    external.failures.push(error);
    throw error;
  },
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return {
    ...actual,
    createConnection: (endpoint: unknown) => {
      if (typeof endpoint !== "string" || !external.endpoints.has(endpoint)) return external.deny();
      const socket = actual.createConnection(endpoint);
      observeSocket(socket);
      return socket;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
interface Rpc {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
const clients: TuiDaemonClient[] = [];
const sockets = new Map<Socket, { closed: boolean; original: Promise<void> }>();
const streams = new Map<Readable | Writable, { closed: boolean; original: Promise<void> }>();
const servers: Server[] = [];
const apps = new Map<Instance, { unmounted: boolean; original: Promise<unknown> }>();
const owners: { alive: boolean }[] = [];
const disconnected = new Set<TuiDaemonClient>();
const serverCloses = new Map<Server, Promise<void>>();
const operations: {
  original: Promise<unknown>;
  kind: string;
  outcome?: PromiseSettledResult<unknown>;
}[] = [];
const gates: { original: Promise<string>; release(): void }[] = [];
let retained: AggregateError | undefined;
const originalConnect = TuiDaemonClient.prototype.connect;
const originalCall = TuiDaemonClient.prototype.call;
const originalDisconnect = TuiDaemonClient.prototype.disconnect;
const originalBootstrap = bootstrapDaemon;

function own<T>(original: Promise<T>, kind: string): Promise<T> {
  const operation: (typeof operations)[number] = { original, kind };
  operations.push(operation);
  void original.then(
    (value) => {
      operation.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      operation.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function observeClose(stream: Readable | Writable) {
  const state = { closed: stream.closed };
  const original = new Promise<void>((done) => {
    stream.once("close", () => {
      state.closed = stream.closed;
      done();
    });
  });
  return {
    get closed() {
      return state.closed;
    },
    original,
  };
}
function observeSocket(socket: Socket): void {
  if (!sockets.has(socket)) sockets.set(socket, observeClose(socket));
}
function stream<T extends Readable | Writable>(value: T): T {
  streams.set(value, observeClose(value));
  return value;
}
function ownApp(app: Instance): void {
  apps.set(app, { unmounted: false, original: own(app.waitUntilExit(), "app-exit") });
}
async function closeApp(app: Instance): Promise<void> {
  const owner = apps.get(app);
  if (owner === undefined) throw new Error("Original Ink owner missing");
  if (!owner.unmounted) {
    owner.unmounted = true;
    app.unmount();
  }
  await owner.original;
}
function startupGate() {
  let finish!: (value: string) => void;
  const original = new Promise<string>((resolve) => {
    finish = resolve;
  });
  gates.push({ original, release: () => finish("failed") });
  return { original, finish };
}
function write(peer: Socket, frame: string): void {
  let done!: () => void, fail!: (error: unknown) => void;
  const original = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  own(original, "peer-write");
  try {
    peer.write(frame, (error) => (error ? fail(error) : done()));
  } catch (error) {
    fail(error);
  }
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(
    clients.length +
      sockets.size +
      streams.size +
      servers.length +
      apps.size +
      operations.length +
      owners.length +
      gates.length +
      disconnected.size +
      serverCloses.size,
  ).toBe(0);
  expect(external.failures).toHaveLength(0);
  vi.stubGlobal("fetch", external.deny);
  vi.spyOn(Bootstrap, "bootstrapDaemon").mockImplementation((options) =>
    own(originalBootstrap(options), "bootstrap"),
  );
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    if (!clients.includes(this)) clients.push(this);
    return own(originalConnect.call(this), "connect");
  });
  vi.spyOn(TuiDaemonClient.prototype, "call").mockImplementation(function <T>(
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["call"]>
  ): Promise<T> {
    return own(originalCall.apply(this, args) as Promise<T>, "rpc");
  });
  vi.spyOn(TuiDaemonClient.prototype, "disconnect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    disconnected.add(this);
    originalDisconnect.call(this);
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) owner.alive = false;
  for (const app of apps.keys()) {
    try {
      await closeApp(app);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const client of clients) {
    try {
      if (!disconnected.has(client)) client.disconnect();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const gate of gates) gate.release();
  await Promise.all(gates.map((gate) => gate.original));
  await Promise.allSettled(operations.map(({ original }) => original));
  for (const socket of sockets.keys()) {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.all([...sockets.values()].map(({ original }) => original));
  for (const server of servers) {
    let closing = serverCloses.get(server);
    if (closing === undefined) {
      closing = new Promise<void>((done, reject) => {
        try {
          server.close((error) => (error ? reject(error) : done()));
        } catch (error) {
          reject(error);
        }
      });
      serverCloses.set(server, closing);
    }
    try {
      await closing;
      if (server.listening) throw new Error("Original server still listening");
    } catch (error) {
      failures.push(error);
    }
  }
  for (const value of streams.keys()) {
    try {
      if (!value.destroyed) value.destroy();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.all([...streams.values()].map(({ original }) => original));
  for (const [value, state] of [...sockets, ...streams])
    if (!state.closed || !value.closed || !value.destroyed)
      failures.push(new Error("Original stream close unconfirmed"));
  for (const operation of operations) {
    if (operation.outcome === undefined)
      failures.push(new Error(`Original ${operation.kind} unsettled`));
    else if (
      operation.outcome.status === "rejected" &&
      ["bootstrap", "app-exit", "peer-write"].includes(operation.kind)
    )
      failures.push(operation.outcome.reason);
  }
  failures.push(...external.failures);
  if (failures.length) {
    retained = new AggregateError(failures, "Bootstrap fixture retains original owners");
    throw retained;
  }
  clients.length = 0;
  sockets.clear();
  streams.clear();
  servers.length = 0;
  apps.clear();
  owners.length = 0;
  operations.length = 0;
  gates.length = 0;
  disconnected.clear();
  serverCloses.clear();
  external.endpoints.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  ensure.mockReset();
});
function reply(peer: Socket, rpc: Rpc, result: unknown, code?: number): void {
  if (rpc.method === "model/list" && code === undefined)
    result = modelListFixture(result, rpc.params);
  write(
    peer,
    JSON.stringify({
      jsonrpc: "2.0",
      id: rpc.id,
      ...(code === undefined ? { result } : { error: { code, message: result } }),
    }) + "\n",
  );
}
async function fixture(
  hold?: string,
  feedback?: {
    fail?: string;
    code?: number;
    emptyModels?: boolean;
    zeroResume?: boolean;
    approvalUnavailable?: boolean;
  },
) {
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c08b-"));
  const paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  external.endpoints.add(paths.endpoint);
  const requests: { peer: Socket; rpc: Rpc }[] = [];
  const server = createServer((peer) => {
    observeSocket(peer);
    const decoder = new JsonLineDecoder();
    peer.on("data", (bytes: Buffer) => {
      for (const frame of decoder.push(bytes)) {
        const rpc = JSON.parse(frame) as Rpc;
        requests.push({ peer, rpc });
        if (
          rpc.method === "daemon/initialize" &&
          rpc.params.protocolVersion !== MEMORY_PROTOCOL_VERSION
        ) {
          reply(peer, rpc, "Unsupported protocol version", -32001);
          continue;
        }
        if (rpc.method === "approval/subscribe" && feedback?.approvalUnavailable === true) {
          reply(peer, rpc, "Unsupported optional capability", -32601);
          continue;
        }
        if (rpc.method === hold) continue;
        if (rpc.method === feedback?.fail) {
          reply(peer, rpc, "fixture fault", feedback.code ?? -32000);
          continue;
        }
        const result: unknown =
          rpc.method === "daemon/initialize"
            ? {
                protocolVersion: MEMORY_PROTOCOL_VERSION,
                serverVersion: "0.0.1",
                instanceId: root,
                capabilities: ["bus/subscribe", "session/resume", "session/resume-cwd"],
              }
            : rpc.method === "bus/subscribe"
              ? { lastSeq: 0 }
              : rpc.method === "model/list"
                ? {
                    models:
                      feedback?.emptyModels === true
                        ? []
                        : [{ alias: "fixture-model", isDefault: true }],
                  }
                : rpc.method === "session/start"
                  ? { sessionId: root }
                  : rpc.method === "session/send"
                    ? { reply: "fixture reply" }
                    : rpc.method === "session/resume" && feedback?.zeroResume === true
                      ? { sessionId: "resumed", restored: 0, preview: [] }
                      : rpc.method === "swarm/snapshot"
                        ? { ants: [], tasks: [], pheromones: [], seq: 0 }
                        : { subscribed: true, fromSeq: rpc.params.fromSeq ?? 1, replay: [] };
        reply(peer, rpc, result);
      }
    });
  });
  servers.push(server);
  server.listen(paths.endpoint);
  await once(server, "listening");
  return { endpoint: paths.endpoint, root, requests };
}
function bootstrap(client: TuiDaemonClient, continueLast = false, initialMode?: string) {
  const updates: Partial<SessionState>[] = [];
  const events: TuiDaemonEvent[] = [];
  const owner = { alive: true, sessionId: undefined as string | undefined };
  owners.push(owner);
  const done = bootstrapDaemon({
    client,
    continueLast,
    // Required callback for this legacy RPC fixture only; NEW S6 D loads actual useDaemonSessions.
    initializeSession: async () => {
      if (!owner.alive) throw new Error("obsolete fixture owner");
      const restored = continueLast ? await client.sessionResume() : undefined;
      const session = restored ?? (await client.sessionStart(process.cwd()));
      if (!owner.alive) throw new Error("obsolete fixture owner");
      owner.sessionId = session.sessionId;
      updates.push({ sessionId: session.sessionId });
      if (restored !== undefined)
        events.push({
          kind: "session-restored",
          sessionId: session.sessionId,
          restored: restored.restored,
          preview: restored.preview,
        });
      if (initialMode !== undefined) {
        await client.modeSet(initialMode, session.sessionId);
        if (!owner.alive) throw new Error("obsolete fixture owner");
        updates.push({ permissionMode: initialMode });
      }
      try {
        await client.swarmSubscribe();
        if (!owner.alive) throw new Error("obsolete fixture owner");
      } catch (error) {
        if (!owner.alive) throw error;
        if (!(error instanceof Error && "code" in error && error.code === -32601))
          events.push({
            kind: "system",
            text: "蚁群订阅失败：" + (error instanceof Error ? error.message : "未知错误"),
          });
      }
      return { client, sessionId: session.sessionId };
    },
    updateState: (state) => {
      updates.push(state);
      if ("sessionId" in state) owner.sessionId = state.sessionId;
    },
    emit: (event) => events.push(event),
    getSessionId: () => owner.sessionId,
    isCurrent: () => owner.alive,
  });
  return { owner, updates, events, done };
}

it.each(["model/list", "session/start"])(
  "ignores late %s success and stops the stale chain",
  async (method) => {
    const f = await fixture(method);
    const client = new TuiDaemonClient(f.endpoint);
    clients.push(client);
    const run = bootstrap(client);
    await vi.waitFor(() => expect(f.requests.some(({ rpc }) => rpc.method === method)).toBe(true));
    const held = f.requests.find(({ rpc }) => rpc.method === method);
    if (!held) throw new Error("held fixture request missing");
    const before = [...run.updates];
    run.owner.alive = false;
    reply(
      held.peer,
      held.rpc,
      method === "model/list"
        ? { models: [{ alias: "stale-model", isDefault: true }] }
        : { sessionId: "stale-session" },
    );
    await run.done;
    expect(run.updates).toEqual(before);
    expect(run.events).toEqual([]);
    if (method === "model/list")
      expect(f.requests.some(({ rpc }) => rpc.method === "session/start")).toBe(false);
  },
);

it("does not start a daemon after an obsolete connect failure", async () => {
  const client = new TuiDaemonClient("unused-fixture-endpoint");
  clients.push(client);
  vi.spyOn(client, "connect").mockRejectedValue(new Error("fixture connect failed"));
  ensure.mockResolvedValue("failed");
  const run = bootstrap(client);
  run.owner.alive = false;
  await run.done;
  expect(ensure).not.toHaveBeenCalled();
  expect(run.updates).toEqual([]);
  expect(run.events).toEqual([]);
});

it("does not reconnect or emit after a late daemon-start result", async () => {
  const client = new TuiDaemonClient("unused-fixture-endpoint");
  clients.push(client);
  const connect = vi
    .spyOn(client, "connect")
    .mockRejectedValue(new Error("fixture connect failed"));
  let finish!: (value: string) => void;
  ensure.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const run = bootstrap(client);
  await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
  run.owner.alive = false;
  finish("spawned");
  await run.done;
  expect(connect).toHaveBeenCalledOnce();
  expect(run.updates).toEqual([]);
  expect(run.events).toEqual([{ kind: "system", text: "正在启动后台服务…" }]);
});

it.each(["failed", "spawned", "existing"])(
  "startup feedback is visible while waiting (%s)",
  async (outcome) => {
    const f = await fixture();
    const client = new TuiDaemonClient(f.endpoint);
    clients.push(client);
    const connect = vi
      .spyOn(client, "connect")
      .mockImplementationOnce(() =>
        own(Promise.reject(new Error("fake-private-connect")), "connect"),
      );
    const starting = startupGate();
    ensure.mockImplementation(() => starting.original);
    const run = bootstrap(client);
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    expect(run.events).toEqual([{ kind: "system", text: "正在启动后台服务…" }]);
    expect(run.updates.some((state) => state.busy === true)).toBe(false);
    function frame(): string {
      const props: ScreenProps = {
        layout: computeLayout({ columns: 80, rows: 24, hasMessages: false, hasNotes: true }),
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "fixture",
        version: "fixture",
        probe: { status: "fail" },
        daemon: {
          status: run.updates.some((state) => state.status === "disconnected")
            ? "disconnected"
            : "connecting",
          model: undefined,
          sessionId: undefined,
          permissionMode: "confirm",
          busy: false,
          phase: undefined,
          contextRatio: undefined,
          reconnectAttempt: 0,
          elapsedMs: 0,
        },
        messages: run.events.flatMap((event, id) =>
          event.kind === "system" ? [{ id, text: event.text, at: new Date(0) }] : [],
        ),
        messageScroll: 0,
        draftLines: [{ text: "草稿保留" }],
        cursorVisual: { row: 0, column: 8 },
        approval: undefined,
        mentionPanel: undefined,
        pasteMode: false,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        compactCount: undefined,
        contextData: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
      };
      const model = fitScreenModel(props);
      expect(model.lines.length).toBeLessThanOrEqual(23);
      expect(
        model.lines.every((line) => stringWidth(line.map((part) => part.text).join("")) <= 79),
      ).toBe(true);
      const output = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns: 80,
      });
      expect(output).toContain("codant");
      expect(output).toContain("草稿保留");
      return output;
    }
    if (outcome === "failed") expect(frame()).toMatchSnapshot("startup pending");
    starting.finish(outcome);
    await run.done;
    if (outcome === "failed") {
      expect(connect).toHaveBeenCalledOnce();
      expect(run.owner.sessionId).toBeUndefined();
      expect(run.events.at(-1)).toEqual({
        kind: "system",
        text: "后台服务启动未确认：本次后台启动尚未确认；可稍后运行 codant ping 查看状态，或用 codant logs list --offline 查看日志。",
      });
      expect(frame()).toMatchSnapshot("startup failed with recovery");
      expect(frame()).toContain("codant ping");
      expect(frame()).not.toContain("fake-private-connect");
    } else {
      expect(connect).toHaveBeenCalledTimes(2);
      expect(run.owner.sessionId).toBe(f.root);
      expect(
        run.events.some((event) => event.kind === "system" && event.text.includes("已自动启动")),
      ).toBe(outcome === "spawned");
    }
  },
);

it("isolates actual hook cleanup and late callbacks while the new owner remains usable", async () => {
  const old = await fixture("session/start");
  const current = await fixture();
  const actualConnect = originalConnect;
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    clients.push(this);
    return own(actualConnect.call(this), "connect");
  });
  ensure.mockResolvedValue("failed");
  const events: TuiDaemonEvent[] = [];
  let hook!: DaemonHook;
  function Probe({ endpoint }: { endpoint: string }) {
    hook = useDaemon((event) => events.push(event), endpoint);
    return createElement(
      Text,
      {},
      [
        `connection ${hook.state.status}`,
        `model ${hook.state.model ?? "pending"}`,
        `session ${hook.state.sessionId === current.root ? "current" : "pending"}`,
        `phase ${hook.state.phase ?? "idle"}`,
      ].join("\n"),
    );
  }
  const input = stream(fakeStdin());
  const output = stream(new StandardTarget(80, 24));
  const errors = stream(new StandardTarget(80, 24));
  const app = render(createElement(Probe, { endpoint: old.endpoint }), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  ownApp(app);
  try {
    await vi.waitFor(() =>
      expect(old.requests.some(({ rpc }) => rpc.method === "session/start")).toBe(true),
    );
    const oldClient = clients[0];
    if (!oldClient) throw new Error("old fixture client missing");
    const lateState = oldClient.listeners("stateChange")[0];
    const lateEvent = oldClient.listeners("sessionEvent")[0];
    if (!lateState || !lateEvent) throw new Error("old hook callbacks missing");
    const oldDelta = {
      sessionId: "old",
      turnId: "old-turn",
      seq: 1,
      type: "model/text-delta",
      at: 1,
      delta: "OLD",
    };
    lateEvent(oldDelta);
    app.rerender(createElement(Probe, { endpoint: current.endpoint }));
    await vi.waitFor(() => expect(hook.state.sessionId).toBe(current.root));
    const settled = { ...hook.state };
    lateState("disconnected");
    lateEvent({ ...oldDelta, seq: 2, delta: "LATE" });
    const peer = current.requests[0]?.peer;
    if (!peer) throw new Error("current fixture peer missing");
    write(
      peer,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/event",
        params: {
          sessionId: current.root,
          turnId: "current-initial",
          seq: 2,
          type: "turn/completed",
          at: 2,
          reply: "ready",
        },
      }) + "\n",
    );
    await vi.waitFor(() => expect(hook.state.busy).toBe(false));
    expect(hook.state.status).toBe(settled.status);
    expect(hook.state.model).toBe(settled.model);
    expect(hook.state.sessionId).toBe(settled.sessionId);
    expect(events.some((event) => "text" in event && /OLD|LATE/.test(event.text))).toBe(false);
    await hook.submit("safe question");
    expect(
      current.requests.find(({ rpc }) => rpc.method === "session/send")?.rpc.params.sessionId,
    ).toBe(current.root);
    write(
      peer,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/event",
        params: {
          sessionId: current.root,
          turnId: "current-turn",
          seq: 3,
          type: "model/text-delta",
          at: 2,
          delta: "CURRENT",
        },
      }) + "\n",
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: "assistant-delta",
        turnId: "current-turn",
        text: "CURRENT",
      }),
    );
    expect(events.some((event) => "text" in event && /OLD|LATE/.test(event.text))).toBe(false);
    expect(hook.state.status).toBe("connected");
    expect(ensure).not.toHaveBeenCalled();
    await closeApp(app);
    expect(output.bytes).toMatchInlineSnapshot(`
      "connection connected
      model pending
      session current
      phase 正在回复…
      "
    `);
    expect(errors.bytes).toBe("");
  } finally {
    input.destroy();
    output.destroy();
    errors.destroy();
  }
});

it.each(["session/start", "session/resume"])(
  "bootstrap feedback reports %s failure without replacing the session",
  async (method) => {
    const f = await fixture(undefined, { fail: method }),
      client = new TuiDaemonClient(f.endpoint);
    clients.push(client);
    const run = bootstrap(client, method === "session/resume", "auto");
    await run.done;
    expect(client.connected).toBe(true);
    expect(run.updates.some((state) => state.status === "disconnected")).toBe(false);
    expect(run.owner.sessionId).toBeUndefined();
    expect(run.events).toContainEqual({
      kind: "system",
      text: `${method === "session/start" ? "创建会话" : "恢复会话"}失败${method === "session/resume" ? "，尚未恢复会话" : ""}：(-32000): fixture fault`,
    });
    expect(
      run.events.some(
        (event) => event.kind === "session-restored" || event.kind === "session-cleared",
      ),
    ).toBe(false);
    expect(f.requests.some(({ rpc }) => rpc.method === "mode/set")).toBe(false);
    expect(f.requests.filter(({ rpc }) => rpc.method === "session/start")).toHaveLength(
      method === "session/start" ? 1 : 0,
    );
    expect(ensure).not.toHaveBeenCalled();
  },
);
it.each([false, true])(
  "bootstrap feedback adopts zero-history success (continue=%s)",
  async (continuing) => {
    const f = await fixture(undefined, { zeroResume: true, emptyModels: true }),
      client = new TuiDaemonClient(f.endpoint);
    clients.push(client);
    const run = bootstrap(client, continuing);
    await run.done;
    expect(run.owner.sessionId).toBe(continuing ? "resumed" : f.root);
    expect(f.requests.filter(({ rpc }) => rpc.method === "session/start")).toHaveLength(
      continuing ? 0 : 1,
    );
    expect(run.updates).toContainEqual(expect.objectContaining({ model: "未配置" }));
    if (continuing)
      expect(run.events).toContainEqual({
        kind: "session-restored",
        sessionId: "resumed",
        restored: 0,
        preview: [],
      });
    expect(ensure).not.toHaveBeenCalled();
  },
);
it.each([-32601, -32000])(
  "bootstrap feedback distinguishes optional swarm error %s",
  async (code) => {
    const f = await fixture(undefined, { fail: "swarm/subscribe", code }),
      client = new TuiDaemonClient(f.endpoint);
    clients.push(client);
    const run = bootstrap(client);
    await run.done;
    expect(run.owner.sessionId).toBe(f.root);
    const modelNotice = {
      kind: "system",
      text: "模型 fixture-model：配置为无需密钥；来源未记录，图片未声明，能力未实测；默认预算8192 tokens，服务窗口未验证",
    };
    expect(run.events).toEqual(
      code === -32601
        ? [modelNotice]
        : [{ kind: "system", text: "蚁群订阅失败：(-32000): fixture fault" }, modelNotice],
    );
    expect(ensure).not.toHaveBeenCalled();
  },
);
it("bootstrap feedback does not override a pending RPC transport reconnect", async () => {
  const f = await fixture("model/list"),
    client = new TuiDaemonClient(f.endpoint);
  clients.push(client);
  const statuses: string[] = [];
  client.on("stateChange", (status: string) => statuses.push(status));
  const run = bootstrap(client);
  await vi.waitFor(() =>
    expect(f.requests.some(({ rpc }) => rpc.method === "model/list")).toBe(true),
  );
  const peer = f.requests.at(-1)?.peer;
  if (!peer) throw new Error("pending fixture peer missing");
  peer.destroy();
  await run.done;
  expect(statuses).toContain("reconnecting");
  expect(run.updates.some((state) => state.status !== undefined)).toBe(false);
  expect(f.requests.some(({ rpc }) => rpc.method === "session/start")).toBe(false);
  expect(ensure).not.toHaveBeenCalled();
});
it("bootstrap feedback renders model-read failure without inventing an empty model or session", async () => {
  const f = await fixture(undefined, { fail: "model/list" });
  const actualConnect = originalConnect;
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    clients.push(this);
    return own(actualConnect.call(this), "connect");
  });
  let hook!: DaemonHook,
    notice = "";
  function Probe() {
    const [message, setMessage] = useState("");
    hook = useDaemon((event) => {
      if (event.kind === "system") {
        notice = event.text;
        setMessage(event.text);
      }
    }, f.endpoint);
    return createElement(
      Text,
      {},
      `connection ${hook.state.status}\nmodel ${hook.state.model ?? "pending"}\nsession ${hook.state.sessionId ?? "pending"}\n${message}`,
    );
  }
  const input = stream(fakeStdin()),
    output = stream(new StandardTarget(100, 24)),
    errors = stream(new StandardTarget(100, 24));
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  ownApp(app);
  try {
    await vi.waitFor(() => expect(notice).toContain("模型信息读取失败"));
    await vi.waitFor(() => expect(hook.state.model).toBe("读取失败"));
    expect(hook.state.status).toBe("connected");
    expect(hook.state.sessionId).toBeUndefined();
    expect(f.requests.some(({ rpc }) => rpc.method === "session/start")).toBe(false);
    await closeApp(app);
    expect(output.bytes).toMatchInlineSnapshot(`
      "connection connected
      model 读取失败
      session pending
      模型信息读取失败：(-32000): fixture fault
      "
    `);
    expect(errors.bytes).toBe("");
    expect(ensure).not.toHaveBeenCalled();
  } finally {
    input.destroy();
    output.destroy();
    errors.destroy();
  }
});

it("renders ASCII memory save receipts and keeps uncertain outcomes explicit", async () => {
  const f = await fixture("memory/save", { approvalUnavailable: true });
  let hook!: DaemonHook;
  let asciiMessages!: ReturnType<typeof useDaemonMessages>;
  let defaultMessages!: ReturnType<typeof useDaemonMessages>;
  function Probe() {
    asciiMessages = useDaemonMessages(true);
    defaultMessages = useDaemonMessages();
    hook = useDaemon((event) => {
      asciiMessages.onDaemonEvent(event);
      defaultMessages.onDaemonEvent(event);
    }, f.endpoint);
    return createElement(Text, {}, `connection ${hook.state.status}`);
  }
  const input = stream(fakeStdin());
  const output = stream(new StandardTarget(160, 24));
  const errors = stream(new StandardTarget(160, 24));
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  ownApp(app);
  try {
    await vi.waitFor(() => expect(hook.state.status).toBe("connected"));
    const save = vi.fn(hook.memorySave);
    await rememberMemory("--scope invalid", save, asciiMessages.addMessage, true);
    expect(save).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(asciiMessages.messages.at(-1)?.text).toBe(
        "Usage: /remember [--scope project|user] [--] <text to remember>",
      ),
    );

    const card = { id: "mem-961185fbddb93257dd829ba094028648", title: "目录\\note" };
    let expectedRequests = 0;
    for (const scope of ["project", "user"] as const) {
      const pendingSave = own(hook.memorySave("fixture", scope), "memory-save");
      expectedRequests += 1;
      await vi.waitFor(() =>
        expect(f.requests.filter(({ rpc }) => rpc.method === "memory/save")).toHaveLength(
          expectedRequests,
        ),
      );
      const pendingRequest = f.requests.findLast(({ rpc }) => rpc.method === "memory/save");
      if (!pendingRequest) throw new Error("Original memory save request missing");
      reply(pendingRequest.peer, pendingRequest.rpc, card);
      await pendingSave;
    }

    const saving = own(hook.memorySave("fixture", "user"), "memory-save");
    await vi.waitFor(() =>
      expect(f.requests.filter(({ rpc }) => rpc.method === "memory/save")).toHaveLength(3),
    );
    const request = f.requests.findLast(({ rpc }) => rpc.method === "memory/save");
    if (!request) throw new Error("Original memory save request missing");
    reply(
      request.peer,
      request.rpc,
      "Internal error: 记忆写入已关闭，请检查 /memory write on 与 daemon 的 CODANT_MEMORY=off",
      -32603,
    );
    await saving;
    await vi.waitFor(() =>
      expect(defaultMessages.messages.at(-1)?.text).toBe(
        "保存结果未确认：记忆写入已关闭，请检查 /memory write on 与 daemon 的 CODANT_MEMORY=off；请在 /memory user 核实后再决定是否重试",
      ),
    );
    expect(defaultMessages.messages.map(({ text }) => text)).toContain(
      `已记住（当前项目）：${card.id} · ${card.title}`,
    );
    const model = fitScreenModel({
      layout: computeLayout({ columns: 160, rows: 24, hasMessages: true }),
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: "fixture",
      version: "fixture",
      probe: { status: "ok" },
      approval: undefined,
      messages: asciiMessages.messages,
      messageScroll: 0,
      draftLines: [{ text: "" }],
      cursorVisual: { row: 0, column: 0 },
      mentionPanel: undefined,
      pasteMode: false,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      compactCount: undefined,
      contextData: undefined,
      memoryOpen: false,
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      swarm: undefined,
      exitConfirm: false,
      screenReader: false,
    });
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 160,
    });
    expect(frame).not.toContain("Internal error");
    expect(frame).not.toContain("-32603");
    expect(
      frame
        .split("\n")
        .filter((line) => /Saved to |Memory save result unconfirmed/u.test(line))
        .map((line) => line.trimEnd()),
    ).toMatchInlineSnapshot(`
        [
          "- Saved to the current project. ID: mem-961185fbddb93257dd829ba094028648 | Escaped title: \\u76ee\\u5f55\\\\note",
          "- Saved to user memory (across projects). ID: mem-961185fbddb93257dd829ba094028648 | Escaped title: \\u76ee\\u5f55\\\\note",
          "- Memory save result unconfirmed. Check /memory user before retrying. Memory writes are disabled. Check /memory write on and CODANT_MEMORY=off.",
        ]
      `);
  } finally {
    await closeApp(app);
    input.destroy();
    output.destroy();
    errors.destroy();
  }
});
