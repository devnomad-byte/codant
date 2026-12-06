import type { ModelClient } from "@codant/core/model";
import { afterEach, expect, it, vi } from "vitest";

import { ModelRequests } from "../src/model-rpc.js";
import { createModelStatusClient } from "../src/model-status-client.js";
import {
  modelListDetailedResponseSchema,
  modelListResponseSchema,
  type ModelListItem,
} from "../src/model-list-protocol.js";
import { bootstrapDaemon } from "../../cli/src/tui/daemon-bootstrap.js";
import type { TuiDaemonClient } from "../../cli/src/tui/connection.js";

// Only list data and the wire are RAM ports. Host paging, strict schemas, aggregation
// and the real TUI bootstrap remain production code. No daemon/socket/FS/model runs.
vi.mock("@codant/core/model", () => ({
  runSmoke: () => {
    throw new Error("model execution forbidden");
  },
}));
vi.mock("../../cli/src/daemon-spawn.js", () => ({
  ensureDaemon: () => {
    throw new Error("process execution forbidden");
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function model(index: number): ModelListItem {
  return {
    alias: "fixture/" + String(index).padStart(5, "0"),
    provider: "fixture",
    model: "model-" + index,
    wire: "openai-chat-completions",
    baseUrl: "https://models.invalid/v1",
    credential: "none",
    envNames: [],
    contextWindow: 8192,
    capabilities: ["streaming"],
    isDefault: index === 499,
    credentialStatus: { source: "none", verification: "configured-unverified" },
  };
}
type Frame = {
  jsonrpc: "2.0";
  id: string | null;
  result?: unknown;
  error?: { code: number; message: string };
};
class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
function host(initial: ModelListItem[]) {
  let rows = initial,
    serial = 0,
    current = true;
  const frames: Frame[] = [],
    calls: Record<string, unknown>[] = [];
  const pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  let activeId = "";
  const send = (value: unknown): boolean => {
    const frame = JSON.parse(JSON.stringify(value)) as Frame;
    expect(Buffer.byteLength(JSON.stringify(frame) + "\n")).toBeLessThanOrEqual(48 * 1024);
    frames.push(frame);
    const waiter = pending.get(frame.id ?? activeId);
    if (waiter === undefined) throw new Error("unexpected RAM response");
    pending.delete(frame.id ?? activeId);
    if (frame.error === undefined) waiter.resolve(frame.result);
    else waiter.reject(new RpcError(frame.error.code, frame.error.message));
    return true;
  };
  const requests = new ModelRequests({
    // The real ModelClient would read configuration; only this read-only source is replaced.
    modelClient: { list: async () => rows } as unknown as ModelClient,
    run: (operation, failed) => {
      void operation().catch(failed);
    },
    send,
    fail: (id, code, message) => {
      send({ jsonrpc: "2.0", id, error: { code, message } });
    },
    failOperation: (id, error) => {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : "RAM failure" },
      });
    },
  });
  const call = (method: string, params: Record<string, unknown>, id = "model-" + ++serial) => {
    calls.push(params);
    activeId = id;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      expect(requests.handle(id, method, params)).toBe(true);
    });
  };
  return {
    call,
    calls,
    frames,
    replace: (value: ModelListItem[]) => {
      rows = value;
    },
    disconnect: () => {
      current = false;
    },
    isCurrent: () => current,
    rpcCode: (error: unknown) => (error instanceof RpcError ? error.code : undefined),
  };
}

