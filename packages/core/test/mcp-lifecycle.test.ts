import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { McpConnection, McpRequestError } from "../src/mcp/client.js";
import { MCP_PROTOCOL_VERSION } from "../src/mcp/protocol.js";
import { McpManager } from "../src/mcp/manager.js";
import type { McpServerUserConfig } from "../src/mcp/manager.js";
import type { JsonRpcMessage, McpTransport } from "../src/mcp/transport.js";
import { McpSchemaOwner } from "../dist/mcp/schema-owner.js";

// Relocate the unchanged fixed owner/Worker, preserving actual validation and shutdown.
vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));

const catalog = [{ name: "echo", description: "echo", inputSchema: { type: "object" } }];

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP startup cause fixture");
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
interface FaultRecord {
  manager: McpManager;
  connection: McpConnection;
  transport: MemoryTransport;
  requests: Set<Promise<unknown>>;
  firstFailure?: unknown;
  drain?: Promise<void>;
  settlement?: Promise<PromiseSettledResult<void>[]>;
  drainFailure?: unknown;
}
const retainedFaults: FaultRecord[] = [];
let activeFault: FaultRecord | undefined;
let unconfirmed: AggregateError | undefined;
const managers = new Set<McpManager>();
const transports = new Set<MemoryTransport>();
const schemas = new Set<McpSchemaOwner>();
const operations = new Set<Promise<unknown>>();
const requests: { connection: McpConnection; method: string; promise: Promise<unknown> }[] = [];
const drains = new Map<
  McpManager,
  { original: Promise<void>; result: Promise<PromiseSettledResult<void>> }
>();
const expectedFaults = new Map<McpManager, Error[]>();
const retainedManagerFaults: unknown[] = [];
function own<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.catch(() => undefined);
  return promise;
}
function drainResult(manager: McpManager): Promise<PromiseSettledResult<void>> {
  let drain = drains.get(manager);
  if (!drain) {
    const original = manager.drain();
    const result = Promise.allSettled([original]).then(([settled]) => {
      if (!settled) throw new Error("Missing original MCP drain settlement");
      return settled;
    });
    drain = { original, result };
    drains.set(manager, drain);
  }
  return drain.result;
}
function leaves(cause: unknown): unknown[] {
  return cause instanceof AggregateError ? cause.errors.flatMap(leaves) : [cause];
}
function observe<T>(record: FaultRecord, promise: Promise<T>): Promise<T> {
  record.requests.add(promise);
  void promise.catch((cause: unknown) => {
    if (record.firstFailure === undefined) record.firstFailure = cause;
  });
  return promise;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class MemoryTransport implements McpTransport {
  readonly diagnostics = "";
  readonly initialized = deferred();
  listed = deferred();
  readonly messages: JsonRpcMessage[] = [];
  closeCount = 0;
  closeError: Error | undefined;
  whenClosing: (() => void) | undefined;
  #receive: ((message: unknown) => void) | undefined;

  constructor(public blocked?: "initialize" | "tools/list") {
    transports.add(this);
  }
  onMessage(receive: (message: unknown) => void): void {
    this.#receive = receive;
  }
  async send(message: JsonRpcMessage): Promise<void> {
    this.messages.push(message);
    if (message.method === "initialize") this.initialized.resolve();
    if (message.method === "tools/list") this.listed.resolve();
    if (message.id !== undefined && message.method !== this.blocked)
      this.reply(String(message.method));
  }
  reply(method: string, error?: string): void {
    const message = this.messages.findLast((value) => value.method === method);
    if (!message) throw new Error(`Missing in-memory request ${method}`);
    this.#receive?.({
      jsonrpc: "2.0",
      id: message.id,
      ...(error === undefined
        ? {
            result:
              method === "initialize"
                ? {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: "memory", version: "1" },
                  }
                : { tools: catalog },
          }
        : { error: { code: -1, message: error } }),
    });
  }
  close(): void {
    this.closeCount += 1;
    this.whenClosing?.();
    if (this.closeError) throw this.closeError;
  }
}

