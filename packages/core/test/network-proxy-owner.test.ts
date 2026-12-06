import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import type { Server } from "node:http";
import type * as Net from "node:net";
import type * as Http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpConnectProxy } from "../src/sandbox/network-proxy.js";

const io = vi.hoisted(() => ({
  ready: undefined as (() => void) | undefined,
  closed: undefined as ((error?: Error) => void) | undefined,
  server: undefined as Server | undefined,
  upstream: undefined as TestSocket | undefined,
  listening: false,
  connect: vi.fn(),
  failures: [] as Error[],
}));
function deny(message: string): never {
  const failure = new Error(message);
  io.failures.push(failure);
  throw failure;
}
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string, options: { all: boolean; verbatim: boolean }) => {
    if (host !== "allowed.test" || !options.all || !options.verbatim) deny("Unknown fixture DNS");
    return [{ address: "8.8.8.8", family: 4 }];
  },
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: (options: { host: string; family: number; port: number; allowHalfOpen: boolean }) => {
    if (
      options.host !== "8.8.8.8" ||
      options.family !== 4 ||
      options.port !== 443 ||
      !options.allowHalfOpen
    )
      deny("Unknown fixture connect");
    io.connect(options);
    return io.upstream;
  },
  createConnection: (): never => {
    deny("Unknown fixture connection");
  },
  createServer: (): never => {
    deny("No native fixture server");
  },
}));
vi.mock("node:http", async (original) => {
  const native = await original<typeof Http>();
  return {
    ...native,
    request: (): never => {
      deny("This fixture permits only CONNECT");
    },
    createServer: (...args: Parameters<typeof native.createServer>) => {
      const server = native.createServer(...args);
      io.server = server;
      Object.defineProperty(server, "listening", { get: () => io.listening });
      server.listen = vi.fn((port: unknown, host: unknown, ready: unknown) => {
        if (port !== 0 || host !== "127.0.0.1" || typeof ready !== "function")
          deny("Unknown memory listener");
        io.ready = () => {
          io.listening = true;
          ready();
        };
        return server;
      }) as typeof server.listen;
      server.address = () =>
        io.listening ? { address: "127.0.0.1", family: "IPv4", port: 3456 } : null;
      server.close = vi.fn((closed?: (error?: Error) => void) => {
        if (!io.listening) {
          queueMicrotask(() =>
            closed?.(Object.assign(new Error("Not listening"), { code: "ERR_SERVER_NOT_RUNNING" })),
          );
        } else io.closed = closed;
        return server;
      });
      return server;
    },
  };
});
const sockets: TestSocket[] = [],
  proxies: HttpConnectProxy[] = [];
