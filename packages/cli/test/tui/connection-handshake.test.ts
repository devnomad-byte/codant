import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createConnection, createServer, type Socket, type Server } from "node:net";
import type * as Net from "node:net";
import { createElement } from "react";
import { renderToString } from "ink";
import { daemonPaths } from "@codant/api/client";
import { JsonLineDecoder } from "@codant/api/framing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TuiDaemonClient, type SessionState } from "../../src/tui/connection.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

const external = vi.hoisted(() => ({
  endpoints: new Set<string>(),
  failures: [] as unknown[],
  deny: (): never => {
    const error = new Error("Unexpected external IO in CLI handshake fixture");
    external.failures.push(error);
    throw error;
  },
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return {
    ...actual,
    createConnection: vi.fn((endpoint: unknown) => {
      if (typeof endpoint !== "string" || !external.endpoints.has(endpoint)) return external.deny();
      const socket = actual.createConnection(endpoint);
      observeSocket(socket);
      return socket;
    }),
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
interface Options {
  instance: string;
  version?: "0.1" | "0.2" | "0.4";
  initError?: number;
  init?: unknown;
  sub?: unknown;
  fail?: number;
  hold?: string;
}
const initializeVersions = [...Array<string>(64).fill("0.14"), "0.13", "0.12", "0.11"];
const clients: TuiDaemonClient[] = [];
const sockets: Socket[] = [];
const servers: Server[] = [];
const socketCloses = new Map<Socket, { closed: boolean; original: Promise<void> }>();
const serverCloses = new Map<Server, Promise<void>>();
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
const disconnects = new Set<TuiDaemonClient>();
let retained: AggregateError | undefined;
let cleanupInProgress: Error | undefined;
const actualConnect = TuiDaemonClient.prototype.connect;
const actualCall = TuiDaemonClient.prototype.call;
const actualInitialize = TuiDaemonClient.prototype.initialize;
const actualSubscribe = TuiDaemonClient.prototype.busSubscribe;
const actualDisconnect = TuiDaemonClient.prototype.disconnect;
function own<T>(original: Promise<T>): Promise<T> {
  const operation: (typeof operations)[number] = { original };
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
function observeSocket(socket: Socket): void {
  if (socketCloses.has(socket)) return;
  const state = { closed: false, original: Promise.resolve() };
  state.original = new Promise<void>((done) => {
    const onClose = () => {
      if (!socket.closed) return;
      socket.off("close", onClose);
      state.closed = true;
      done();
    };
    socket.on("close", onClose);
  });
  socketCloses.set(socket, state);
}
beforeEach(() => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original handshake cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(
    clients.length + sockets.length + servers.length + socketCloses.size + operations.length,
  ).toBe(0);
  expect(external.failures).toHaveLength(0);
  vi.stubGlobal("fetch", external.deny);
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    return own(actualConnect.call(this));
  });
  vi.spyOn(TuiDaemonClient.prototype, "call").mockImplementation(function <T>(
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["call"]>
  ): Promise<T> {
    return own(actualCall.apply(this, args) as Promise<T>);
  });
  vi.spyOn(TuiDaemonClient.prototype, "initialize").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    return own(actualInitialize.call(this));
  });
  vi.spyOn(TuiDaemonClient.prototype, "busSubscribe").mockImplementation(function (
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["busSubscribe"]>
  ) {
    return own(actualSubscribe.apply(this, args));
  });
  vi.spyOn(TuiDaemonClient.prototype, "disconnect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    disconnects.add(this);
    try {
      actualDisconnect.call(this);
    } catch (error) {
      external.failures.push(error);
      throw error;
    }
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original handshake cleanup is still in progress");
  const failures: unknown[] = [];
  for (const client of clients) {
    if (disconnects.has(client)) continue;
    try {
      client.disconnect();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const socket of socketCloses.keys()) {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.allSettled(operations.map(({ original }) => original));
  await Promise.all([...socketCloses.values()].map(({ original }) => original));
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
      if (server.listening) throw new Error("Original handshake server is still listening");
    } catch (error) {
      failures.push(error);
    }
  }
  if (
    [...socketCloses].some(
      ([socket, state]) => !state.closed || !socket.closed || !socket.destroyed,
    )
  )
    failures.push(new Error("Original handshake socket close is not confirmed"));
  if (operations.some((operation) => operation.outcome === undefined))
    failures.push(new Error("Original handshake operation is not settled"));
  if (vi.isFakeTimers() && vi.getTimerCount() !== 0)
    failures.push(new Error("Original handshake client still owns a timer"));
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "CLI handshake fixture retains original owners");
    throw retained;
  }
  if (retained !== undefined) throw retained;
  clients.length = 0;
  sockets.length = 0;
  servers.length = 0;
  socketCloses.clear();
  serverCloses.clear();
  operations.length = 0;
  disconnects.clear();
  external.endpoints.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(createConnection).mockClear();
  cleanupInProgress = undefined;
});
const respond = (peer: Socket, rpc: Rpc, result: unknown): void => {
  peer.write(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }) + "\n");
};
async function fixture() {
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c08h-"));
  const paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  external.endpoints.add(paths.endpoint);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  const options: Options = { instance: "X" };
  const peers: Socket[] = [];
  const requests: { peer: Socket; rpc: Rpc }[] = [];
  const server = createServer((peer) => {
    observeSocket(peer);
    peers.push(peer);
    sockets.push(peer);
    let initialized = false;
    const decoder = new JsonLineDecoder();
    peer.on("data", (bytes: Buffer) => {
      for (const frame of decoder.push(bytes)) {
        const rpc = JSON.parse(frame) as Rpc;
        requests.push({ peer, rpc });
        if (rpc.method === "daemon/initialize") {
          if (
            options.initError !== undefined ||
            (options.init === undefined &&
              rpc.params.protocolVersion !== (options.version ?? "0.11"))
          ) {
            peer.write(
              JSON.stringify({
                id: rpc.id,
                error: { code: options.initError ?? -32001, message: "fixture version rejected" },
              }) + "\n",
            );
            server.emit("rpc", rpc);
            continue;
          }
          initialized = true;
          if (options.hold !== "initialize")
            respond(
              peer,
              rpc,
              options.init ?? {
                protocolVersion: options.version ?? "0.11",
                serverVersion: "0.0.1",
                instanceId: options.instance,
                capabilities:
                  options.version === "0.2"
                    ? ["bus/subscribe", "session/attach", "session/state"]
                    : ["bus/subscribe"],
              },
            );
        } else if (!initialized || (rpc.method === "bus/subscribe" && options.fail !== undefined)) {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: {
                code: initialized ? options.fail : -32002,
                message: "fixture rejected",
              },
            }) + "\n",
          );
        } else if (rpc.method === "bus/subscribe" && options.hold !== "subscribe") {
          respond(peer, rpc, options.sub ?? { lastSeq: 900 });
        } else if (rpc.method === "approval/subscribe") {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32601, message: "fixture unsupported" },
            }) + "\n",
          );
        } else if (rpc.method === "fixture/barrier") {
          respond(peer, rpc, {});
        }
        server.emit("rpc", rpc);
        server.emit(rpc.method, rpc);
      }
    });
  });
  servers.push(server);
  server.listen(paths.endpoint);
  await once(server, "listening");
  const client = new TuiDaemonClient(paths.endpoint);
  clients.push(client);
  const state = { status: "connecting" as SessionState["status"], attempt: 0 };
  client.on("stateChange", (status: SessionState["status"]) => {
    state.status = status;
  });
  client.on("reconnecting", (attempt: number) => {
    state.attempt = attempt;
  });
  const joined = once(server, "connection");
  await client.connect();
  await joined;
  const peer = peers[0];
  if (!peer) throw new Error("fixture peer missing");
  return { client, server, peer, peers, options, requests, state };
}
async function ready(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await f.client.initialize();
  await f.client.busSubscribe();
}
async function failedAttempt(f: Awaited<ReturnType<typeof fixture>>, delay: number): Promise<void> {
  const abort = new AbortController();
  const readyAgain = once(f.client, "reconnected", { signal: abort.signal }).then(
    () => "false-ready",
    () => "aborted",
  );
  const closed = once(f.server, "connection").then(async (args) => {
    const peer = args[0] as Socket;
    await once(peer, "close");
    return "closed";
  });
  await vi.advanceTimersByTimeAsync(delay);
  expect(await Promise.race([closed, readyAgain])).toBe("closed");
  abort.abort();
  await nextTurn();
}
function statusScreen(state: { status: SessionState["status"]; attempt: number }): string {
  const props: ScreenProps = {
    layout: computeLayout({ columns: 80, rows: 16, hasMessages: false }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "/fixture",
    version: "0.0.1",
    probe: { status: "probing" },
    daemon: {
      status: state.status,
      reconnectAttempt: state.attempt,
      model: "fixture/model",
      sessionId: undefined,
      permissionMode: "confirm",
      busy: false,
      phase: undefined,
      contextRatio: undefined,
      elapsedMs: 0,
    },
    approval: undefined,
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "draft" }],
    cursorVisual: { row: 0, column: 5 },
    pasteMode: false,
    mentionPanel: undefined,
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
    screenReader: true,
  };
  const rendered = renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    { columns: 80 },
  )
    .split("\n")
    .slice(0, 2)
    .join("\n");
  expect(rendered).toContain(
    {
      connecting: "正在连接 daemon",
      connected: "fixture/model",
      reconnecting: "daemon 重连中",
      disconnected: "daemon 已断开",
    }[state.status],
  );
  return rendered;
}
describe("TUI handshake and recovery", () => {
  it("is not ready until initialize and subscription acknowledge; renders confirmed state", async () => {
    const f = await fixture();
    expect(f.client.connected).toBe(false);
    expect(statusScreen(f.state)).toMatchSnapshot("connecting");
    await f.client.initialize();
    f.options.hold = "subscribe";
    const sent = once(f.server, "rpc");
    const subscribing = f.client.busSubscribe();
    await sent;
    expect(f.client.connected).toBe(false);
    const subscription = f.requests.at(-1);
    if (!subscription) throw new Error("fixture subscription missing");
    respond(f.peer, subscription.rpc, { lastSeq: 900 });
    await subscribing;
    expect(f.client.connected).toBe(true);
    expect(f.requests.at(-1)?.rpc.params).toEqual({});
    expect(f.client.lastSeq).toBe(0);
    expect(statusScreen(f.state)).toMatchSnapshot("ready");
  });
  it.each([
    {
      protocolVersion: "wrong",
      serverVersion: "0",
      instanceId: "X",
      capabilities: ["bus/subscribe"],
    },
    { protocolVersion: "0.1", serverVersion: "0", instanceId: "X", capabilities: [] },
  ])("rejects invalid initialization or missing required capability", async (init) => {
    const f = await fixture();
    f.options.init = init;
    await expect(f.client.initialize()).rejects.toThrow(/initialization failed/i);
    expect(f.client.connected).toBe(false);
    expect(f.requests.map(({ rpc }) => rpc.method)).toEqual(["daemon/initialize"]);
  });
  it("rejects an invalid subscription payload without becoming ready", async () => {
    const f = await fixture();
    await f.client.initialize();
    f.options.sub = {};
    await expect(f.client.busSubscribe()).rejects.toThrow(/subscription failed/i);
    expect(f.client.connected).toBe(false);
  });
  it.each(["X", "Y"])(
    "initializes a fresh socket, uses consumed cursor and never resends on %s",
    async (instance) => {
      const f = await fixture();
      await ready(f);
      const consumed = once(f.client, "busEvent");
      f.peer.write(JSON.stringify({ method: "bus/event", params: { seq: 7 } }) + "\n");
      await consumed;
      const sent = once(f.server, "rpc");
      const outcome = f.client
        .sessionSend("fixture-session", "safe question")
        .catch((error: unknown) => error);
      await sent;
      vi.useFakeTimers();
      f.options.instance = instance;
      const reconnect = once(f.client, "reconnecting");
      f.peer.destroy();
      await reconnect;
      expect(statusScreen(f.state)).toMatchSnapshot("reconnecting");
      const recovered = once(f.client, "reconnected");
      await vi.advanceTimersByTimeAsync(0);
      await recovered;
      expect(await outcome).toBeInstanceOf(Error);
      expect(f.requests.filter(({ rpc }) => rpc.method === "session/send")).toHaveLength(1);
      expect(
        f.requests.filter(({ peer }) => peer === f.peers[1]).map(({ rpc }) => rpc.method),
      ).toEqual([...initializeVersions.map(() => "daemon/initialize"), "bus/subscribe"]);
      expect(f.requests.at(-1)?.rpc.params).toEqual({ fromSeq: instance === "X" ? 8 : 1 });
      expect(f.client.lastSeq).toBe(instance === "X" ? 7 : 0);
      expect(f.client.reconnectAttempt).toBe(0);
    },
  );
  it("keeps last-ready identity across a failed candidate before successful recovery", async () => {
    const f = await fixture();
    await ready(f);
    vi.useFakeTimers();
    f.options.instance = "Y";
    f.options.fail = -32012;
    const reconnect = once(f.client, "reconnecting");
    f.peer.destroy();
    await reconnect;
    await failedAttempt(f, 0);
    expect(f.client.connected).toBe(false);
    delete f.options.fail;
    const recovered = once(f.client, "reconnected");
    await vi.advanceTimersByTimeAsync(1000);
    expect((await recovered)[0]).toEqual({ previousInstanceId: "X", instanceId: "Y" });
    expect(f.requests.at(-1)?.rpc.params).toEqual({ fromSeq: 1 });
  });
  it("stops after five cursor-too-old failures without skipping to the server watermark", async () => {
    const f = await fixture();
    await ready(f);
    vi.useFakeTimers();
    f.options.instance = "Y";
    f.options.fail = -32013;
    const reconnect = once(f.client, "reconnecting");
    f.peer.destroy();
    await reconnect;
    for (const delay of [0, 1000, 2000, 4000, 8000]) {
      await failedAttempt(f, delay);
    }
    expect(f.peers).toHaveLength(6);
    expect(f.state.status).toBe("disconnected");
    expect(f.client.connected).toBe(false);
    expect(f.client.lastSeq).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(
      f.requests
        .filter(({ rpc }) => rpc.method === "bus/subscribe")
        .slice(1)
        .every(({ rpc }) => rpc.params.fromSeq === 1),
    ).toBe(true);
    expect(statusScreen(f.state)).toMatchSnapshot("disconnected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.peers).toHaveLength(6);
  });
  it("does not adopt a late held handshake after explicit close", async () => {
    const f = await fixture();
    f.options.hold = "initialize";
    const sent = once(f.server, "rpc");
    const outcome = f.client.initialize().catch((error: unknown) => error);
    await sent;
    f.client.disconnect();
    await nextTurn();
    expect(await outcome).toBeInstanceOf(Error);
    expect(f.client.connected).toBe(false);
    expect(f.state.status).not.toBe("connected");
  });
  it("retains candidate bus events until acknowledgement and discards them on failure", async () => {
    const f = await fixture();
    await ready(f);
    const consumed = once(f.client, "busEvent");
    f.peer.write(JSON.stringify({ method: "bus/event", params: { seq: 7 } }) + "\n");
    await consumed;
    vi.useFakeTimers();
    f.options.instance = "Y";
    f.options.hold = "subscribe";
    const sent = once(f.server, "bus/subscribe");
    const reconnect = once(f.client, "reconnecting");
    f.peer.destroy();
    await reconnect;
    await vi.advanceTimersByTimeAsync(0);
    const [rpc] = (await sent) as [Rpc];
    const candidate = f.peers[1];
    if (!candidate) throw new Error("fixture candidate missing");
    const delivered = vi.fn();
    f.client.on("busEvent", delivered);
    candidate.write(JSON.stringify({ method: "bus/event", params: { seq: 99 } }) + "\n");
    await f.client.call("fixture/barrier", {});
    f.client.busPump.flush();
    expect(delivered).not.toHaveBeenCalled();
    expect(f.client.lastSeq).toBe(7);
    expect(f.client.busPump.backlog).toBe(1);
    const closed = once(candidate, "close");
    candidate.write(
      JSON.stringify({ id: rpc.id, error: { code: -32013, message: "fixture expired" } }) + "\n",
    );
    await closed;
    expect(f.client.connected).toBe(false);
    expect(f.client.lastSeq).toBe(7);
    expect(f.client.busPump.backlog).toBe(0);
  });
  it("does not let an old recovery await or finally disturb a fresh unready owner", async () => {
    const f = await fixture();
    await ready(f);
    vi.useFakeTimers();
    const initialize = f.client.initialize.bind(f.client);
    vi.spyOn(f.client, "initialize").mockImplementationOnce(async () => {
      await initialize();
      const candidate = f.peers[1];
      if (!candidate) throw new Error("fixture candidate missing");
      const lost = once(f.client, "stateChange");
      candidate.destroy();
      await lost;
      await f.client.connect();
      f.server.emit("swapped");
    });
    const retry = vi.fn();
    f.client.on("reconnecting", retry);
    const swapped = once(f.server, "swapped");
    f.peer.destroy();
    await once(f.client, "reconnecting");
    await vi.advanceTimersByTimeAsync(0);
    await swapped;
    await nextTurn();
    expect(f.client.connected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(retry).toHaveBeenCalledTimes(1);
    await f.client.initialize();
    await f.client.busSubscribe();
    expect(f.client.connected).toBe(true);
    expect(
      f.requests.filter(({ peer }) => peer === f.peers[2]).map(({ rpc }) => rpc.method),
    ).toEqual([...initializeVersions.map(() => "daemon/initialize"), "bus/subscribe"]);
  });
});

describe("activity handshake", () => {
  it.each(["0.2", "0.1", undefined] as const)(
    "negotiates %s without restarting its socket",
    async (version) => {
      const f = await fixture();
      if (version) f.options.version = version;
      await ready(f);
      expect(f.client.supportsSessionAttachment).toBe(version === "0.2");
      expect(
        f.requests
          .filter(({ rpc }) => rpc.method === "daemon/initialize")
          .map(({ rpc }) => rpc.params.protocolVersion),
      ).toEqual([
        ...initializeVersions,
        ...(version === "0.1"
          ? ["0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2", "0.1"]
          : version === "0.2"
            ? ["0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2"]
            : []),
      ]);
      expect(f.peers).toHaveLength(1);
    },
  );
  it.each([-32022, "mixed"])(
    "does not downgrade other errors or mixed capabilities: %s",
    async (failure) => {
      const f = await fixture();
      if (typeof failure === "number") f.options.initError = failure;
      else
        f.options.init = {
          protocolVersion: "0.1",
          serverVersion: "0",
          instanceId: "X",
          capabilities: ["bus/subscribe", "session/attach"],
        };
      await expect(f.client.initialize()).rejects.toThrow("initialization failed");
      expect(f.requests.map(({ rpc }) => rpc.params.protocolVersion)).toEqual(["0.14"]);
      expect(f.client.connected).toBe(false);
    },
  );
  it("commits typed attach before later frames and rejects a foreign acknowledgement", async () => {
    const f = await fixture();
    f.options.init = {
      protocolVersion: "0.14",
      serverVersion: "fixture",
      instanceId: "X",
      permissionCeiling: { version: 1 },
      searchStatusEvents: 1,
      capabilities: [
        "bus/subscribe",
        "session/attach",
        "session/state",
        "model/capacity",
        "model/capacityProbe",
        "model/capacityProbeStatus",
        "model/capacityChanged",
        "model/setup",
        "session/modelQuery",
        "session/modelSelect",
        "session/modelTarget",
        "session/modelChanged",
      ],
    };
    await ready(f);
    const order: string[] = [];
    f.client.on("sessionState", (state: { status: string }) => order.push(`state:${state.status}`));
    f.client.on("sessionEvent", () => order.push("turn"));
    f.client.on("capacityChanged", (notice: unknown) => {
      order.push(`capacity:${f.client.capacity.changed(notice)}`);
    });
    const requested = once(f.server, "session/attach");
    const attaching = f.client.sessionAttach("S", (state) => order.push(`ack:${state.status}`));
    const [rpc] = (await requested) as [Rpc];
    const state = { sessionId: "S", status: "busy", mode: "plan" };
    f.peer.write(
      [
        { id: rpc.id, result: { ...state, status: "idle" } },
        {
          jsonrpc: "2.0",
          method: "model/capacityChanged",
          params: {
            instanceId: "X",
            seq: "7",
            activity: { sessionId: "S", phase: "queued", untilAt: null },
          },
        },
        { method: "session/state", params: state },
        {
          method: "session/event",
          params: { sessionId: "S", turnId: "T", seq: 1, at: 1, type: "turn/started" },
        },
      ]
        .map((frame) => JSON.stringify(frame) + "\n")
        .join(""),
    );
    expect(await attaching).toEqual({ ...state, status: "idle" });
    await f.client.call("fixture/barrier", {});
    expect(order).toEqual(["ack:idle", "capacity:7", "state:busy", "turn"]);
    const next = once(f.server, "session/attach");
    const accepted = vi.fn();
    const invalid = f.client.sessionAttach("S", accepted);
    const rejected = expect(invalid).rejects.toThrow("invalid session attachment");
    const [foreign] = (await next) as [Rpc];
    const closed = once(f.peer, "close");
    respond(f.peer, foreign, { ...state, sessionId: "OTHER" });
    await rejected;
    expect(accepted).not.toHaveBeenCalled();
    expect(f.client.connected).toBe(false);
    await closed;
  });
  it("rejects session resume when the current directory is unavailable", async () => {
    const f = await fixture();
    const error = new Error("current directory unavailable");
    const cwd = vi.spyOn(process, "cwd").mockImplementationOnce(() => {
      throw error;
    });
    let resume: ReturnType<TuiDaemonClient["sessionResume"]>;
    try {
      resume = f.client.sessionResume();
    } finally {
      cwd.mockRestore();
    }
    await expect(resume).rejects.toBe(error);
  });
  it("drops malformed state without publishing unvalidated data", async () => {
    const f = await fixture();
    f.options.version = "0.2";
    await ready(f);
    f.options.hold = "initialize";
    const states = vi.fn();
    f.client.on("sessionState", states);
    const closed = once(f.peer, "close");
    f.peer.write(
      JSON.stringify({
        method: "session/state",
        params: { sessionId: "S", status: "idle", mode: "SECRET-invalid" },
      }) + "\n",
    );
    await closed;
    expect(f.client.connected).toBe(false);
    expect(states).not.toHaveBeenCalled();
  });
});