class MemoryManager extends McpManager {
  created = 0;
  readonly configs: McpServerUserConfig[] = [];
  constructor(readonly connections: Record<string, McpConnection[]>) {
    super();
    managers.add(this);
  }
  protected override createConnection(name: string, config: McpServerUserConfig): McpConnection {
    this.created += 1;
    this.configs.push(config);
    const connection = this.connections[name]?.shift();
    if (!connection) throw new Error("No memory connection");
    return connection;
  }
}

beforeEach(() => {
  if (unconfirmed !== undefined) throw unconfirmed;
  expect(activeFault).toBeUndefined();
  expect(external.failures).toEqual([]);
  expect(managers.size + transports.size + schemas.size + operations.size + requests.length).toBe(
    0,
  );
  vi.useFakeTimers();
  vi.stubGlobal("fetch", external.deny);
  const initialize = McpConnection.prototype.initialize;
  vi.spyOn(McpConnection.prototype, "initialize").mockImplementation(function (
    this: McpConnection,
    ...args
  ) {
    const promise = own(initialize.apply(this, args));
    requests.push({ connection: this, method: "initialize", promise });
    return promise;
  });
  const listTools = McpConnection.prototype.listTools;
  vi.spyOn(McpConnection.prototype, "listTools").mockImplementation(function (
    this: McpConnection,
    ...args
  ) {
    const promise = own(listTools.apply(this, args));
    requests.push({ connection: this, method: "tools/list", promise });
    return promise;
  });
  const run = McpSchemaOwner.prototype.run;
  vi.spyOn(McpSchemaOwner.prototype, "run").mockImplementation(function (
    this: McpSchemaOwner,
    ...args
  ) {
    schemas.add(this);
    return own(run.apply(this, args));
  });
});
afterEach(async () => {
  if (unconfirmed !== undefined) throw unconfirmed;
  const failures: unknown[] = [];
  const record = activeFault;
  if (record !== undefined) {
    try {
      record.manager.close();
      await Promise.allSettled([...record.requests]);
      record.drain ??= record.manager.drain();
      record.settlement ??= Promise.allSettled([record.drain]);
      const [result] = await record.settlement;
      if (result?.status !== "rejected") throw new Error("Original fault drain was not retained");
      record.drainFailure = result.reason;
      expect(record.transport.closeCount).toBe(1);
      expect(record.connection.hasTools).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      // Deliberate RAM close failure: retain its original owner and first rejected drain.
      retainedFaults.push(record);
    } catch (cause) {
      failures.push(cause);
    }
  } else {
    for (const manager of managers) manager.close();
    const outcomes = await Promise.allSettled([...operations]);
    for (const manager of managers) {
      try {
        const result = await drainResult(manager);
        const causes = expectedFaults.get(manager);
        if (causes) {
          expect(result.status).toBe("rejected");
          if (result.status !== "rejected") throw new Error("Missing original close failure");
          const originalErrors = leaves(result.reason);
          for (const cause of causes) expect(originalErrors).toContain(cause);
          expect(originalErrors.indexOf(causes[0])).toBeLessThan(originalErrors.indexOf(causes[1]));
          retainedManagerFaults.push({
            manager,
            drain: drains.get(manager),
            causes,
            transports: [...transports],
            schemas: [...schemas],
            operations: [...operations],
            outcomes,
            failure: result.reason,
          });
        } else if (result.status === "rejected") throw result.reason;
      } catch (cause) {
        failures.push(cause);
      }
    }
    try {
      for (const manager of managers) expect(manager.tools()).toEqual([]);
      for (const schema of schemas) expect(schema.state.status).toBe("closed");
      for (const transport of transports)
        expect(transport.closeCount).toBe(transport.messages.length > 0 ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    unconfirmed = new AggregateError(failures, "Original startup fault resources retained", {
      cause: failures[0],
    });
    throw unconfirmed;
  }
  activeFault = undefined;
  managers.clear();
  transports.clear();
  schemas.clear();
  operations.clear();
  requests.length = 0;
  drains.clear();
  expectedFaults.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MCP manager close lifecycle", () => {
  it.each([
    ["initialize", undefined],
    ["initialize", "late initialize failure"],
    ["tools/list", undefined],
    ["tools/list", "late catalog failure"],
  ] as const)("does not revive after %s settles with %s across close", async (stage, error) => {
    const transport = new MemoryTransport(stage);
    const manager = new MemoryManager({ memory: [new McpConnection(transport)] });
    const connecting = own(manager.connectOne("memory", { command: "unused" }));
    await (stage === "initialize" ? transport.initialized.promise : transport.listed.promise);
    // Resolve the actual request before close; its await continuation runs after close.
    transport.reply(stage, error);
    manager.close();
    expect(await connecting).toBe(false);
    expect(transport.closeCount).toBe(1);
    expect(manager.status()).toMatchObject([{ name: "memory", status: "failed", toolCount: 0 }]);
    expect(manager.tools()).toEqual([]);
    expect((await drainResult(manager)).status).toBe("fulfilled");
    expect(vi.getTimerCount()).toBe(0);
    manager.close();
    expect(transport.closeCount).toBe(1);
  });

  it.each(["initialize", "tools/list"] as const)(
    "rejects pending %s immediately and ignores later replies",
    async (stage) => {
      const transport = new MemoryTransport(stage);
      const connection = new McpConnection(transport);
      const manager = new MemoryManager({ memory: [connection] });
      const connecting = own(manager.connectOne("memory", { command: "unused" }));
      await (stage === "initialize" ? transport.initialized.promise : transport.listed.promise);
      const pending = requests.findLast(
        (request) => request.connection === connection && request.method === stage,
      );
      if (!pending) throw new Error("Original pending request was not observed");
      manager.close();
      // Cancellation must settle the original request without a late response or clock advance.
      await expect(pending.promise).rejects.toBeInstanceOf(McpRequestError);
      transport.reply(stage);
      expect(await connecting).toBe(false);
      expect((await drainResult(manager)).status).toBe("fulfilled");
      expect(vi.getTimerCount()).toBe(0);
      expect(manager.status()).toMatchObject([{ name: "memory", status: "failed", toolCount: 0 }]);
      expect(transport.closeCount).toBe(1);
    },
  );

  it.each(["initialize", "tools/list"] as const)(
    "closes a failed %s connection and preserves the first error when cleanup also fails",
    async (stage) => {
      const transport = new MemoryTransport(stage);
      const cleanupError = new Error("cleanup failure");
      transport.closeError = cleanupError;
      const connection = new McpConnection(transport);
      const manager = new MemoryManager({ memory: [connection] });
      const record: FaultRecord = { manager, connection, transport, requests: new Set() };
      activeFault = record;
      const initialize = connection.initialize.bind(connection);
      const listTools = connection.listTools.bind(connection);
      vi.spyOn(connection, "initialize").mockImplementation((...args) =>
        observe(record, initialize(...args)),
      );
      vi.spyOn(connection, "listTools").mockImplementation((...args) =>
        observe(record, listTools(...args)),
      );
      const connecting = observe(record, manager.connectOne("memory", { command: "unused" }));
      await Promise.race([
        stage === "initialize" ? transport.initialized.promise : transport.listed.promise,
        connecting.then(() => {
          throw new Error("Startup completed before original stage");
        }),
      ]);
      transport.reply(stage, "original request failure");
      expect(await connecting).toBe(false);
      expect(transport.closeCount).toBe(1);
      expect(manager.status()).toMatchObject([
        {
          status: "failed",
          toolCount: 0,
          error: "MCP close_failed: original connection or notification owner remains unconfirmed",
        },
      ]);
      expect(manager.tools()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(() => manager.close()).not.toThrow();
      expect(transport.closeCount).toBe(1);
      record.drain = manager.drain();
      record.settlement = Promise.allSettled([record.drain]);
      const [result] = await record.settlement;
      expect(result?.status).toBe("rejected");
      if (result?.status !== "rejected")
        throw new Error("Missing original manager drain rejection");
      const failure: unknown = result.reason;
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw failure;
      expect(failure.errors).toHaveLength(1);
      const runtime: unknown = failure.errors[0];
      expect(runtime).toBeInstanceOf(AggregateError);
      if (!(runtime instanceof AggregateError)) throw runtime;
      expect(runtime.errors).toHaveLength(1);
      const retained: unknown = runtime.errors[0];
      expect(retained).toBeInstanceOf(AggregateError);
      if (!(retained instanceof AggregateError)) throw retained;
      expect(record.firstFailure).toBeInstanceOf(McpRequestError);
      if (!(record.firstFailure instanceof McpRequestError)) throw record.firstFailure;
      expect(record.firstFailure.rpcError).toMatchObject({
        code: -1,
        message: "original request failure",
      });
      expect(retained.cause).toBe(record.firstFailure);
      expect(retained.errors).toHaveLength(2);
      expect(retained.errors[0]).toBe(record.firstFailure);
      const closing: unknown = retained.errors[1];
      expect(closing).toBeInstanceOf(AggregateError);
      if (!(closing instanceof AggregateError)) throw closing;
      expect(closing.errors).toHaveLength(2);
      expect(closing.errors[0]).toBe(cleanupError);
      expect(closing.errors[1]).toBe(cleanupError);
    },
  );

  it("clears state before closing all active and starting connections, aggregating close errors", async () => {
    const active = new MemoryTransport();
    const pending = new MemoryTransport("initialize");
    const first = new Error("active close failed");
    const second = new Error("pending close failed");
    active.closeError = first;
    pending.closeError = second;
    const manager = new MemoryManager({
      active: [new McpConnection(active)],
      pending: [new McpConnection(pending)],
    });
    expect(await manager.connectOne("active", { command: "unused" })).toBe(true);
    expect(manager.tools()).toHaveLength(1);
    const connecting = own(manager.connectOne("pending", { command: "unused" }));
    await pending.initialized.promise;
    expectedFaults.set(manager, [first, second]);
    active.whenClosing = () => {
      expect(manager.status()).toHaveLength(2);
      expect(manager.tools()).toEqual([]);
    };
    expect(() => manager.close()).not.toThrow();
    pending.reply("initialize");
    expect(await connecting).toBe(false);
    const result = await drainResult(manager);
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") throw new Error("Missing original manager drain failure");
    expect(result.reason).toBeInstanceOf(AggregateError);
    const originalErrors = leaves(result.reason);
    expect(originalErrors).toContain(first);
    expect(originalErrors).toContain(second);
    expect(originalErrors.indexOf(first)).toBeLessThan(originalErrors.indexOf(second));
    expect(active.closeCount).toBe(1);
    expect(pending.closeCount).toBe(1);
    expect(manager.status()).toMatchObject([
      { name: "active", status: "failed", toolCount: 0 },
      { name: "pending", status: "failed", toolCount: 0 },
    ]);
    expect(manager.tools()).toEqual([]);
    expect(() => manager.close()).not.toThrow();
  });

  it("closes a shared connection once and forbids all new connection or catalog entry points", async () => {
    const transport = new MemoryTransport();
    const connection = new McpConnection(transport);
    const manager = new MemoryManager({ first: [connection], second: [connection] });
    await manager.connect({ first: { command: "unused" }, second: { command: "unused" } });
    manager.close();
    expect(transport.closeCount).toBe(1);
    await expect(manager.connect({})).rejects.toThrow(/closed|关闭/i);
    expect(() => manager.connectOne("later", { command: "unused" })).toThrow(/closed|关闭/i);
    expect(() => manager.refresh("first")).toThrow(/closed|关闭/i);
    await expect(manager.prepareTools()).rejects.toThrow(/closed|关闭/i);
    await expect(manager.reconcileConfigs({})).rejects.toThrow(/closed|关闭/i);
    expect(manager.created).toBe(2);
    expect(manager.tools()).toEqual([]);
    expect(manager.status()).toMatchObject([
      { name: "first", status: "failed", toolCount: 0 },
      { name: "second", status: "failed", toolCount: 0 },
    ]);
    expect((await drainResult(manager)).status).toBe("fulfilled");
  });

  it("refreshes exactly one catalog and cannot resurrect when a refresh is closed", async () => {
    const initial = new MemoryTransport();
    const manager = new MemoryManager({
      memory: [new McpConnection(initial)],
    });
    await manager.connectOne("memory", { command: "unused" });
    expect(await manager.refresh("memory")).toBe(true);
    expect(initial.closeCount).toBe(0);
    expect(manager.created).toBe(1);
    expect(initial.messages.filter((message) => message.method === "tools/list")).toHaveLength(2);
    initial.blocked = "tools/list";
    initial.listed = deferred();
    const refreshing = own(manager.refresh("memory"));
    await initial.listed.promise;
    expect(initial.messages.filter((message) => message.method === "tools/list")).toHaveLength(3);
    initial.reply("tools/list");
    manager.close();
    expect(await refreshing).toBe(false);
    expect(initial.closeCount).toBe(1);
    expect((await drainResult(manager)).status).toBe("fulfilled");
    expect(manager.status()).toMatchObject([{ name: "memory", status: "failed", toolCount: 0 }]);
    expect(manager.tools()).toEqual([]);
  });

  it("rejects an active duplicate before replacing its config, status, catalog or connection", async () => {
    const active = new MemoryTransport();
    const next = new MemoryTransport();
    const extra = new MemoryTransport();
    const manager = new MemoryManager({
      memory: [active, next, extra].map((transport) => new McpConnection(transport)),
    });
    const config = { command: "original", startup_timeout_sec: 4 };
    await manager.connectOne("memory", config);
    const status = manager.status();
    const tools = manager.tools();
    const originalCatalog = manager.toolCatalog("memory");
    expect(await manager.connectOne("memory", { command: "replacement" })).toBe(false);
    expect(manager.created).toBe(1);
    expect(manager.status()).toEqual(status);
    expect(manager.tools()).toEqual(tools);
    expect(manager.toolCatalog("memory")).toBe(originalCatalog);
    expect(await manager.refresh("memory")).toBe(true);
    expect(manager.created).toBe(1);
    expect(manager.configs).toHaveLength(1);
    expect(manager.configs[0]).toMatchObject(config);
    manager.close();
    expect(active.closeCount).toBe(1);
    expect(next.closeCount).toBe(0);
    expect(extra.closeCount).toBe(0);
  });

  it.each([false, true])(
    "coalesces reentry and rejects refresh while the name is starting (reconnect=%s)",
    async (reconnect) => {
      const active = new MemoryTransport();
      const starting = new MemoryTransport("initialize");
      const duplicate = new MemoryTransport();
      const extra = new MemoryTransport();
      const transports = reconnect
        ? [active, starting, duplicate, extra]
        : [starting, duplicate, extra];
      const manager = new MemoryManager({
        memory: transports.map((transport) => new McpConnection(transport)),
      });
      if (reconnect) await manager.connectOne("memory", { command: "original" });
      const first = own(
        reconnect
          ? manager.reconnect("memory")
          : manager.connectOne("memory", { command: "original" }),
      );
      await starting.initialized.promise;
      const second = own(manager.connectOne("memory", { command: "duplicate" }));
      const retry = await manager.refresh("memory");
      expect(starting.messages.filter((message) => message.method === "initialize")).toHaveLength(
        1,
      );
      starting.reply("initialize");
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(retry).toBe(false);
      expect(manager.created).toBe(reconnect ? 2 : 1);
      for (const config of manager.configs) expect(config.command).toBe("original");
      manager.close();
      expect(starting.closeCount).toBe(1);
      expect(active.closeCount).toBe(reconnect ? 1 : 0);
      expect(duplicate.closeCount).toBe(0);
      expect(extra.closeCount).toBe(0);
    },
  );
});