class TestSocket extends Duplex {
  requestedDestroy = false;
  physicalClosed = false;
  readonly remoteAddress = "127.0.0.1";
  readonly remotePort = 40000;
  constructor() {
    super({ allowHalfOpen: true, autoDestroy: false });
    sockets.push(this);
    this.once("close", () => {
      this.physicalClosed = true;
    });
  }
  override get destroyed(): boolean {
    return this.requestedDestroy;
  }
  override _read(): void {}
  override write = vi.fn((...args: unknown[]) => {
    expect(Buffer.byteLength(String(args[0]))).toBeLessThanOrEqual(32768);
    return true;
  });
  override end = vi.fn((...args: unknown[]) => {
    void args;
    return this;
  });
  override pipe = vi.fn(<T extends NodeJS.WritableStream>(destination: T): T => destination);
  override destroy = vi.fn(() => {
    this.requestedDestroy = true;
    return this;
  });
  setTimeout(milliseconds: number, callback?: () => void): this {
    void milliseconds;
    void callback;
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
}
function ownedProxy(options: ConstructorParameters<typeof HttpConnectProxy>[0]): HttpConnectProxy {
  const proxy = new HttpConnectProxy(options);
  proxies.push(proxy);
  return proxy;
}
beforeEach(() => {
  io.upstream = new TestSocket();
  io.ready = undefined;
  io.closed = undefined;
  io.server = undefined;
  io.listening = false;
  io.connect.mockClear();
});
afterEach(async () => {
  for (const proxy of proxies) proxy.close();
  for (const socket of sockets.splice(0))
    if (!socket.physicalClosed) {
      socket.destroy();
      socket.emit("close");
    }
  io.closed?.();
  io.listening = false;
  io.server?.emit("close");
  await Promise.all(proxies.splice(0).map((proxy) => proxy.drain()));
  if (io.failures.length > 0)
    throw new AggregateError(io.failures.splice(0), "Unknown finite proxy port");
});
async function listening(proxy: HttpConnectProxy): Promise<void> {
  const pending = proxy.listen();
  await Promise.resolve();
  io.ready?.();
  await pending;
}
function accept(): TestSocket {
  const client = new TestSocket();
  io.server?.emit("connection", client as unknown as Socket);
  return client;
}
const header = Buffer.from("CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n");

describe("proxy owns physical listen and socket completion", () => {
  it("waits for pending listen and actual server close without publishing a late port", async () => {
    const proxy = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    const pending = proxy.listen();
    const outcome = pending.catch((error: unknown) => error);
    await Promise.resolve();
    proxy.close();
    let settled = false;
    const drained = proxy.drain().then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    io.ready?.();
    expect(await outcome).toBeInstanceOf(Error);
    expect(proxy.port).toBe(0);
    expect(proxy.envOverrides()).toEqual({});
    await vi.waitFor(() => expect(io.closed).toBeTypeOf("function"));
    expect(settled).toBe(false);
    io.closed?.();
    await drained;
    await expect(proxy.listen()).rejects.toThrow();
  });

  it("parses CONNECT once, destroys both ends, and waits for actual socket close", async () => {
    const proxy = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    await listening(proxy);
    const client = accept();
    client.emit("data", header);
    await vi.waitFor(() => expect(io.connect).toHaveBeenCalledOnce());
    io.upstream?.emit("connect");
    client.emit("data", Buffer.from("tunnel bytes"));
    expect(io.connect).toHaveBeenCalledOnce();
    expect(client.end).not.toHaveBeenCalled();
    proxy.close();
    expect(client.destroy).toHaveBeenCalled();
    expect(io.upstream?.destroy).toHaveBeenCalled();
    io.upstream?.emit("connect");
    expect(client.pipe).toHaveBeenCalledOnce();
    let settled = false;
    const drained = proxy.drain().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(io.closed).toBeTypeOf("function"));
    io.closed?.();
    client.emit("close");
    await Promise.resolve();
    expect(settled).toBe(false);
    io.upstream?.emit("close");
    await drained;
  });

  it("observer-triggered shutdown cannot start an upstream; observer failure is isolated", async () => {
    const failure = new Error("observer failed"),
      observerFailures: unknown[] = [];
    const proxy = ownedProxy({
      policy: { allowedDomains: ["allowed.test"] },
      onEvent: () => {
        proxy.close();
        observerFailures.push(failure);
        throw failure;
      },
    });
    await listening(proxy);
    const client = accept();
    expect(() => client.emit("data", header)).not.toThrow();
    await vi.waitFor(() => expect(observerFailures).toEqual([failure]));
    expect(io.connect).not.toHaveBeenCalled();
    let settled = false;
    const drained = proxy.drain().then(() => {
      settled = true;
    });
    const outcome = drained.catch((error: unknown) => error);
    await vi.waitFor(() => expect(io.closed).toBeTypeOf("function"));
    expect(settled).toBe(false);
    io.closed?.();
    client.emit("close");
    expect(await outcome).toBeUndefined();
    expect(settled).toBe(true);
    expect(observerFailures).toEqual([failure]);
  });

  it("one destroy failure does not skip other clients or imply physical completion", async () => {
    const proxy = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    await listening(proxy);
    const first = accept(),
      second = accept();
    const failure = new Error("destroy failed");
    first.destroy.mockImplementation(() => {
      throw failure;
    });
    expect(() => proxy.close()).not.toThrow();
    expect(second.destroy).toHaveBeenCalled();
    const outcome = proxy.drain().catch((error: unknown) => error);
    await vi.waitFor(() => expect(io.closed).toBeTypeOf("function"));
    io.closed?.();
    first.emit("close");
    second.emit("close");
    expect(await outcome).toBeUndefined();
    expect(proxy.failure).toBe(failure);
  });

  it("late upstream returned during close is owned; callback failure is not server close", async () => {
    const proxy = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    await listening(proxy);
    const client = accept();
    io.connect.mockImplementationOnce(() => proxy.close());
    client.emit("data", header);
    await vi.waitFor(() => expect(io.connect).toHaveBeenCalledOnce());
    expect(io.upstream?.destroy).toHaveBeenCalled();
    io.upstream?.emit("connect");
    expect(client.pipe).not.toHaveBeenCalled();
    let settled = false;
    const failure = new Error("server close failed");
    const outcome = proxy
      .drain()
      .catch((error: unknown) => error)
      .then((result) => {
        settled = true;
        return result;
      });
    await vi.waitFor(() => expect(io.closed).toBeTypeOf("function"));
    io.closed?.(failure);
    client.emit("close");
    io.upstream?.emit("close");
    await Promise.resolve();
    expect(settled).toBe(false);
    io.server?.emit("close");
    expect(await outcome).toBeUndefined();
    expect(proxy.failure).toBe(failure);
  });

  it("close before listen and failed listen can drain; repeat listen shares ownership", async () => {
    const unopened = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    unopened.close();
    await unopened.drain();
    await expect(unopened.listen()).rejects.toThrow();
    const proxy = ownedProxy({ policy: { allowedDomains: ["allowed.test"] } });
    const pending = proxy.listen(),
      repeated = proxy.listen();
    const outcome = Promise.allSettled([pending, repeated]);
    await Promise.resolve();
    expect(io.server?.listen).toHaveBeenCalledOnce();
    io.server?.emit("error", new Error("listen failed"));
    expect((await outcome).every((entry) => entry.status === "rejected")).toBe(true);
    proxy.close();
    await proxy.drain();
  });
});
