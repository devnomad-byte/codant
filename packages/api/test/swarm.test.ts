import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Duplex } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { BusEvent } from "@codant/core/bus";

import "./fixtures/offline.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";
import { acceptConnection } from "../src/connection.js";
import { startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import {
  busEventNotificationSchema,
  busStateResponseSchema,
  signalViewSchema,
  taskCardSchema,
} from "../src/protocol.js";

const daemons: Daemon[] = [];
const sockets: Socket[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface TestClient {
  request(
    method: string,
    params: unknown,
  ): Promise<{ id: string; result?: unknown; error?: { code: number; message: string } }>;
  nextNotification(): Promise<{ method: string; params: unknown }>;
  close(): void;
}

let requestSeq = 0;

async function connectClient(endpoint: string): Promise<TestClient> {
  const socket = createConnection(endpoint);
  sockets.push(socket);
  await once(socket, "connect");
  const pending = new Map<
    string,
    (value: { result?: unknown; error?: { code: number; message: string } }) => void
  >();
  const notifications: { method: string; params: unknown }[] = [];
  const waiters: ((value: { method: string; params: unknown }) => void)[] = [];
  // 单消费者：响应按 id 派发，通知进队列——两个迭代器互相抢行会丢响应。
  createInterface({ input: socket }).on("line", (line: string) => {
    const message = JSON.parse(line) as {
      id?: string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (message.method !== undefined) {
      const notification = { method: message.method, params: message.params };
      const waiter = waiters.shift();
      if (waiter) waiter(notification);
      else notifications.push(notification);
      return;
    }
    if (message.id !== undefined) {
      const resolve = pending.get(message.id);
      if (resolve !== undefined) {
        pending.delete(message.id);
        resolve({ id: message.id, result: message.result, error: message.error });
      }
    }
  });
  const request = (
    method: string,
    params: unknown,
  ): Promise<{ id: string; result?: unknown; error?: { code: number; message: string } }> =>
    new Promise((resolve, reject) => {
      requestSeq += 1;
      const id = `req-${requestSeq}`;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`Request '${method}' timed out`));
      }, 5000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const initialize = await request("daemon/initialize", { protocolVersion: "0.1" });
  if (initialize.error !== undefined) throw new Error("initialize failed");
  return {
    request,
    nextNotification: () =>
      new Promise((resolve) => {
        const queued = notifications.shift();
        if (queued !== undefined) resolve(queued);
        else waiters.push(resolve);
      }),
    close: () => socket.destroy(),
  };
}

function injectedSwarm() {
  const swarm = createTestSwarm();
  return { bus: swarm.bus, runtime: swarm.runtime, swarm };
}

/** 内存双工对：serverSide 交给 acceptConnection，clientSide 由测试驱动（DDD 03 同款思路）。 */
function makePair(): { serverSide: Duplex; clientSide: Duplex } {
  let serverToClient: (chunk: Buffer) => void = () => undefined;
  const serverSide = new Duplex({
    write(chunk: Buffer, _encoding, callback) {
      serverToClient(chunk);
      callback();
    },
    read() {
      // 由对端 write 驱动。
    },
  });
  const clientSide = new Duplex({
    write(chunk: Buffer, _encoding, callback) {
      serverSide.push(chunk);
      callback();
    },
    read() {
      // 由对端 write 驱动。
    },
  });
  serverToClient = (chunk: Buffer) => {
    clientSide.push(chunk);
  };
  return { serverSide, clientSide };
}

async function startSwarmDaemon() {
  const root = await mkdtemp(join(tmpdir(), "codant-"));
  roots.push(root);
  const injected = injectedSwarm();
  const daemon = await startDaemon({ dataDirectory: root, swarm: injected.swarm });
  daemons.push(daemon);
  return { daemon, ...injected };
}

describe("T11 subscription replay is exact across reconnects", () => {
  it("streams live events and replays the same seq/kind list from a cursor", async () => {
    const { daemon, bus, runtime } = await startSwarmDaemon();
    const first = await connectClient(daemon.endpoint);
    const subscribe = await first.request("bus/subscribe", {});
    expect(subscribe.result).toMatchObject({ lastSeq: 0 });

    const submit = await first.request("task/submit", {
      title: "replay me",
      real: true,
    });
    const taskId = (submit.result as { taskId: string }).taskId;
    for (let pump = 0; pump < 12; pump += 1) {
      const task = bus.taskGet(taskId).task;
      if (["completed", "failed", "cancelled"].includes(task.status)) break;
      await runtime.pump();
    }
    expect(bus.taskGet(taskId).task.status).toBe("completed");

    const received: BusEvent[] = [];
    for (let index = 0; index < 20; index += 1) {
      const notification = await Promise.race([
        first.nextNotification(),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 300)),
      ]);
      if (notification === "timeout") break;
      if (notification.method !== "bus/event") continue;
      const event = notification.params as BusEvent;
      expect(busEventNotificationSchema.safeParse(event).success).toBe(true);
      received.push(event);
      if (event.kind === "task/statusChanged" && event.status === "completed") break;
    }
    expect(received.length).toBeGreaterThan(3);
    expect(received.map((event) => event.seq)).toEqual(
      received.map((event) => event.seq).sort((a, b) => a - b),
    );

    first.close();
    const second = await connectClient(daemon.endpoint);
    const replayed = await second.request("bus/subscribe", { fromSeq: 1 });
    expect((replayed.result as { lastSeq: number }).lastSeq).toBe(bus.lastSeq());
    const replayEvents: BusEvent[] = [];
    for (let index = 0; index < received.length; index += 1) {
      const notification = await second.nextNotification();
      if (notification.method === "bus/event") replayEvents.push(notification.params as BusEvent);
    }
    expect(replayEvents.map((event) => [event.seq, event.kind])).toEqual(
      received.map((event) => [event.seq, event.kind]),
    );
    second.close();
  });

  it("rejects a cursor older than the event window with -32013", async () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock, { limits: { eventLogCapacity: 2 } });
    const { serverSide, clientSide } = makePair();
    acceptConnection(serverSide as unknown as Socket, "instance", {
      bus,
      modelClient: createTestSwarm().modelClient,
    });
    const lines = createInterface({ input: clientSide })[Symbol.asyncIterator]();
    clientSide.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      }) + "\n",
    );
    await lines.next();
    bus.submit({ title: "a" });
    bus.submit({ title: "b" });
    bus.submit({ title: "c" });
    clientSide.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "2",
        method: "bus/subscribe",
        params: { fromSeq: 1 },
      }) + "\n",
    );
    const reply = JSON.parse(((await lines.next()).value ?? "null") as string) as {
      error?: { code: number };
    };
    expect(reply.error?.code).toBe(-32013);
    serverSide.destroy();
    clientSide.destroy();
  });
});

