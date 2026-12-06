import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestSchema, responseSchema } from "@codant/api/protocol";
import { ConnectionProtocol } from "../../api/src/protocol-initialization.js";
import { BridgeClient } from "../src/bridge-client.js";
import type { BridgeStatus } from "../src/bridge-client.js";
import { BridgeCallError } from "../src/bridge-rpc-owner.js";

interface RamSocket extends EventEmitter {
  readyState: number;
  writes: number;
  callbacks: number;
  pendingCallbacks: number;
  closeRequests: number;
}
const ram = vi.hoisted(() => ({
  created: undefined as ((socket: RamSocket) => void) | undefined,
  frame: undefined as ((socket: RamSocket, frame: string) => void) | undefined,
  reads: 0,
  readerCloses: 0,
}));

// The sole socket constructor and private-record reader are RAM. No actual WS or record IO.
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: class extends EventEmitter implements RamSocket {
      static OPEN = 1;
      readyState = 0;
      writes = 0;
      callbacks = 0;
      pendingCallbacks = 0;
      closeRequests = 0;
      constructor(url: string, options: { headers: { Authorization: string } }) {
        super();
        expect(url).toBe("ws://127.0.0.1:44444");
        expect(options.headers.Authorization).toBe("Bearer RAM-NONSECRET");
        if (ram.created === undefined) throw new Error("No owned RAM socket gate");
        ram.created(this);
      }
      send(frame: string, options: unknown, callback: (cause?: Error | null) => void): void {
        expect(options).toEqual({ binary: false, compress: false });
        if (++this.writes > 18) throw new Error("RAM initialization request limit exceeded");
        this.pendingCallbacks++;
        try {
          callback(null);
        } finally {
          this.callbacks++;
          this.pendingCallbacks--;
        }
        if (ram.frame === undefined) throw new Error("No owned RAM service");
        ram.frame(this, frame);
      }
      close(): void {
        this.closeRequests++;
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close");
      }
    },
  };
});
vi.mock("@codant/api/ide-record-reader", () => ({
  createIdeBridgeRecordReader(path: string) {
    expect(path).toBe("C:\\RAM\\selected\\ide-bridge.json");
    let closing: Promise<void> | undefined;
    return {
      async read() {
        expect(closing).toBeUndefined();
        expect(++ram.reads).toBe(1);
        return {
          instanceId: "11111111-1111-4111-8111-111111111111",
          port: 44444,
          token: "RAM-NONSECRET",
        };
      },
      close() {
        if (closing === undefined) {
          ram.readerCloses++;
          closing = Promise.resolve();
        }
        return closing;
      },
    };
  },
}));

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Mode = "base14" | "legacy" | "rejected" | "unknown";
const instanceId = "11111111-1111-4111-8111-111111111111";
const base = { protocolVersion: "0.14", requestPermissionCeiling: true, nonInteractive: false };
const probes: Record<string, unknown>[] = [
  {
    requestMemoryUsage: true,
    requestModelCapacity: true,
    requestTaskHistory: true,
    requestTaskChanges: true,
  },
  { requestModelCapacity: true, requestTaskHistory: true, requestTaskChanges: true },
  { requestMemoryUsage: true, requestTaskHistory: true, requestTaskChanges: true },
  { requestTaskHistory: true, requestTaskChanges: true },
  { requestMemoryUsage: true, requestModelCapacity: true, requestTaskChanges: true },
  { requestModelCapacity: true, requestTaskChanges: true },
  { requestMemoryUsage: true, requestTaskChanges: true },
  { requestTaskChanges: true },
  { requestMemoryUsage: true, requestModelCapacity: true, requestTaskHistory: true },
  { requestModelCapacity: true, requestTaskHistory: true },
  { requestMemoryUsage: true, requestTaskHistory: true },
  { requestTaskHistory: true },
  { requestMemoryUsage: true, requestModelCapacity: true },
  { requestModelCapacity: true },
  { requestMemoryUsage: true },
].map((fields) => ({ ...base, ...fields }));
probes.push(base);

