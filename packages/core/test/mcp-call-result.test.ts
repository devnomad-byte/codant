import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpSchemaOwner } from "../dist/mcp/schema-owner.js";
import { McpManager } from "../src/mcp/manager.js";
import { MCP_PROTOCOL_VERSION, protocolRecord } from "../src/mcp/protocol.js";
import type { JsonRpcMessage } from "../src/mcp/contracts.js";

// Only relocate the same fixed ESM owner/Worker; schema execution and shutdown remain real.
vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));
const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP call fixture");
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
const managers = new Set<McpManager>(),
  schemas = new Set<McpSchemaOwner>();
const operations = new Set<Promise<unknown>>(),
  held = new Set<Promise<Response>>();
const listeners = new Set<() => void>();
const bodies = new Set<{
  sourceClosed: boolean;
  body?: ReadableStream<Uint8Array>;
  response: Response;
}>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  if (
    managers.size ||
    schemas.size ||
    operations.size ||
    held.size ||
    listeners.size ||
    bodies.size
  )
    throw new Error("Original MCP call fixture retained");
  const root = mkdtempSync(join(tmpdir(), "codant-mcp-call-"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "missing-auth.toml"));
  vi.stubGlobal("fetch", external.deny);
  const original = McpSchemaOwner.prototype.run;
  vi.spyOn(McpSchemaOwner.prototype, "run").mockImplementation(function (
    this: McpSchemaOwner,
    ...args
  ) {
    schemas.add(this);
    const running = original.apply(this, args);
    operations.add(running);
    void running.catch(() => undefined);
    return running;
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of [...managers, ...schemas]) {
    try {
      owner.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled(operations);
  for (const owner of [...managers, ...schemas]) {
    try {
      await owner.drain();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const schema of schemas) {
    try {
      expect(schema.state.status).toBe("closed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const owner of bodies)
    if (
      !owner.sourceClosed ||
      (owner.response.body !== null && (owner.body?.locked || !owner.response.bodyUsed))
    )
      failures.push(new Error("Original RAM response has not closed and released"));
  if (held.size || listeners.size)
    failures.push(new Error("Original held fetch/listener retained"));
  failures.push(...external.failures);
  if (vi.isFakeTimers()) {
    try {
      expect(vi.getTimerCount()).toBe(0);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length) {
    retained = new AggregateError(failures, "Original MCP call owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  managers.clear();
  schemas.clear();
  operations.clear();
  bodies.clear();
  external.failures.length = 0;
  if (vi.isFakeTimers()) vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}); // D fixture files and failed ownership evidence are never deleted or force-cleared.

function server(session: string) {
  const state = {
    result: { content: [{ type: "text", text: "written" }] } as unknown,
    hold: false,
    requestId: undefined as number | undefined,
    dispatched: undefined as (() => void) | undefined,
  };
  const send = vi.fn((message: JsonRpcMessage, init: RequestInit): Promise<Response> => {
    if (message.id === undefined) {
      if (
        message.method !== "notifications/initialized" &&
        !(
          message.method === "notifications/cancelled" &&
          protocolRecord(message.params) &&
          message.params.requestId === state.requestId
        )
      )
        return external.deny();
      const response = new Response(null, { status: 202 });
      bodies.add({ sourceClosed: true, response });
      return Promise.resolve(response);
    }
    if (typeof message.id !== "number" || !Number.isSafeInteger(message.id)) return external.deny();
    let result: unknown;
    if (message.method === "initialize")
      result = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "memory", version: "1" },
      };
    else if (message.method === "tools/list")
      result = { ttlMs: 60000, tools: [{ name: "write", inputSchema: { type: "object" } }] };
    else if (message.method === "tools/call") {
      if (
        !protocolRecord(message.params) ||
        message.params.name !== "write" ||
        !protocolRecord(message.params.arguments) ||
        Object.keys(message.params.arguments).length
      )
        return external.deny();
      state.requestId = message.id;
      if (state.hold) {
        const signal = init.signal;
        if (!signal) return external.deny();
        signal.throwIfAborted();
        const pending = new Promise<Response>((_resolve, reject) => {
          const aborted = (): void => {
            signal.removeEventListener("abort", aborted);
            listeners.delete(aborted);
            reject(signal.reason);
          };
          listeners.add(aborted);
          signal.addEventListener("abort", aborted, { once: true });
          if (signal.aborted) aborted();
        });
        held.add(pending);
        operations.add(pending);
        void pending.then(
          () => held.delete(pending),
          () => held.delete(pending),
        );
        state.dispatched?.();
        return pending;
      }
      result = state.result;
    } else return external.deny();
    const body = new ReadableStream<Uint8Array>({
      start(sink) {
        sink.enqueue(
          new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })),
        );
        sink.close();
      },
    });
    const response = new Response(body, {
      headers: {
        "content-type": "application/json",
        ...(message.method === "initialize" ? { "mcp-session-id": session } : {}),
      },
    });
    bodies.add({ sourceClosed: true, body, response });
    return Promise.resolve(response);
  });
  return { session, send, state };
}

async function fixture() {
  const first = server("fixture-first"),
    second = server("fixture-second"),
    connections = [first, second];
  let next = 0;
  const fetchImpl: typeof fetch = (input, init) => {
    const session = new Headers(init?.headers).get("mcp-session-id");
    if (String(input) === "https://mcp.fixture.invalid/server" && init?.method === "DELETE") {
      if (
        init.body !== undefined ||
        init.redirect !== "error" ||
        !connections.some((entry) => entry.session === session)
      )
        return external.deny();
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (
      String(input) !== "https://mcp.fixture.invalid/server" ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    )
      return external.deny();
    init.signal?.throwIfAborted();
    const message: unknown = JSON.parse(init.body);
    if (!protocolRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
      return external.deny();
    const current =
      message.method === "initialize"
        ? connections[next++]
        : connections.find((entry) => entry.session === session);
    if (!current || (message.method === "initialize" && session !== null)) return external.deny();
    return current.send({ ...message, jsonrpc: "2.0" }, init);
  };
  const manager = new McpManager(fetchImpl);
  managers.add(manager);
  const call = manager.callResult.bind(manager),
    reconnect = manager.reconnect.bind(manager);
  vi.spyOn(manager, "callResult").mockImplementation((...args) => {
    const original = call(...args);
    operations.add(original);
    void original.catch(() => undefined);
    return original;
  });
  vi.spyOn(manager, "reconnect").mockImplementation((...args) => {
    const original = reconnect(...args);
    operations.add(original);
    void original.catch(() => undefined);
    return original;
  });
  const connecting = manager.connectOne("server", {
    url: "https://mcp.fixture.invalid/server",
    protocol_mode: "legacy",
  });
  operations.add(connecting);
  expect(await connecting).toBe(true);
  first.send.mockClear();
  second.send.mockClear();
  const tools = manager.tools();
  expect(tools).toHaveLength(1);
  const name = tools[0]?.name;
  if (name === undefined) throw new Error("Original published MCP tool missing");
  expect(manager.resolveTool(name)).toMatchObject({ server: "server", rawTool: "write" });
  return { manager, first, second, name };
}

it("preserves successful and failed tool receipts and classifies invalid results as unknown", async () => {
  const f = await fixture();
  expect(await f.manager.callResult(f.name, "{}")).toMatchObject({
    output: "written",
    outcome: "succeeded",
    result: { content: [{ type: "text", text: "written" }] },
    rawResult: f.first.state.result,
    requestId: expect.any(Number),
    outputValidation: "not_declared",
  });
  f.first.state.result = { content: [{ type: "text", text: "partial failure" }], isError: true };
  expect(await f.manager.callResult(f.name, "{}")).toMatchObject({
    output: "错误：partial failure",
    outcome: "failed",
    result: { isError: true },
    rawResult: f.first.state.result,
    requestId: expect.any(Number),
  });
  f.first.state.result = {};
  expect(await f.manager.callResult(f.name, "{}")).toMatchObject({
    outcome: "unknown",
    output: expect.stringContaining("核查"),
    rawResult: {},
    requestId: expect.any(Number),
  });
  expect(f.first.send).toHaveBeenCalledTimes(3);
  f.manager.close();
});

it.each(["null", "[]", "1", "bad"])(
  "rejects non-object arguments before sending: %s",
  async (args) => {
    const f = await fixture();
    f.first.send.mockClear();
    expect(await f.manager.callResult(f.name, args)).toMatchObject({ outcome: "failed" });
    expect(f.first.send).not.toHaveBeenCalled();
    f.manager.close();
  },
);

it("binds immutable server/tool/connection identity and rejects old approval after reconnect", async () => {
  const f = await fixture();
  const selected = f.manager.resolveTool(f.name);
  if (selected === undefined) throw new Error("Original MCP selection missing");
  expect(selected).toMatchObject({
    server: "server",
    rawTool: "write",
    connectionId: expect.any(String),
  });
  expect(Object.isFrozen(selected)).toBe(true);
  await f.manager.reconnect("server");
  expect(f.manager.resolveTool(f.name)?.connectionId).not.toBe(selected?.connectionId);
  f.second.send.mockClear();
  expect(
    await f.manager.callResult(f.name, "{}", 100, { expectedConnectionId: selected.connectionId }),
  ).toMatchObject({ outcome: "failed" });
  expect(f.second.send).not.toHaveBeenCalled();
  expect(await f.manager.call(f.name, "{}")).toBe("written");
  f.manager.close();
});

it("rechecks actual connection after final guard, preserves original guard errors and pre-abort", async () => {
  const f = await fixture();
  const cause = new Error("storage failure");
  f.first.send.mockClear();
  await expect(
    f.manager.callResult(f.name, "{}", 100, {
      beforeSend: () => {
        throw cause;
      },
    }),
  ).rejects.toBe(cause);
  expect(f.first.send).not.toHaveBeenCalled();
  let refreshed = Promise.resolve(false);
  expect(
    await f.manager.callResult(f.name, "{}", 100, {
      beforeSend: () => {
        refreshed = f.manager.reconnect("server");
      },
    }),
  ).toMatchObject({ outcome: "failed" });
  await refreshed;
  expect(f.first.send).not.toHaveBeenCalled();
  const controller = new AbortController();
  controller.abort();
  f.second.send.mockClear();
  expect(
    await f.manager.callResult(f.name, "{}", 100, { signal: controller.signal }),
  ).toMatchObject({ outcome: "failed" });
  expect(f.second.send).not.toHaveBeenCalled();
  f.manager.close();
});

it("keeps the exact millisecond deadline instead of rounding it to zero", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  try {
    f.first.state.hold = true;
    let dispatch!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      dispatch = resolve;
    });
    f.first.state.dispatched = dispatch;
    const settled = vi.fn();
    const result = f.manager.callResult(f.name, "{}", 100).then((value) => {
      settled();
      return value;
    });
    operations.add(result);
    await Promise.race([
      dispatched,
      result.then(() => {
        throw new Error("Original call settled before dispatch");
      }),
    ]);
    expect(f.first.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({
      outcome: "unknown",
      timedOut: true,
      requestId: expect.any(Number),
    });
  } finally {
    f.manager.close();
  }
});
