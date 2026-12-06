import type * as FileSystem from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionDrain } from "../src/connection-drain.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import { SessionModelRequests } from "../src/session-model-rpc.js";
import { MAX_FRAME_BYTES } from "../src/framing.js";
import {
  ConnectionProtocol,
  capabilitiesForProtocol,
  initializeInputQueueResponseSchema,
  initializeSessionModelResponseSchema,
} from "../src/protocol-initialization.js";
import {
  SESSION_MODEL_METHODS,
  sessionModelSelectParamsSchema,
  sessionModelTargetResponseSchema,
} from "../src/session-model-protocol.js";
import type {
  SessionModelQueryResponse,
  SessionModelSelectParams,
  SessionModelTargetResponse,
} from "../src/session-model-protocol.js";

const io = vi.hoisted(() => {
  const calls: string[] = [];
  const deny = (): never => {
    throw new Error("External IO forbidden in model RPC RAM test");
  };
  const block = (source: Record<string, unknown>, label: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function"
          ? () => {
              calls.push(`${label}.${key}`);
              return deny();
            }
          : value,
      ]),
    );
  return { calls, deny, block };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FilePromises>();
  return { ...io.block(actual, "fs/promises"), default: io.block(actual, "fs/promises") };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof FileSystem>(),
    blocked = io.block(actual, "fs");
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises, "fs/promises");
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  return { ...io.block(actual, "child"), default: io.block(actual, "child") };
});
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return { ...io.block(actual, "net"), default: io.block(actual, "net") };
});
vi.mock("node:http", async (original) => {
  const actual = await original<typeof Http>();
  return { ...io.block(actual, "http"), default: io.block(actual, "http") };
});
vi.mock("node:https", async (original) => {
  const actual = await original<typeof Https>();
  return { ...io.block(actual, "https"), default: io.block(actual, "https") };
});