const owners: { bridge: BridgeClient; socket: () => RamSocket | undefined }[] = [];
const remoteDetail = "RAM-UNTRUSTED-SUBSCRIPTION-DETAIL";
const subscriptionFailure = "审批终态订阅未确认；请检查后台服务后重新连接。";
function fixture(
  mode: Mode,
  subscription: "ack" | "invalid" | "transport" | -32601 | -32001 | -32002 = -32601,
  readOnlyHistory = false,
  historyAvailable = true,
) {
  const created = gate<RamSocket>();
  const terminal = gate<{ status: BridgeStatus; cause: unknown }>();
  const originalFailure = new Error("Original RAM transport failure");
  const requests: unknown[] = [];
  const methods: string[] = [];
  const errors: number[] = [];
  const rejections: unknown[] = [];
  const statuses: { status: BridgeStatus; detail: string | undefined; cause: unknown }[] = [];
  let socket: RamSocket | undefined;
  let approvals = 0;
  let subscriptions = 0;
  const closures: unknown[] = [];
  const respond = (value: unknown): void => {
    if (socket === undefined) throw new Error("RAM socket not created");
    const response = responseSchema.parse(value);
    socket.emit("message", Buffer.from(JSON.stringify(response)), false);
  };
  const protocol = new ConnectionProtocol({
    instanceId,
    available: () => ({
      runtime: true,
      history: historyAvailable,
      shutdown: true,
      submission: true,
      queries: true,
      skills: true,
      mcp: true,
      exec: true,
      imageInput: true,
      network: true,
      huntPlan: true,
      huntArtifacts: true,
      fileSuggestions: true,
      fileInput: true,
      init: true,
      taskPlan: true,
      sessionPlan: true,
      sessionUsage: true,
      workspaceDiff: true,
      taskObservation: true,
      permissionCeiling: true,
      inputQueue: mode === "base14",
      memoryUsage: false,
      desktop: false,
      commandRules: false,
      modelCapacity: false,
      taskHistory: false,
      taskChanges: false,
    }),
    connectApprovals: () => {
      approvals++;
    },
    onInitialized() {},
    send: (value) => {
      respond(value);
      return true;
    },
    fail: (id, code, message) => {
      errors.push(code);
      respond({ jsonrpc: "2.0", id, error: { code, message } });
    },
    failOperation: (_id, cause) => {
      throw cause;
    },
  });
  ram.created = (value) => {
    socket = value;
    created.resolve(value);
  };
  ram.frame = (current, frame) => {
    expect(current).toBe(socket);
    const request = requestSchema.parse(JSON.parse(frame));
    methods.push(request.method);
    if (readOnlyHistory && request.method.startsWith("session/")) {
      expect(protocol.initialized).toBe(true);
      expect(protocol.nonInteractive).toBe(true);
      respond({
        jsonrpc: "2.0",
        id: request.id,
        result: { method: request.method, params: request.params },
      });
      return;
    }
    if (request.method === "approval/subscribe") {
      subscriptions++;
      expect(protocol.initialized).toBe(true);
      expect(request.params).toEqual({});
      if (subscription === "transport") {
        current.emit("error", new Error(remoteDetail));
        return;
      }
      respond({
        jsonrpc: "2.0",
        id: request.id,
        ...(typeof subscription === "number"
          ? { error: { code: subscription, message: remoteDetail, data: { detail: remoteDetail } } }
          : {
              result:
                subscription === "ack"
                  ? { subscribed: true }
                  : { subscribed: false, detail: remoteDetail },
            }),
      });
      return;
    }
    expect(request.method).toBe("daemon/initialize");
    if (request.id === undefined) throw new Error("RAM request needs its original ID");
    const params = request.params;
    if (typeof params !== "object" || params === null || !("protocolVersion" in params))
      throw new Error("RAM initialization needs an explicit protocol version");
    requests.push(params);
    if (params.protocolVersion === "0.13" && mode === "unknown") {
      current.emit("error", originalFailure);
    } else if (params.protocolVersion === "0.13" && mode === "rejected") {
      const error = { code: -32001, message: "RAM legacy version rejected" };
      rejections.push(error);
      respond({ jsonrpc: "2.0", id: request.id, error });
    } else {
      protocol.initialize(request.id, params);
    }
  };
  const bridge = new BridgeClient(
    "C:\\RAM\\selected\\ide-bridge.json",
    {
      onStatus: (status, detail, cause) => {
        statuses.push({ status, detail, cause });
        if (status === "connected" || status === "disconnected")
          terminal.resolve({ status, cause });
      },
      onSessionEvent: () => {
        throw new Error("Unexpected RAM session event");
      },
      onSwarmEvent: () => {
        throw new Error("Unexpected RAM swarm event");
      },
      onApprovalRequest: () => {
        throw new Error("Unexpected RAM approval request");
      },
      onApprovalClosed: (value) => closures.push(value),
    },
    readOnlyHistory ? { readOnlyHistory } : undefined,
  );
  owners.push({ bridge, socket: () => socket });
  return {
    bridge,
    protocol,
    requests,
    methods,
    errors,
    rejections,
    statuses,
    originalFailure,
    approvals: () => approvals,
    subscriptions: () => subscriptions,
    writes: () => socket?.writes,
    closures,
    notify: (params: unknown, method = "approval/closed") => {
      if (socket === undefined) throw new Error("RAM socket missing");
      socket.emit(
        "message",
        Buffer.from(JSON.stringify({ jsonrpc: "2.0", method, params })),
        false,
      );
    },
    disconnect() {
      if (socket === undefined) throw new Error("RAM socket missing");
      socket.emit("error", originalFailure);
    },
    async start() {
      bridge.connect();
      const current = await created.promise;
      current.readyState = 1;
      current.emit("open");
      return terminal.promise;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  ram.reads = 0;
  ram.readerCloses = 0;
});

describe("DDD31 restricted history negotiation", () => {
  const init = { ...base, nonInteractive: true };

  it("negotiates only read-only history and closes without reconnecting", async () => {
    const f = fixture("base14", "ack", true);
    expect(await f.start()).toEqual({ status: "connected", cause: undefined });
    expect(f.requests).toEqual([init]);
    expect(f.protocol.nonInteractive).toBe(true);
    expect(f.bridge.readOnlyHistory).toBe(true);
    expect(f.bridge.negotiated).toEqual({
      instanceId,
      protocolVersion: "0.14",
      capabilities: ["session/history"],
    });
    expect(f.bridge.inputQueue).toBeUndefined();
    expect(f.bridge.capacity).toBeUndefined();
    expect(() => f.bridge.observe("session/state", () => undefined)).toThrow();
    expect(() => f.bridge.captureInputViewOwner()).toThrow();

    const denied = [
      "daemon/initialize",
      "session/start",
      "session/attach",
      "session/historyImage",
      "session/send-submission",
      "approval/subscribe",
      "approval/respond",
    ];
    for (const method of denied)
      await expect(f.bridge.call(method, {})).rejects.toMatchObject({ kind: "not_sent" });
    expect(f.methods).toEqual(["daemon/initialize"]);

    const allowed = [
      "session/catalog",
      "session/historyOpen",
      "session/historyRead",
      "session/historyClose",
    ];
    for (const method of allowed)
      await expect(f.bridge.call(method, {})).resolves.toEqual({ method, params: {} });
    f.notify({}, "approval/request");
    f.notify({ approvalId: "original", status: "settled", decision: "abort" });
    f.notify({}, "session/event");
    expect(f.closures).toEqual([]);
    expect(f.bridge.connected).toBe(true);

    f.disconnect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.bridge.connected).toBe(false);
    expect(f.statuses.map(({ status }) => status)).toEqual([
      "connecting",
      "connected",
      "disconnected",
    ]);
    expect(f.subscriptions()).toBe(0);
    expect(f.methods).toEqual(["daemon/initialize", ...allowed]);
  });

  it.each([
    ["legacy", true],
    ["base14", false],
  ] as const)(
    "refuses %s with history capability %s without a fallback",
    async (mode, historyAvailable) => {
      const f = fixture(mode, "ack", true, historyAvailable);
      expect((await f.start()).status).toBe("disconnected");
      expect(f.requests).toEqual([init]);
      expect(f.methods).toEqual(["daemon/initialize"]);
      expect(f.bridge.connected).toBe(false);
      expect(f.bridge.negotiated).toBeUndefined();
      expect(f.subscriptions()).toBe(0);
    },
  );
});
afterEach(async () => {
  try {
    for (const owner of owners) {
      const closing = owner.bridge.close();
      expect(owner.bridge.close()).toBe(closing);
      await closing;
      const socket = owner.socket();
      if (socket !== undefined) {
        expect(socket.readyState).toBe(3);
        expect(socket.closeRequests).toBe(1);
        expect(socket.callbacks).toBe(socket.writes);
        expect(socket.pendingCallbacks).toBe(0);
      }
      expect(owner.bridge.connected).toBe(false);
    }
    expect(ram.reads).toBe(1);
    expect(ram.readerCloses).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    owners.length = 0;
    ram.created = undefined;
    ram.frame = undefined;
    vi.useRealTimers();
  }
});

