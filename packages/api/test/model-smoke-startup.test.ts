import { EventEmitter } from "node:events";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  BoundModel,
  ModelClient,
  NeutralResult,
  WireAdapter,
  runSmoke,
} from "@codant/core/model";
import { ModelRequests } from "../src/model-rpc.js";
import { testModel } from "../src/model.js";
import type { ModelTestResponse } from "../src/protocol.js";

const ports = vi.hoisted(() => ({
  connect: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("Only owned RAM startup/probe ports may run");
  }),
}));
vi.mock("@codant/core/model", async (importOriginal) => {
  const actual = await importOriginal<{ runSmoke: typeof runSmoke }>();
  return {
    runSmoke: actual.runSmoke,
    authFilePath: ports.denied,
    configFilePath: ports.denied,
    BUILTIN_PROVIDERS: {},
    getBuiltinModelSuggestions: ports.denied,
    loadUserConfig: ports.denied,
    ModelClient: ports.denied,
    setDefaultModel: ports.denied,
    configureModelVision: ports.denied,
    loginCredential: ports.denied,
    logoutCredential: ports.denied,
    CredentialManager: ports.denied,
  };
});
vi.mock("@codant/core/platform", () => ({
  runtimePaths: () => ({ endpoint: "RAM-only-startup-rpc" }),
}));
vi.mock("node:net", () => ({ createConnection: ports.connect }));
vi.mock("node:fs/promises", () => ({
  readFile: ports.denied,
  writeFile: ports.denied,
  open: ports.denied,
  mkdir: ports.denied,
  rename: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readdir: ports.denied,
  access: ports.denied,
  chmod: ports.denied,
  chown: ports.denied,
  readlink: ports.denied,
  mkdtemp: ports.denied,
  copyFile: ports.denied,
  cp: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));

const bound: BoundModel = {
  alias: "picture",
  provider: "fixture",
  model: "fixture-model",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  capabilities: ["vision"],
  contextWindow: 8192,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const good: NeutralResult = {
  text: "blue,red,yellow",
  finishReason: "stop",
  toolCalls: [],
  usage: {},
  model: bound.model,
};
const report: ModelTestResponse = {
  model: bound.model,
  checks: [{ check: "vision", status: "pass", latencyMs: 1 }],
};
const pending = new Set<Promise<unknown>>();
const releases = new Set<() => void>();
const sockets = new Set<RamSocket>();
let blocked: AggregateError | undefined;

function tracked<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.add(release);
  return { promise, release };
}
/** Minimal original framing/close transport; never constructs an OS socket. */
class RamSocket extends EventEmitter {
  readonly frames: { id: string; method: string; params: unknown }[] = [];
  readonly closed: Promise<void>;
  #resolveClose!: () => void;
  #closing = false;
  physicalClosed = false;
  constructor() {
    super();
    this.closed = new Promise<void>((resolve) => {
      this.#resolveClose = resolve;
    });
    sockets.add(this);
  }
  write(text: string): boolean {
    const frame = JSON.parse(text) as { id: string; method: string; params: unknown };
    this.frames.push(frame);
    if (frame.method !== "daemon/initialize" && frame.method !== "model/test")
      return ports.denied();
    const result = frame.method === "daemon/initialize" ? {} : report;
    queueMicrotask(() =>
      this.emit(
        "data",
        Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n"),
      ),
    );
    return true;
  }
  end(): void {
    this.destroy();
  }
  destroy(): this {
    if (!this.#closing) {
      this.#closing = true;
      queueMicrotask(() => {
        this.physicalClosed = true;
        this.emit("close");
        this.#resolveClose();
      });
    }
    return this;
  }
}

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  ports.denied.mockClear();
  ports.connect.mockReset().mockImplementation(() => {
    const socket = new RamSocket();
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const release of releases) release();
    // Request original socket cancellation before awaiting any pending RPC.
    for (const socket of sockets) socket.destroy();
    await Promise.allSettled([...pending]);
    await Promise.all([...sockets].map((socket) => socket.closed));
    for (const socket of sockets) expect(socket.physicalClosed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(ports.denied).not.toHaveBeenCalled();
  } catch (cause) {
    failures.push(cause);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
  if (failures.length) {
    blocked = new AggregateError(failures, "Original startup RPC resources retained");
    throw blocked;
  }
  pending.clear();
  releases.clear();
  sockets.clear();
});

it("prepares before actual smoke timers, immediately refuses undeclared vision and serializes a 210s client envelope", async () => {
  const waiting = gate();
  const entered = gate();
  const order: string[] = [];
  const timers = vi.spyOn(globalThis, "setTimeout");
  let selected = bound;
  const bind = vi.fn(async () => {
    order.push("bind");
    return selected;
  });
  const waitForStartup = vi.fn(() => {
    order.push("wait");
    entered.release();
    return waiting.promise;
  });
  const complete = vi.fn<WireAdapter["complete"]>(async () => {
    order.push("complete");
    return good;
  });
  const adapter: WireAdapter = { wire: bound.wire, complete, stream: ports.denied };
  const capacity = { owner: { bindingSettled: () => true }, binding: {} };
  const capacityFor = vi.fn(() => capacity);
  const frames: unknown[] = [];
  const errors: unknown[] = [];
  const work: Promise<void>[] = [];
  const requests = new ModelRequests({
    modelClient: {
      bind,
      waitForStartup,
      adapterFor: () => adapter,
      capacityFor,
    } as unknown as ModelClient,
    run: (operation, failed) => {
      const original = tracked(operation());
      work.push(original);
      void original.catch(failed);
    },
    send: (frame) => {
      frames.push(frame);
      return true;
    },
    fail: (id, code, message) => {
      errors.push({ id, code, message });
    },
    failOperation: (id, error) => {
      errors.push({ id, error });
    },
  });
  try {
    expect(requests.handle("cold", "model/test", { model: "picture", check: "vision" })).toBe(true);
    await entered.promise;
    expect(order).toEqual(["bind", "wait"]);
    expect(complete).not.toHaveBeenCalled();
    expect(timers.mock.calls.some(([, delay]) => delay === 30_000)).toBe(false);
    expect(frames).toEqual([]);
    waiting.release();
    await Promise.all(work);
    expect(order).toEqual(["bind", "wait", "complete"]);
    expect(timers.mock.calls.some(([, delay]) => delay === 30_000)).toBe(true);
    expect(bind).toHaveBeenCalledWith("picture", undefined, { purpose: "probe" });
    expect(capacityFor).toHaveBeenCalledWith(bound);
    expect(frames).toEqual([
      {
        jsonrpc: "2.0",
        id: "cold",
        result: {
          model: bound.model,
          checks: [expect.objectContaining({ check: "vision", status: "pass" })],
        },
      },
    ]);

    selected = { ...bound, capabilities: [] };
    requests.handle("undeclared", "model/test", { model: "picture", check: "vision" });
    await Promise.all(work);
    expect(waitForStartup).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(frames[1]).toEqual({
      jsonrpc: "2.0",
      id: "undeclared",
      result: {
        model: bound.model,
        checks: [
          expect.objectContaining({
            check: "vision",
            status: "fail",
            detail: expect.stringMatching(/model capabilities.*--vision on/u),
          }),
        ],
      },
    });
    expect(errors).toEqual([]);

    expect(
      await tracked(
        testModel({ model: "picture", check: "vision", dataDirectory: "RAM-owned-data" }),
      ),
    ).toEqual(report);
    expect(timers.mock.calls.filter(([, delay]) => delay === 210_000)).toHaveLength(1);
    const socket = [...sockets][0];
    if (socket === undefined) throw new Error("Original API socket missing");
    expect(socket.frames.filter((frame) => frame.method === "model/test")).toEqual([
      {
        jsonrpc: "2.0",
        id: "call",
        method: "model/test",
        params: { model: "picture", check: "vision" },
      },
    ]);
    await socket.closed;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    waiting.release();
    entered.release();
    await Promise.allSettled(work);
  }
});