const jobs: { original: Promise<unknown>; settled: boolean; failure?: { reason: unknown } }[] = [];
const expected = new Map<Promise<unknown>, unknown>();
const graphs: { dispose(): void; observers: Map<() => void, string>; disposed: boolean }[] = [];
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const row: (typeof jobs)[number] = { original, settled: false };
  jobs.push(row);
  void original.then(
    () => {
      row.settled = true;
    },
    (reason: unknown) => {
      row.settled = true;
      row.failure = { reason };
    },
  );
  return original;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  const unknown = jobs.filter(
    (job) =>
      !job.settled ||
      (job.failure !== undefined &&
        (!expected.has(job.original) || expected.get(job.original) !== job.failure.reason)),
  );
  if (
    unknown.length ||
    expected.size !== jobs.filter((job) => job.failure !== undefined).length ||
    io.calls.length
  ) {
    retained = new AggregateError(
      unknown.map((job) => job.failure?.reason ?? job.original),
      "Original model RPC RAM work retained",
      { cause: { jobs, expected, graphs, denied: io.calls } },
    );
    throw retained;
  }
  for (const graph of graphs) {
    if (!graph.disposed) graph.dispose();
    expect(graph.observers.size).toBe(0);
  }
  jobs.length = 0;
  graphs.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const chosen: SessionModelTargetResponse["target"] = {
  version: 1,
  configSource: "/RAM/config.toml",
  alias: "ram/a",
  provider: "ram",
  model: "a",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  capabilities: [],
  contextWindow: 128000,
  contextBudget: { source: "configured", serviceVerified: false },
  fingerprint: "a".repeat(64),
};
const empty = (sessionId: string): SessionModelQueryResponse => ({
  sessionId,
  current: null,
  pending: null,
  failure: null,
});
const modern = { protocolVersion: "0.14", requestPermissionCeiling: true, nonInteractive: false };
function fixture() {
  const frames: unknown[] = [],
    work: Promise<void>[] = [],
    observers = new Map<() => void, string>();
  const owners = new Map<string, object>([
    ["session-a", {}],
    ["session-b", {}],
  ]);
  let state = empty("session-a"),
    selected = "session-a",
    disposed = false;
  let drain: ConnectionDrain | undefined;
  const queryModelSelection = vi.fn(
    (sessionId: string, selectionId?: string): SessionModelQueryResponse => {
      const value = sessionId === "session-a" ? state : empty(sessionId);
      return selectionId === undefined
        ? {
            sessionId: value.sessionId,
            current: value.current,
            pending: value.pending,
            failure: value.failure,
          }
        : value;
    },
  );
  const selectModel = vi.fn(
    (sessionId: string, input: SessionModelSelectParams): SessionModelQueryResponse => {
      const request = {
        role: "system",
        name: "codant_session_model",
        version: 1,
        sessionId,
        selectionId: input.selectionId,
        previousSelectionId: input.expectedCurrentId,
        choice: input.choice,
        phase: "requested",
        ts: 1,
      } as const;
      state = {
        ...state,
        pending: { status: "queued", record: request },
        selection: { status: "queued", record: request },
      };
      return state;
    },
  );
  const readModelTarget = vi.fn(
    async (sessionId: string, alias?: string): Promise<SessionModelTargetResponse> => ({
      sessionId,
      target: alias === undefined ? chosen : { ...chosen, alias },
      source: alias === undefined ? "global" : "configured",
    }),
  );
  const sessions = {
    queryModelSelection,
    selectModel,
    readModelTarget,
    observe: vi.fn((sessionId: string, onChange: () => void) => {
      observers.set(onChange, sessionId);
      return () => {
        observers.delete(onChange);
      };
    }),
    get: vi.fn((sessionId: string) => owners.get(sessionId)),
  };
  const send = vi.fn((frame: unknown) => {
    frames.push(frame);
    return drain?.write(JSON.stringify(frame) + "\n") ?? true;
  });
  const fail = vi.fn<(id: string | null, code: number, message: string) => void>();
  const failOperation = vi.fn<(id: string, error: unknown) => void>();
  const close = vi.fn<() => void>();
  const rpc = new SessionModelRequests({
    sessions: sessions as unknown as ScoutRuntimeLike["sessions"],
    get sessionId() {
      return selected;
    },
    get enabled() {
      return protocol.sessionModelEnabled;
    },
    get accepting() {
      return drain?.accepting ?? true;
    },
    get canReply() {
      return drain?.alive ?? true;
    },
    run: (operation, onFailure) => {
      const start = () => {
        const original = own(operation());
        work.push(original);
        return original;
      };
      if (drain !== undefined) drain.run(start, onFailure);
      else void start().then(undefined, onFailure);
    },
    send,
    fail,
    failOperation,
    close,
  });
  const available = () => ({
    runtime: true,
    history: true,
    shutdown: false,
    submission: true,
    queries: true,
    inputQueue: true,
    permissionCeiling: true,
    sessionModel: rpc.supported,
  });
  const approvals = vi.fn(),
    initialized = vi.fn();
  const protocol = new ConnectionProtocol({
    instanceId: "ram-daemon",
    available,
    connectApprovals: approvals,
    onInitialized: initialized,
    send,
    fail,
    failOperation,
  });
  const graph = {
    observers,
    get disposed() {
      return disposed;
    },
    dispose() {
      disposed = true;
      rpc.dispose();
    },
  };
  graphs.push(graph);
  return {
    rpc,
    protocol,
    sessions,
    frames,
    work,
    observers,
    owners,
    fail,
    failOperation,
    close,
    available,
    approvals,
    initialized,
    graph,
    get state() {
      return state;
    },
    set state(next: SessionModelQueryResponse) {
      state = next;
    },
    select(sessionId = "session-a") {
      selected = sessionId;
      rpc.select(sessionId);
    },
    notify() {
      for (const observer of observers.keys()) observer();
    },
    setDrain(next: ConnectionDrain) {
      drain = next;
    },
    async flush() {
      await Promise.allSettled([...work]);
    },
    start() {
      protocol.initialize("init", { ...modern, requestSessionModel: true });
    },
  };
}