describe("DDD31 original IDE initialization negotiation", () => {
  it.each(["ack", -32601] as const)(
    "subscribes approval closure once before ready and fences legacy outcome %s",
    async (subscription) => {
      const f = fixture("base14", subscription);
      expect(await f.start()).toEqual({ status: "connected", cause: undefined });
      expect(f.subscriptions()).toBe(1);
      const notice = { approvalId: "original", status: "settled", decision: "abort" };
      f.notify(notice);
      expect(f.closures).toEqual(subscription === "ack" ? [notice] : []);
      expect(f.bridge.connected).toBe(true);
    },
  );
  it.each(["invalid", -32001, -32002, "transport"] as const)(
    "keeps approval subscription failure %s out of ready without exposing remote details",
    async (subscription) => {
      const f = fixture("base14", subscription);
      const result = await f.start();
      expect(result.status).toBe("disconnected");
      expect(result.cause).toBeInstanceOf(Error);
      expect((result.cause as Error).message).toBe(subscriptionFailure);
      expect((result.cause as Error).cause).toBeUndefined();
      expect(f.statuses.filter((entry) => entry.status === "disconnected")).toEqual([
        { status: "disconnected", detail: subscriptionFailure, cause: result.cause },
      ]);
      expect(f.statuses.some((entry) => entry.status === "connected")).toBe(false);
      expect(f.subscriptions()).toBe(1);
      expect(f.bridge.connected).toBe(false);
      expect(f.bridge.negotiated).toBeUndefined();
      expect(f.bridge.inputQueue).toBeUndefined();
      expect(f.bridge.capacity).toBeUndefined();
      const writes = f.writes();
      await expect(f.bridge.call("session/start", {})).rejects.toMatchObject({ kind: "not_sent" });
      expect(f.writes()).toBe(writes);
      f.notify({ approvalId: "original", status: "settled", decision: "abort" });
      expect(f.closures).toEqual([]);
    },
  );
  it("continues fifteen explicit optional-feature rejections to the same interactive base .14", async () => {
    const f = fixture("base14");
    expect(await f.start()).toEqual({ status: "connected", cause: undefined });
    expect(f.requests).toEqual(probes);
    expect(f.errors).toEqual(Array(15).fill(-32001));
    expect(f.approvals()).toBe(1);
    expect(f.protocol.nonInteractive).toBe(false);
    expect(f.bridge.negotiated).toMatchObject({
      instanceId,
      protocolVersion: "0.14",
      supportsInputQueue: true,
    });
    expect(f.bridge.connected).toBe(true);
  });

  it.each(["legacy", "rejected", "unknown"] as const)(
    "stops at the original .13 outcome: %s",
    async (mode) => {
      const f = fixture(mode);
      const outcome = await f.start();
      expect(f.requests).toEqual([...probes, { protocolVersion: "0.13" }]);
      expect(f.errors).toEqual(Array(16).fill(-32001));
      if (mode === "legacy") {
        expect(outcome).toEqual({ status: "connected", cause: undefined });
        expect(f.approvals()).toBe(1);
        expect(f.bridge.negotiated).toMatchObject({
          instanceId,
          protocolVersion: "0.13",
          supportsInputQueue: false,
        });
        expect(f.bridge.connected).toBe(true);
      } else {
        expect(outcome.status).toBe("disconnected");
        expect(outcome.cause).toBeInstanceOf(BridgeCallError);
        const failure = outcome.cause as BridgeCallError;
        expect(failure.kind).toBe(mode === "rejected" ? "rejected" : "unknown");
        if (mode === "unknown") expect(failure.cause).toBe(f.originalFailure);
        else expect(failure.cause).toEqual(f.rejections[0]);
        expect(f.approvals()).toBe(0);
        expect(f.bridge.negotiated).toBeUndefined();
        expect(f.bridge.connected).toBe(false);
      }
    },
  );
});
