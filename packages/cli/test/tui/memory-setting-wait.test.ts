import { EventEmitter } from "node:events";
import type * as Files from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as Child from "node:child_process";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => {
  const failures: Error[] = [];
  const deny = (): never => {
    const error = new Error("External IO forbidden in memory setting RAM test");
    failures.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
  return { failures, deny, block, open: undefined as ((endpoint: unknown) => unknown) | undefined };
});
vi.mock("node:fs/promises", async (original) => {
  const blocked = io.block(await original<typeof FilePromises>());
  return { ...blocked, default: blocked };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Files>(),
    blocked = io.block(actual);
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises);
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const blocked = io.block(await original<typeof Child>());
  return { ...blocked, default: blocked };
});
vi.mock("node:http", async (original) => {
  const blocked = io.block(await original<typeof Http>());
  return { ...blocked, default: blocked };
});
vi.mock("node:https", async (original) => {
  const blocked = io.block(await original<typeof Https>());
  return { ...blocked, default: blocked };
});
vi.mock("node:net", async (original) => {
  const blocked = io.block(await original<typeof Net>());
  const createConnection = (endpoint: unknown) => (io.open ? io.open(endpoint) : io.deny());
  return { ...blocked, createConnection, default: { ...blocked, createConnection } };
});
vi.mock("../../../core/dist/native-koffi.js", () => ({ loadKoffi: io.deny }));
import { requestSchema } from "@codant/api/protocol";
import { TuiDaemonClient, TuiRpcError } from "../../src/tui/connection.js";