describe("T12 backpressure drops slow subscribers with a resumable cursor", () => {
  it("sends bus/dropped with lastSeq and closes the connection on overflow", async () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    let peerWrite: (chunk: Buffer) => void = () => undefined;
    const serverSide = new Duplex({
      write(chunk: Buffer, _encoding, callback) {
        peerWrite(chunk);
        callback();
      },
      read() {
        // 测试侧不主动推入。
      },
    });
    const clientSide = new Duplex({
      write(chunk: Buffer, _encoding, callback) {
        serverSide.push(chunk);
        callback();
      },
      read() {
        // 不消费（模拟慢订阅者不读也不影响推送侧计数）。
      },
    });
    peerWrite = (chunk: Buffer) => {
      clientSide.push(chunk);
    };
    acceptConnection(
      serverSide as unknown as Socket,
      "instance",
      { bus, modelClient: createTestSwarm().modelClient },
      {
        eventQueueCapacity: 3,
      },
    );

    const lines = createInterface({ input: clientSide })[Symbol.asyncIterator]();
    const writeLine = (value: unknown): void => {
      clientSide.write(JSON.stringify(value) + "\n");
    };
    writeLine({
      jsonrpc: "2.0",
      id: "1",
      method: "daemon/initialize",
      params: { protocolVersion: "0.1" },
    });
    const init = JSON.parse(((await lines.next()).value ?? "null") as string) as {
      result?: unknown;
    };
    expect(init.result).toBeDefined();
    writeLine({ jsonrpc: "2.0", id: "2", method: "bus/subscribe", params: {} });
    const subscribe = JSON.parse(((await lines.next()).value ?? "null") as string) as {
      result?: { lastSeq: number };
    };
    expect(subscribe.result?.lastSeq).toBe(0);

    for (let index = 0; index < 6; index += 1) bus.submit({ title: `burst ${index}` });
    const dropped = JSON.parse(((await lines.next()).value ?? "null") as string) as {
      method?: string;
      params?: { lastSeq?: number };
    };
    expect(dropped.method).toBe("bus/dropped");
    expect(dropped.params?.lastSeq).toBe(4); // 第 4 条入队即超过容量 3，丢弃时刻的游标
    await once(serverSide, "close");
    expect(serverSide.destroyed).toBe(true);
  });
});

describe("task methods over IPC", () => {
  it("submits, lists, gets, cancels, and reports state", async () => {
    const { daemon, bus, runtime } = await startSwarmDaemon();
    const client = await connectClient(daemon.endpoint);
    const submit = await client.request("task/submit", {
      title: "inspect",
      real: true,
    });
    const taskId = (submit.result as { taskId: string }).taskId;
    await runtime.pump();

    const got = await client.request("task/get", { taskId });
    expect(taskCardSchema.safeParse((got.result as { task: unknown }).task).success).toBe(true);

    const list = await client.request("task/list", { limit: 10 });
    expect((list.result as { data: unknown[] }).data).toHaveLength(1);

    const state = await client.request("bus/state", { taskId });
    expect((state.result as { lastSeq: number }).lastSeq).toBeGreaterThan(0);

    const cancelled = await client.request("task/cancel", { taskId, reason: "user stopped" });
    expect((cancelled.result as { ok: boolean }).ok).toBe(true);
    expect(bus.taskGet(taskId).task.status).toBe("cancelled");
    client.close();
  });

  it("rejects retired simulation requests and maps missing-task BusError", async () => {
    const { daemon } = await startSwarmDaemon();
    const client = await connectClient(daemon.endpoint);
    const unknown = await client.request("task/submit", {
      title: "bad",
      mockScenario: "nonsense",
    });
    expect(unknown.error?.code).toBe(-32602);
    const missing = await client.request("task/get", { taskId: "nope" });
    expect(missing.error?.code).toBe(-32012);
    client.close();
  });
});

describe("T17 core/api contract alignment", () => {
  it("parses live core views through the api schemas", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    const root = bus.submit({ title: "contract" });
    const lease = bus.claim(root.id, "ant-contract");
    bus.deposit(root.id, "ant-contract", lease.generation, "trail", 3, "note");
    bus.setAcceptance(root.id, "ant-contract", lease.generation, "evidence");
    bus.release(root.id, "ant-contract", lease.generation);

    const { task, signals } = bus.taskGet(root.id);
    expect(taskCardSchema.safeParse(task).success).toBe(true);
    for (const signal of signals) {
      expect(signalViewSchema.safeParse(signal).success).toBe(true);
    }
    const state = bus.state(root.id);
    expect(busStateResponseSchema.safeParse(state).success).toBe(true);
  });
});