it("advertises the complete new model methods only after explicit opt-in and keeps the original strict initialization response", () => {
  const f = fixture();
  f.start();
  const frame = f.frames[0] as { result: unknown };
  const response = initializeSessionModelResponseSchema.parse(frame.result);
  expect(SESSION_MODEL_METHODS.every((method) => response.capabilities.includes(method))).toBe(
    true,
  );
  expect(f.protocol.sessionModelEnabled).toBe(true);
  expect(f.approvals).toHaveBeenCalledOnce();
  expect(f.initialized).toHaveBeenCalledOnce();
  const legacy = fixture();
  legacy.protocol.initialize("old", modern);
  const oldFrame = legacy.frames[0] as { result: unknown };
  expect(initializeInputQueueResponseSchema.parse(oldFrame.result)).toEqual({
    protocolVersion: "0.14",
    serverVersion: "0.0.1",
    instanceId: "ram-daemon",
    capabilities: capabilitiesForProtocol("0.14", legacy.available()),
    permissionCeiling: { version: 1 },
  });
  expect(legacy.protocol.sessionModelEnabled).toBe(false);
  expect(initializeInputQueueResponseSchema.safeParse(frame.result).success).toBe(false);
});

it("refuses new initialization before any one of the five actual session ports is installed", () => {
  const f = fixture();
  for (const key of [
    "queryModelSelection",
    "selectModel",
    "readModelTarget",
    "observe",
    "get",
  ] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(f.sessions, key);
    if (descriptor === undefined) throw new Error("Original RAM port missing");
    Reflect.deleteProperty(f.sessions, key);
    expect(f.rpc.supported).toBe(false);
    f.start();
    expect(f.protocol.initialized).toBe(false);
    expect(f.protocol.sessionModelEnabled).toBe(false);
    Object.defineProperty(f.sessions, key, descriptor);
  }
  expect(f.frames).toHaveLength(0);
  expect(f.fail.mock.calls.map((call) => call[1])).toEqual([
    -32001, -32001, -32001, -32001, -32001,
  ]);
  expect(f.approvals).not.toHaveBeenCalled();
  expect(f.initialized).not.toHaveBeenCalled();
  expect(f.sessions.selectModel).not.toHaveBeenCalled();
});

it("routes original query/select/target IDs and emits queued then confirmed observations from the selected session", async () => {
  const f = fixture();
  f.start();
  f.select();
  expect(f.frames.at(-1)).toEqual({
    jsonrpc: "2.0",
    method: "session/modelChanged",
    params: empty("session-a"),
  });
  f.frames.length = 0;
  expect(f.rpc.handle("query", "session/modelQuery", { sessionId: "session-a" })).toBe(true);
  await f.flush();
  expect(f.frames.at(-1)).toEqual({ jsonrpc: "2.0", id: "query", result: empty("session-a") });
  const input = {
    sessionId: "session-a",
    selectionId: "stable-selection",
    expectedCurrentId: null,
    choice: { kind: "inherit" },
  } as const;
  f.rpc.handle("select", "session/modelSelect", input);
  await f.flush();
  expect(f.sessions.selectModel).toHaveBeenCalledExactlyOnceWith("session-a", input);
  expect(f.frames.at(-1)).toEqual({ jsonrpc: "2.0", id: "select", result: f.state });
  expect(f.state.current).toBeNull();
  expect(f.state.pending?.status).toBe("queued");
  f.notify();
  expect(f.frames.at(-1)).toEqual({
    jsonrpc: "2.0",
    method: "session/modelChanged",
    params: { sessionId: "session-a", current: null, pending: f.state.pending, failure: null },
  });
  const request = f.state.pending?.record;
  if (request === undefined) throw new Error("Original RAM requested record missing");
  const applied = { ...request, phase: "applied", ts: 2 } as const;
  f.state = {
    sessionId: "session-a",
    current: applied,
    pending: null,
    failure: null,
    selection: { status: "applied", record: applied },
  };
  f.notify();
  expect(f.frames.at(-1)).toEqual({
    jsonrpc: "2.0",
    method: "session/modelChanged",
    params: { sessionId: "session-a", current: applied, pending: null, failure: null },
  });
  f.rpc.handle("target", "session/modelTarget", { sessionId: "session-a", alias: chosen.alias });
  await f.flush();
  expect(f.sessions.readModelTarget).toHaveBeenCalledExactlyOnceWith("session-a", chosen.alias);
  expect(f.frames.at(-1)).toEqual({
    jsonrpc: "2.0",
    id: "target",
    result: sessionModelTargetResponseSchema.parse({
      sessionId: "session-a",
      target: chosen,
      source: "configured",
    }),
  });
  f.rpc.handle("same-id", "session/modelQuery", {
    sessionId: "session-a",
    selectionId: input.selectionId,
  });
  await f.flush();
  expect(f.sessions.queryModelSelection).toHaveBeenLastCalledWith("session-a", input.selectionId);
  expect(f.frames.at(-1)).toEqual({ jsonrpc: "2.0", id: "same-id", result: f.state });
  expect(f.failOperation).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
});