type Job = {
  original: Promise<unknown>;
  label: string;
  done: boolean;
  failure?: { reason: unknown };
  expected?: true;
};
const jobs: Job[] = [];
const fixtures: Fixture[] = [];
let retained: unknown;
function own<T>(original: Promise<T>, label: string): Promise<T> {
  const job: Job = { original, label, done: false };
  jobs.push(job);
  const observer = original.then(
    () => {
      job.done = true;
    },
    (reason: unknown) => {
      job.done = true;
      job.failure = { reason };
    },
  );
  const view: Job = { original: observer, label: label + " observer", done: false };
  jobs.push(view);
  void observer.then(
    () => {
      view.done = true;
    },
    (reason: unknown) => {
      view.done = true;
      view.failure = { reason };
    },
  );
  return original;
}
function observe<T>(original: Promise<T>) {
  return own(
    original.then(
      (value) => ({ ok: true as const, value }),
      (reason: unknown) => ({ ok: false as const, reason }),
    ),
    "outcome",
  );
}
type Request = { id: string; method: string; params: Record<string, unknown> };
class RamSocket extends EventEmitter {
  destroyed = false;
  closed = false;
  closing = false;
  closeCount = 0;
  readonly frames: string[] = [];
  readonly requests: Request[] = [];
  readonly firstClose = own(
    new Promise<void>((resolve) => {
      this.once("close", () => {
        this.closeCount += 1;
        resolve();
      });
    }),
    "socket first close",
  );
  write(frame: string, callback?: (error?: Error) => void): boolean {
    if (this.destroyed || !frame.endsWith("\n")) return io.deny();
    const parsed = requestSchema.parse(JSON.parse(frame));
    if (
      !parsed.id ||
      !parsed.params ||
      typeof parsed.params !== "object" ||
      Array.isArray(parsed.params)
    )
      return io.deny();
    const request: Request = {
      id: parsed.id,
      method: parsed.method,
      params: parsed.params as Record<string, unknown>,
    };
    this.frames.push(frame);
    this.requests.push(request);
    own(
      new Promise<void>((resolve) => {
        queueMicrotask(() => {
          callback?.();
          resolve();
        });
      }),
      "socket write callback",
    );
    if (request.method === "daemon/initialize") {
      // Reject unsupported independent opt-ins honestly; no model capability is fabricated.
      if (request.params.requestModelSetup === true || request.params.requestSessionModel === true)
        this.reply(request, { error: { code: -32602, message: "RAM model opt-in unavailable" } });
      else
        this.reply(request, {
          result: {
            protocolVersion: "0.14",
            serverVersion: "RAM",
            instanceId: "memory-fixture",
            permissionCeiling: { version: 1 },
            capabilities: ["bus/subscribe", "memory/set", "memory/catalog", "memory/read"],
          },
        });
    } else if (request.method === "bus/subscribe") this.reply(request, { result: { lastSeq: 0 } });
    else if (request.method !== "memory/set" && request.method !== "fixture/read") return io.deny();
    return true;
  }
  reply(
    request: Request,
    payload: { result?: unknown; error?: { code: number; message: string } },
  ): void {
    if (this.closed) return io.deny();
    this.emit(
      "data",
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...payload }) + "\n"),
    );
  }
  peerClose(): void {
    if (this.closed) return io.deny();
    this.destroyed = true;
    this.closed = true;
    this.emit("close");
  }
  destroy(): this {
    if (this.closed || this.closing) return this;
    this.destroyed = true;
    this.closing = true;
    queueMicrotask(() => {
      this.closed = true;
      this.emit("close");
    });
    return this;
  }
}
type Fixture = { client: TuiDaemonClient; socket: RamSocket; connects: number; stopped: boolean };
const actualCall = TuiDaemonClient.prototype.call;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(TuiDaemonClient.prototype, "call").mockImplementation(function <T>(
    this: TuiDaemonClient,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number | null,
    readResult?: (value: unknown) => T,
  ): Promise<T> {
    return own(actualCall.bind(this)<T>(method, params, timeoutMs, readResult), "call " + method);
  });
});
afterEach(() => {
  const unknown = jobs.filter(
    (job) => !job.done || (job.failure !== undefined && job.expected !== true),
  );
  const open = fixtures.filter(
    (f) => !f.stopped || !f.socket.closed || f.socket.closeCount !== 1 || f.client.connected,
  );
  if (unknown.length || open.length || io.failures.length || vi.getTimerCount() !== 0) {
    retained = {
      jobs: [...jobs],
      fixtures: [...fixtures],
      failures: [...io.failures],
      timers: vi.getTimerCount(),
    };
    throw new Error("Original memory request/socket graph retained", { cause: retained });
  }
  jobs.length = 0;
  fixtures.length = 0;
  io.open = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function fixture(): Promise<Fixture> {
  const socket = new RamSocket();
  const f: Fixture = {
    socket,
    client: new TuiDaemonClient("memory-ram-endpoint"),
    connects: 0,
    stopped: false,
  };
  fixtures.push(f);
  io.open = (endpoint) => {
    if (endpoint !== "memory-ram-endpoint" || f.connects !== 0) return io.deny();
    f.connects += 1;
    return socket;
  };
  const connecting = own(f.client.connect(), "connect");
  socket.emit("connect");
  await connecting;
  await own(f.client.initialize(), "initialize");
  await own(f.client.busSubscribe(), "bus subscribe");
  expect(f.client.connected).toBe(true);
  expect(f.client.instanceId).toBe("memory-fixture");
  expect(vi.getTimerCount()).toBe(0);
  return f;
}
function setting(f: Fixture) {
  const original = own(f.client.memorySet({ write: false, read: true }), "memorySet");
  return { original, view: observe(original) };
}
function request(f: Fixture, method = "memory/set"): Request {
  const selected = f.socket.requests.filter((item) => item.method === method);
  expect(selected).toHaveLength(1);
  const found = selected[0];
  if (!found) throw new Error("Original request missing");
  expect(found.id).toMatch(/^tui-\d+$/);
  if (method === "memory/set") expect(found.params).toEqual({ write: false, read: true });
  return found;
}
async function finish(f: Fixture, failure?: unknown): Promise<void> {
  if (!f.stopped) {
    f.stopped = true;
    f.client.disconnect();
  }
  await f.socket.firstClose;
  expect(f.socket.closed).toBe(true);
  expect(f.socket.closeCount).toBe(1);
  expect(f.client.connected).toBe(false);
  expect(f.connects).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(io.failures).toEqual([]);
  const initializationFailures = jobs.filter(
    (job) => job.label === "call daemon/initialize" && job.failure !== undefined,
  );
  expect(initializationFailures).toHaveLength(3);
  for (const job of initializationFailures) {
    expect(job.failure?.reason).toBeInstanceOf(TuiRpcError);
    expect(job.failure?.reason).toMatchObject({
      code: -32602,
      rawMessage: "RAM model opt-in unavailable",
    });
    expect(job.done).toBe(true);
    job.expected = true;
  }
  if (failure !== undefined) {
    const negatives = jobs.filter((job) => job.failure?.reason === failure);
    expect(negatives.map((job) => job.label).sort()).toEqual(
      [
        "call " + (f.socket.requests.at(-1)?.method ?? ""),
        ...(f.socket.requests.at(-1)?.method === "memory/set" ? ["memorySet"] : []),
      ].sort(),
    );
    for (const job of negatives) {
      expect(job.done).toBe(true);
      job.expected = true;
    }
  }
}

describe("memory settings original response wait", () => {
  it("keeps one original memory set pending beyond 30 seconds until its actual late ACK", async () => {
    const f = await fixture(),
      work = setting(f),
      sent = request(f);
    expect(vi.getTimerCount()).toBe(0);
    await own(vi.advanceTimersByTimeAsync(31_000), "clock advance");
    expect(jobs.find((job) => job.original === work.original)?.done).toBe(false);
    expect(request(f)).toBe(sent);
    expect(vi.getTimerCount()).toBe(0);
    const ack = { write: false, read: true };
    f.socket.reply(sent, { result: ack });
    expect(await work.view).toEqual({ ok: true, value: ack });
    expect(await work.original).toEqual(ack);
    expect(request(f)).toBe(sent);
    await finish(f);
  });

  it.each(["remote", "malformed"] as const)(
    "rejects %s response on the original request without resending",
    async (kind) => {
      const f = await fixture(),
        work = setting(f),
        sent = request(f);
      if (kind === "remote")
        f.socket.reply(sent, { error: { code: -32042, message: "RAM settings denied" } });
      else f.socket.reply(sent, { result: { write: "false", read: true, extra: true } });
      const outcome = await work.view;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("Unexpected settings success");
      if (kind === "remote") {
        expect(outcome.reason).toBeInstanceOf(TuiRpcError);
        expect(outcome.reason).toMatchObject({ code: -32042, rawMessage: "RAM settings denied" });
      } else expect(outcome.reason).toMatchObject({ name: "ZodError" });
      expect(f.client.connected).toBe(true);
      expect(request(f)).toBe(sent);
      await finish(f, outcome.reason);
    },
  );

  it.each(["physical", "explicit"] as const)(
    "rejects the unresolved original on %s disconnect without replay",
    async (kind) => {
      const f = await fixture(),
        work = setting(f),
        sent = request(f);
      if (kind === "physical") f.socket.peerClose();
      else {
        f.stopped = true;
        f.client.disconnect();
      }
      const outcome = await work.view;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("Unexpected settings success after close");
      expect(outcome.reason).toBeInstanceOf(Error);
      expect((outcome.reason as Error).message).toBe(
        kind === "physical"
          ? "connection closed; request outcome unknown"
          : "daemon client closed; request outcome unknown",
      );
      expect(f.client.connected).toBe(false);
      expect(request(f)).toBe(sent);
      await finish(f, outcome.reason);
    },
  );

  it("preserves the ordinary call original 30 second timeout", async () => {
    const f = await fixture();
    const original = f.client.call("fixture/read", {}),
      view = observe(original),
      sent = request(f, "fixture/read");
    expect(vi.getTimerCount()).toBe(1);
    await own(vi.advanceTimersByTimeAsync(29_999), "clock before deadline");
    expect(jobs.find((job) => job.original === original)?.done).toBe(false);
    await own(vi.advanceTimersByTimeAsync(1), "clock deadline");
    const outcome = await view;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("Unexpected ordinary call success");
    expect(outcome.reason).toBeInstanceOf(Error);
    expect((outcome.reason as Error).message).toBe("request fixture/read timeout (30s)");
    expect(request(f, "fixture/read")).toBe(sent);
    expect(f.client.connected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await finish(f, outcome.reason);
  });
});
