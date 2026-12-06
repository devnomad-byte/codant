import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MCP_PROTOCOL_VERSION, McpConnection } from "../src/mcp/client.js";
import type { JsonRpcMessage, McpTransport } from "../src/mcp/transport.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP request fixture");
      failures.push(cause);
      throw cause;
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
interface RequestOwner {
  connection: McpConnection;
  transport: McpTransport;
  handshake: JsonRpcMessage[];
  outcomes: Set<Promise<unknown>>;
  sends: Set<Promise<void>>;
  sendFailures: unknown[];
  expectedDrainFailure?: Error;
  drain?: Promise<void>;
  drainFailure?: unknown;
}
const owners = new Set<RequestOwner>();
const retainedCancellationFailures: RequestOwner[] = [];
let retained: AggregateError | undefined;
let fakeClock = false;

async function fixture(ready = true) {
  let receive: (message: unknown) => void = () => undefined;
  const send = vi.fn<(message: JsonRpcMessage) => Promise<void>>().mockResolvedValue();
  const handshake: JsonRpcMessage[] = [];
  const transport: McpTransport = {
    send: (message) => {
      if (message.method === "initialize" || message.method === "notifications/initialized") {
        handshake.push(message);
        if (ready && message.method === "initialize")
          receive({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            },
          });
        const original = Promise.resolve();
        owner.sends.add(original);
        return original;
      }
      try {
        const original = send(message);
        owner.sends.add(original);
        return original;
      } catch (cause) {
        owner.sendFailures.push(cause);
        throw cause;
      }
    },
    onMessage: (callback) => {
      receive = callback;
    },
    close: vi.fn(),
    diagnostics: "",
  };
  const connection = new McpConnection(transport);
  const owner: RequestOwner = {
    connection,
    transport,
    handshake,
    outcomes: new Set(),
    sends: new Set(),
    sendFailures: [],
  };
  owners.add(owner);
  if (ready) {
    const original = connection.initialize();
    owner.outcomes.add(original);
    await original;
    expect(handshake.map((message) => message.method)).toEqual([
      "initialize",
      "notifications/initialized",
    ]);
    expect(connection.hasTools).toBe(true);
  }
  return {
    owner,
    connection,
    send,
    receive: (message: unknown) => receive(message),
    callTool: (...args: Parameters<McpConnection["callTool"]>) => {
      const original = connection.callTool(...args);
      owner.outcomes.add(original);
      return original;
    },
  };
}

beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size + external.failures.length).toBe(0);
  fakeClock = false;
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      owner.connection.close();
      await Promise.allSettled([...owner.outcomes, ...owner.sends]);
      owner.drain ??= owner.connection.drain();
      const [result] = await Promise.allSettled([owner.drain]);
      if (owner.expectedDrainFailure !== undefined) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          owner.drainFailure = result.reason;
          expect(result.reason).toBe(owner.expectedDrainFailure);
        }
        // Preserve this original failed owner/drain/cause; do not sign it as closed.
        retainedCancellationFailures.push(owner);
      } else if (result.status === "rejected") throw result.reason;
      expect(owner.transport.close).toHaveBeenCalledOnce();
      owners.delete(owner);
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (fakeClock) {
    try {
      expect(vi.getTimerCount()).toBe(0);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP request resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("rejects pre-abort without sending and preserves the final guard cause", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort();
  await expect(f.callTool("write", {}, 20, { signal: controller.signal })).rejects.toMatchObject({
    outcome: "failed",
  });
  const cause = new Error("storage failure");
  await expect(
    f.callTool("write", {}, 20, {
      beforeSend: () => {
        throw cause;
      },
    }),
  ).rejects.toBe(cause);
  expect(f.send).not.toHaveBeenCalled();
  f.connection.close();
});

it("does not send after guard closes the connection or accept a pre-send reply", async () => {
  const f = await fixture();
  await expect(
    f.callTool("write", {}, 20, { beforeSend: () => f.connection.close() }),
  ).rejects.toMatchObject({ outcome: "failed" });
  expect(f.send).not.toHaveBeenCalled();
  const g = await fixture();
  const initializationId = g.owner.handshake[0]?.id;
  if (typeof initializationId !== "number") throw new Error("Missing original initialize ID");
  const beforeSendId = initializationId + 1;
  g.send.mockImplementation((message) => {
    expect(message.id).toBe(beforeSendId);
    g.receive({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: "actual" }] },
    });
    return Promise.resolve();
  });
  await expect(
    g.callTool("write", {}, 20, {
      beforeSend: () => g.receive({ jsonrpc: "2.0", id: beforeSendId, result: { content: [] } }),
    }),
  ).resolves.toMatchObject({ content: [{ text: "actual" }] });
  g.connection.close();
});

