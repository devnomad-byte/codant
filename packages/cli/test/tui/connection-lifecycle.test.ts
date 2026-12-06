import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createConnection, createServer, Socket, type Server } from "node:net";
import type * as Net from "node:net";

import { daemonPaths } from "@codant/api/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TuiDaemonClient } from "../../src/tui/connection.js";

const external = vi.hoisted(() => ({
  endpoints: new Set<string>(),
  failures: [] as Error[],
  deny: (): never => {
    const error = new Error("Unexpected external IO in CLI connection fixture");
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

const clients: TuiDaemonClient[] = [];
const peers: Socket[] = [];
const servers: Server[] = [];
const sockets = new Map<Socket, { closed: boolean; originalClose: Promise<void> }>();
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
const serverCloses = new Map<Server, Promise<void>>();
let retained: AggregateError | undefined;
const actualConnect = TuiDaemonClient.prototype.connect;
const actualCall = TuiDaemonClient.prototype.call;
interface Request {
  id: string;
  method: string;
  params: { protocolVersion?: string };
}

function observeSocket(socket: Socket): void {
  if (sockets.has(socket)) return;
  const state = { closed: false, originalClose: Promise.resolve() };
  state.originalClose = new Promise<void>((done) => {
    const onClose = () => {
      if (!socket.closed) return;
      socket.off("close", onClose);
      state.closed = true;
      done();
    };
    socket.on("close", onClose);
  });
  sockets.set(socket, state);
}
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
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(clients.length + peers.length + servers.length + sockets.size + operations.length).toBe(0);
  expect(external.failures).toHaveLength(0);
  vi.stubGlobal("fetch", external.deny);
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    const original = actualConnect.call(this);
    const result = vi.mocked(createConnection).mock.results.at(-1);
    if (result?.type === "return") observeSocket(result.value);
    return own(original);
  });
  vi.spyOn(TuiDaemonClient.prototype, "call").mockImplementation(function <T>(
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["call"]>
  ): Promise<T> {
    return own(actualCall.apply(this, args) as Promise<T>);
  });
});

afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const client of clients) {
    try {
      client.disconnect();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const socket of sockets.keys()) {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.allSettled(operations.map(({ original }) => original));
  await Promise.all([...sockets.values()].map(({ originalClose }) => originalClose));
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
      if (server.listening) throw new Error("Original fixture server is still listening");
    } catch (error) {
      failures.push(error);
    }
  }
  if ([...sockets].some(([socket, state]) => !socket.closed || !socket.destroyed || !state.closed))
    failures.push(new Error("Original socket close is not confirmed"));
  if (operations.some((operation) => operation.outcome === undefined))
    failures.push(new Error("Original pending operation is not settled"));
  if (vi.isFakeTimers() && vi.getTimerCount() !== 0)
    failures.push(new Error("Original client still owns a timer"));
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "CLI connection fixture retains original owners");
    throw retained;
  }
  clients.length = 0;
  peers.length = 0;
  servers.length = 0;
  sockets.clear();
  operations.length = 0;
  serverCloses.clear();
  external.endpoints.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(createConnection).mockClear();
});

async function fixture(): Promise<{
  client: TuiDaemonClient;
  peer: Socket;
  server: Server;
  socket: Socket;
}> {
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c08-"));
  const paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  external.endpoints.add(paths.endpoint);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  const server = createServer((peer) => {
    observeSocket(peer);
    peers.push(peer);
    let buffer = "";
    peer.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, end)) as Request;
        buffer = buffer.slice(end + 1);
        if (request.method === "daemon/initialize") {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              ...(request.params.protocolVersion === "0.5"
                ? {
                    result: {
                      protocolVersion: "0.5",
                      serverVersion: "0.0.1",
                      instanceId: "fixture-instance",
                      capabilities: ["bus/subscribe"],
                    },
                  }
                : { error: { code: -32001, message: "Unsupported fixture protocol version" } }),
            }) + "\n",
          );
        } else if (
          request.method === "approval/subscribe" ||
          request.method === "session/outputEnable"
        ) {
          peer.write(
            JSON.stringify({
              id: request.id,
              error: { code: -32601, message: "Unsupported fixture method" },
            }) + "\n",
          );
        } else if (request.method === "bus/subscribe") {
          peer.write(JSON.stringify({ id: request.id, result: { lastSeq: 0 } }) + "\n");
        }
        peer.emit("request", request);
      }
    });
  });
  servers.push(server);
  server.listen(paths.endpoint);
  await once(server, "listening");
  const nextPeer = once(server, "connection");
  const client = new TuiDaemonClient(paths.endpoint);
  clients.push(client);
  await client.connect();
  const [peer] = (await nextPeer) as [Socket];
  await client.initialize();
  await client.busSubscribe();
  const socket = vi.mocked(createConnection).mock.results.at(-1)?.value as Socket;
  return { client, peer, server, socket };
}