it("rejects unnegotiated or cross-session controls before any session operation is accepted", () => {
  const legacy = fixture();
  legacy.protocol.initialize("old", modern);
  legacy.select();
  legacy.rpc.handle("old-select", "session/modelSelect", {
    sessionId: "session-a",
    selectionId: "stable",
    expectedCurrentId: null,
    choice: { kind: "inherit" },
  });
  expect(legacy.fail).toHaveBeenCalledWith("old-select", -32601, expect.any(String));
  expect(legacy.work).toHaveLength(0);
  expect(legacy.sessions.selectModel).not.toHaveBeenCalled();
  expect(legacy.sessions.queryModelSelection).not.toHaveBeenCalled();
  expect(legacy.observers.size).toBe(0);
  const f = fixture();
  f.start();
  f.select();
  f.sessions.queryModelSelection.mockClear();
  for (const method of ["session/modelQuery", "session/modelSelect", "session/modelTarget"]) {
    f.rpc.handle(
      method,
      method,
      method === "session/modelSelect"
        ? {
            sessionId: "session-b",
            selectionId: "stable",
            expectedCurrentId: null,
            choice: { kind: "inherit" },
          }
        : { sessionId: "session-b" },
    );
  }
  expect(f.fail.mock.calls.map((call) => call[1])).toEqual([-32022, -32022, -32022]);
  expect(f.work).toHaveLength(0);
  expect(f.sessions.queryModelSelection).not.toHaveBeenCalled();
  expect(f.sessions.selectModel).not.toHaveBeenCalled();
  expect(f.sessions.readModelTarget).not.toHaveBeenCalled();
});

it("rejects a schema-valid choice whose complete possible receipts exceed the frame budget with zero control admission", async () => {
  const f = fixture();
  f.start();
  f.select();
  const input = sessionModelSelectParamsSchema.parse({
    sessionId: "session-a",
    selectionId: "large",
    expectedCurrentId: null,
    choice: {
      kind: "alias",
      alias: chosen.alias,
      sourceIdentity: { ...chosen, configSource: "/" + "界".repeat(8190) },
    },
  });
  expect(
    Buffer.byteLength(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "large",
        method: "session/modelSelect",
        params: input,
      }) + "\n",
    ),
  ).toBeLessThan(MAX_FRAME_BYTES);
  f.rpc.handle("large", "session/modelSelect", input);
  await f.flush();
  expect(f.sessions.selectModel).not.toHaveBeenCalled();
  expect(f.state).toEqual(empty("session-a"));
  expect(f.failOperation).toHaveBeenCalledExactlyOnceWith(
    "large",
    expect.objectContaining({ message: expect.stringContaining("超过64KiB") }),
  );
  const original = f.work[0],
    failure = f.failOperation.mock.calls[0]?.[1];
  if (original === undefined || failure === undefined)
    throw new Error("Original oversize rejection missing");
  expect(jobs.find((job) => job.original === original)?.failure?.reason).toBe(failure);
  expected.set(original, failure);
});