it.each(["abort", "timeout"])(
  "%s releases pending before best-effort cancellation and ignores late results",
  async (kind) => {
    vi.useFakeTimers();
    fakeClock = true;
    const f = await fixture();
    const controller = new AbortController();
    const cancellationFailure = new Error("cancel send failure");
    f.owner.expectedDrainFailure = cancellationFailure;
    f.send.mockImplementation((message) => {
      if (message.method === "notifications/cancelled") throw cancellationFailure;
      return Promise.resolve();
    });
    const result = f.callTool("write", {}, 10, { signal: controller.signal });
    const requestId = f.send.mock.calls[0]?.[0].id;
    expect(typeof requestId).toBe("number");
    const assertion = expect(result).rejects.toMatchObject({
      outcome: "unknown",
      requestId,
      timedOut: kind === "timeout",
    });
    if (kind === "abort") controller.abort();
    else await vi.advanceTimersByTimeAsync(10);
    await assertion;
    f.receive({ jsonrpc: "2.0", id: requestId, result: { content: [] } });
    controller.abort();
    expect(f.send.mock.calls.map(([message]) => message.method)).toEqual([
      "tools/call",
      "notifications/cancelled",
    ]);
    expect(f.send.mock.calls[1]?.[0].params).toMatchObject({ requestId });
    expect(vi.getTimerCount()).toBe(0);
    f.connection.close();
  },
);

it.each(["sync", "async"])(
  "a %s send failure is unknown, but cannot replace a valid inline response",
  async (kind) => {
    const f = await fixture();
    let reply = false;
    f.send.mockImplementation((message) => {
      if (reply)
        f.receive({ jsonrpc: "2.0", id: message.id, result: { content: [], isError: true } });
      if (kind === "sync") throw new Error("send failure");
      return Promise.reject(new Error("send failure"));
    });
    await expect(f.callTool("write", {}, 20)).rejects.toMatchObject({
      outcome: "unknown",
    });
    reply = true;
    const actual = await f.callTool("write", {}, 20);
    const requestId = f.send.mock.calls.at(-1)?.[0].id;
    expect(typeof requestId).toBe("number");
    expect(actual).toEqual({
      content: [],
      isError: true,
      rawResult: { content: [], isError: true },
      requestId,
    });
    f.connection.close();
  },
);

it.each([
  { result: undefined },
  { result: {} },
  { result: { content: [], isError: "false" } },
  { result: { content: [] }, error: { code: -1, message: "both" } },
  { error: { code: -32603, message: "internal failure" } },
  { error: { code: "invalid", message: "invalid" } },
  { jsonrpc: "1.0", result: { content: [] } },
])("invalid or RPC error response remains unknown: %j", async (fields) => {
  const f = await fixture();
  f.send.mockImplementation((message) => {
    f.receive({ jsonrpc: "2.0", id: message.id, ...fields });
    return Promise.resolve();
  });
  await expect(f.callTool("write", {}, 20)).rejects.toMatchObject({
    outcome: "unknown",
  });
  f.connection.close();
});

it("connection close is unknown after send and initialization timeout sends no cancellation", async () => {
  vi.useFakeTimers();
  fakeClock = true;
  const f = await fixture();
  const result = f.callTool("write", {}, 10);
  const assertion = expect(result).rejects.toMatchObject({ outcome: "unknown" });
  f.connection.close();
  await assertion;
  const g = await fixture(false);
  const initializing = g.connection.initialize(10);
  g.owner.outcomes.add(initializing);
  const init = expect(initializing).rejects.toMatchObject({
    message: "MCP initialize timed out",
    outcome: "unknown",
    timedOut: true,
    requestId: g.owner.handshake[0]?.id,
  });
  await vi.advanceTimersByTimeAsync(10);
  await init;
  expect(g.owner.handshake.map((message) => message.method)).toEqual(["initialize"]);
  expect(g.send).not.toHaveBeenCalled();
  g.connection.close();
});