async function request(
  client: TuiDaemonClient,
  peer: Socket,
): Promise<{ reply: Promise<unknown>; id: string }> {
  const incoming = once(peer, "request");
  const reply = client.call("fixture/read", {}, 300);
  const [message] = (await incoming) as [Request];
  return { reply, id: message.id };
}

describe("TUI connection lifetime", () => {
  it("preserves UTF-8 split inside a multibyte character and multiple frames", async () => {
    const { client, peer, socket } = await fixture();
    const { reply, id } = await request(client, peer);
    const frame = Buffer.from(JSON.stringify({ id, result: "你好" }) + "\n\n");
    const split = frame.indexOf(Buffer.from("你")) + 1;
    const received = once(socket, "data");
    peer.write(frame.subarray(0, split));
    await received;
    peer.write(frame.subarray(split));
    await expect(reply).resolves.toBe("你好");
  });

  it.each(["peer close", "explicit disconnect"])(
    "immediately settles a long request on %s",
    async (reason) => {
      const { client, peer, socket } = await fixture();
      vi.useFakeTimers();
      const incoming = once(peer, "request");
      let outcome: unknown;
      const reply = client
        .sessionSend("fixture-session", "safe question")
        .catch((error: unknown) => {
          outcome = error;
        });
      await incoming;
      if (reason === "peer close") {
        const closed = once(socket, "close");
        peer.destroy();
        await closed;
      } else client.disconnect();
      await reply;
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toMatch(/connection|disconnected|closed/i);
      client.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["JSON", Buffer.from("{bad}\n")],
    ["UTF-8", Buffer.from([0xff, 10])],
    ["oversize", Buffer.alloc(64 * 1024 + 1, 65)],
  ])("fails closed on invalid %s without echoing the frame", async (_reason, frame) => {
    const { client, peer } = await fixture();
    const { reply } = await request(client, peer);
    peer.write(frame);
    await expect(reply).rejects.toThrow(/invalid daemon frame/i);
    expect(client.connected).toBe(false);
  });

  it("drops residual bytes and queued bus events, and ignores stale socket events", async () => {
    const { client, peer, socket, server } = await fixture();
    vi.useFakeTimers();
    const received = once(socket, "data");
    peer.write(JSON.stringify({ method: "bus/event", params: { seq: 99 } }) + "\n{old");
    await received;
    expect(client.busPump.backlog).toBe(1);
    const closed = once(socket, "close");
    const nextPeer = once(server, "connection");
    peer.destroy();
    await closed;
    expect(client.busPump.backlog).toBe(0);
    expect(client.lastSeq).toBe(0);
    const recovered = once(client, "reconnected");
    await vi.advanceTimersByTimeAsync(0);
    const [newPeer] = (await nextPeer) as [Socket];
    await recovered;
    vi.useRealTimers();
    const { reply, id } = await request(client, newPeer);
    socket.emit("data", Buffer.from(JSON.stringify({ id, result: "stale" }) + "\n"));
    socket.emit("close");
    socket.emit("error", new Error("stale"));
    newPeer.write(JSON.stringify({ id, result: "fresh" }) + "\n");
    await expect(reply).resolves.toBe("fresh");
    expect(client.connected).toBe(true);
    expect(client.lastSeq).toBe(0);
  });

  it("rejects a malformed RPC error without throwing out of the data handler", async () => {
    const { client, peer, socket } = await fixture();
    const { reply, id } = await request(client, peer);
    const outcome = reply.catch((error: unknown) => error);
    expect(() =>
      socket.emit("data", Buffer.from(JSON.stringify({ id, error: null }) + "\n")),
    ).not.toThrow();
    expect(await outcome).toBeInstanceOf(Error);
    expect(String(await outcome)).toMatch(/invalid daemon frame/i);
    expect(client.connected).toBe(false);
  });

  it("delivers a valid input view before retiring the connection on an invalid view", async () => {
    const { client, peer } = await fixture();
    const received = vi.fn();
    client.on("inputViewChanged", received);
    const { reply } = await request(client, peer);
    const rejected = expect(reply).rejects.toThrow("输入视图通知无效");
    const closed = once(peer, "close");
    const notification = {
      sessionId: "fixture-session",
      subscriptionId: "11111111-1111-4111-8111-111111111111",
      epoch: "22222222-2222-4222-8222-222222222222",
      version: 1,
      reason: "resync",
    };
    peer.write(
      [notification, { ...notification, version: -1 }]
        .map((params) => JSON.stringify({ method: "session/inputViewChanged", params }) + "\n")
        .join(""),
    );
    await rejected;
    expect(received).toHaveBeenCalledExactlyOnceWith(notification);
    expect(client.connected).toBe(false);
    await closed;
  });

  it("stops a draining old bus batch when its first consumer disconnects", async () => {
    const { client, peer, socket } = await fixture();
    vi.useFakeTimers();
    const events: number[] = [];
    client.on("busEvent", (event: { seq: number }) => {
      events.push(event.seq);
      client.disconnect();
    });
    const received = once(socket, "data");
    peer.write(
      [1, 2].map((seq) => JSON.stringify({ method: "bus/event", params: { seq } }) + "\n").join(""),
    );
    await received;
    expect(client.busPump.backlog).toBe(2);
    client.busPump.flush();
    expect(events).toEqual([1]);
    expect(client.lastSeq).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["sync", "callback"])(
    "settles pending and disconnects on %s write failure",
    async (kind) => {
      const socket = new Socket();
      peers.push(socket);
      vi.mocked(createConnection).mockReturnValueOnce(socket);
      const client = new TuiDaemonClient("unused-fixture");
      clients.push(client);
      const connecting = client.connect();
      socket.emit("connect");
      await connecting;
      vi.spyOn(socket, "write").mockImplementation((...args: unknown[]) => {
        if (kind === "sync") throw new Error("fixture write failure");
        const callback = args.at(-1);
        if (typeof callback === "function")
          queueMicrotask(() => callback(new Error("fixture write failure")));
        return false;
      });
      const reply = client.call("fixture/read", {}, 300);
      await expect(reply).rejects.toThrow(/write failed/i);
      expect(client.connected).toBe(false);
    },
  );

  it("settles in-flight connect on disconnect and cannot revive on late connect", async () => {
    vi.useFakeTimers();
    const socket = new Socket();
    peers.push(socket);
    vi.mocked(createConnection).mockReturnValueOnce(socket);
    const client = new TuiDaemonClient("unused-fixture");
    clients.push(client);
    const states: string[] = [];
    client.on("stateChange", (state: string) => states.push(state));
    let outcome: unknown;
    const connecting = client.connect().catch((error: unknown) => {
      outcome = error;
    });
    client.disconnect();
    socket.emit("connect");
    await nextTurn();
    expect(outcome).toBeInstanceOf(Error);
    expect(client.connected).toBe(false);
    expect(states).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await connecting;
    await expect(client.connect()).rejects.toThrow(/closed/i);
  });

  it("schedules one reconnect on error followed by close", async () => {
    const { client, socket } = await fixture();
    vi.useFakeTimers();
    const retry = vi.fn();
    client.on("reconnecting", retry);
    socket.emit("error", new Error("fixture error"));
    socket.emit("close");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(client.connected).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });
});