it.each(["owner", "selection"] as const)(
  "does not adopt a target response after the original %s changes",
  async (changed) => {
    const f = fixture();
    f.start();
    f.select();
    let release!: (value: SessionModelTargetResponse) => void;
    const waiting = own(
      new Promise<SessionModelTargetResponse>((done) => {
        release = done;
      }),
    );
    f.sessions.readModelTarget.mockReturnValue(waiting);
    const originalObserver = [...f.observers.keys()][0];
    f.rpc.handle("late", "session/modelTarget", { sessionId: "session-a", alias: chosen.alias });
    expect(f.sessions.readModelTarget).toHaveBeenCalledOnce();
    if (changed === "owner") f.owners.set("session-a", {});
    else f.select("session-b");
    f.frames.length = 0;
    originalObserver?.();
    release({ sessionId: "session-a", target: chosen, source: "configured" });
    await f.flush();
    expect(f.frames).not.toContainEqual(expect.objectContaining({ id: "late" }));
    expect(f.frames).not.toContainEqual(
      expect.objectContaining({
        method: "session/modelChanged",
        params: expect.objectContaining({ sessionId: "session-a" }),
      }),
    );
    expect(f.failOperation).not.toHaveBeenCalled();
    expect(f.sessions.selectModel).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "drains the original model target at EOF (physical close before reply: %s)",
  async (closeBeforeReply) => {
    const f = fixture();
    f.start();
    f.select();
    const errors: unknown[] = [],
      written: string[] = [];
    const stream = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(chunk, _encoding, callback) {
        written.push(String(chunk));
        callback();
      },
    });
    stream.on("error", (error) => {
      errors.push(error);
    });
    const firstClose = own(
      new Promise<void>((done) => {
        stream.once("close", done);
      }),
    );
    const inputEnd = own(
      new Promise<void>((done) => {
        stream.once("end", done);
      }),
    );
    const drain = new ConnectionDrain(stream as unknown as Net.Socket);
    drain.attachDisposal(f.rpc, (error) => {
      errors.push(error);
    });
    f.setDrain(drain);
    let release!: (value: SessionModelTargetResponse) => void;
    const waiting = own(
      new Promise<SessionModelTargetResponse>((done) => {
        release = done;
      }),
    );
    f.sessions.readModelTarget.mockReturnValue(waiting);
    f.rpc.handle("eof-target", "session/modelTarget", { sessionId: "session-a" });
    expect(f.sessions.readModelTarget).toHaveBeenCalledOnce();
    const originalObserver = [...f.observers.keys()][0];
    f.frames.length = 0;
    stream.resume();
    stream.push(null);
    await inputEnd;
    expect(f.observers.size).toBe(0);
    expect(stream.closed).toBe(false);
    originalObserver?.();
    expect(f.frames).toEqual([]);
    if (closeBeforeReply) {
      stream.destroy();
      await firstClose;
    }
    const result = { sessionId: "session-a", target: chosen, source: "global" } as const;
    release(result);
    await f.flush();
    await firstClose;
    expect(stream.closed).toBe(true);
    expect(drain.accepting).toBe(false);
    const frames = closeBeforeReply ? [] : [{ jsonrpc: "2.0", id: "eof-target", result }];
    expect(f.frames).toEqual(frames);
    expect(written.map((line) => JSON.parse(line))).toEqual(frames);
    expect(errors).toEqual([]);
    expect(f.failOperation).not.toHaveBeenCalled();
    expect(f.sessions.readModelTarget).toHaveBeenCalledOnce();
    expect(f.sessions.selectModel).not.toHaveBeenCalled();
  },
);