it("pages a large directory through the actual host/client before the TUI creates its session", async () => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network forbidden");
  });
  const source = Array.from({ length: 500 }, (_, index) => model(499 - index));
  const rpc = host(source),
    client = createModelStatusClient(rpc);
  const states: unknown[] = [],
    events: unknown[] = [];
  const initializeSession = vi.fn(async () => ({ client: daemon, sessionId: "ram-session" }));
  const daemon = {
    connected: true,
    reconnectAttempt: 0,
    connect: async () => undefined,
    initialize: async () => undefined,
    busSubscribe: async () => undefined,
    modelList: () => client.list(),
  } as unknown as TuiDaemonClient;
  await bootstrapDaemon({
    client: daemon,
    continueLast: false,
    initializeSession,
    updateState: (state) => {
      states.push(state);
    },
    emit: (event) => {
      events.push(event);
    },
    getSessionId: () => "ram-session",
    isCurrent: rpc.isCurrent,
  });
  expect(initializeSession).toHaveBeenCalledOnce();
  expect(states).toContainEqual({ model: "fixture/00499" });
  expect(events).toHaveLength(1);
  expect(rpc.calls.length).toBeGreaterThan(1);
  expect(rpc.calls[0]).toMatchObject({ paginate: true, includeCredentialStatus: true });
  const emitted = rpc.frames.flatMap(
    (frame) => (frame.result as { models: ModelListItem[] }).models,
  );
  expect(emitted.map((entry) => entry.alias)).toEqual(source.map((entry) => entry.alias).sort());
  expect(new Set(emitted.map((entry) => entry.alias)).size).toBe(500);

  const small = host([model(0)]);
  const legacy = modelListResponseSchema.parse(await small.call("model/list", {}));
  expect(legacy.models[0]).not.toHaveProperty("credentialStatus");
  modelListDetailedResponseSchema.parse(
    await small.call("model/list", { includeCredentialStatus: true }),
  );
  await expect(rpc.call("model/list", {})).rejects.toBeInstanceOf(RpcError);
  const huge = host([{ ...model(0), alias: "x".repeat(60 * 1024) }]);
  await expect(createModelStatusClient(huge).list()).rejects.toBeInstanceOf(RpcError);
  expect(huge.frames.at(-1)?.error).toBeDefined();
  await expect(
    small.call(
      "model/list",
      { paginate: true, includeCredentialStatus: true },
      "x".repeat(50 * 1024),
    ),
  ).rejects.toBeInstanceOf(RpcError);
  expect(small.frames.at(-1)?.id).toBeNull();
});

it("rejects changed revisions, middle-page errors and disconnection instead of exposing a partial directory", async () => {
  for (const failure of ["revision", "rpc", "disconnect"] as const) {
    const rpc = host(Array.from({ length: 500 }, (_, index) => model(index)));
    const methods: Record<string, unknown>[] = [];
    const client = createModelStatusClient({
      ...rpc,
      call: async (method, params) => {
        methods.push(params);
        if (methods.length === 2) {
          if (failure === "rpc") throw new RpcError(-32602, "later-page error");
          if (failure === "revision") rpc.replace([model(0)]);
        }
        const result = await rpc.call(method, params);
        if (failure === "disconnect" && methods.length === 2) rpc.disconnect();
        return result;
      },
    });
    await expect(client.list()).rejects.toThrow();
    expect(methods).toHaveLength(2);
    expect(methods.every((params) => params.paginate === true)).toBe(true);
  }
});

it("falls back only on the initial parameter rejection and rejects inconsistent page progress", async () => {
  // Construct the actual strict old response by projection, not by relaxing its parser.
  const old = host([model(0)]);
  const oldResponse = await old.call("model/list", {});
  const calls: Record<string, unknown>[] = [];
  const fallback = createModelStatusClient({
    isCurrent: () => true,
    rpcCode: (error) => (error instanceof RpcError ? error.code : undefined),
    call: async (_method, params) => {
      calls.push(params);
      if (Object.keys(params).length > 0) throw new RpcError(-32602, "old params");
      return oldResponse;
    },
  });
  expect(await fallback.list()).toEqual(oldResponse);
  expect(calls).toEqual([
    { paginate: true, includeCredentialStatus: true },
    { includeCredentialStatus: true },
    {},
  ]);
  const rpc = host(Array.from({ length: 500 }, (_, index) => model(index)));
  let first: unknown,
    count = 0;
  const repeated = createModelStatusClient({
    ...rpc,
    call: async (method, params) => {
      count += 1;
      if (count > 1) return first;
      first = await rpc.call(method, params);
      return first;
    },
  });
  await expect(repeated.list()).rejects.toThrow();
  expect(count).toBe(2);
});
