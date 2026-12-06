import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpConnection } from "../src/mcp/client.js";
import { McpManager } from "../src/mcp/manager.js";
import { MCP_PROTOCOL_VERSION } from "../src/mcp/protocol.js";
import type { JsonRpcMessage } from "../src/mcp/transport.js";
import { McpSchemaOwner } from "../dist/mcp/schema-owner.js";

vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));
const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP owner drain fixture");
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

function connection(failStartup = false, closeError?: Error) {
  let release = (): void => undefined;
  let fail: (error: Error) => void = () => undefined;
  let settled = false;
  const drained = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  void drained.catch(() => undefined);
  let closeSeen = (): void => undefined,
    drainSeen = (): void => undefined;
  const closing = new Promise<void>((resolve) => {
    closeSeen = resolve;
  });
  const draining = new Promise<void>((resolve) => {
    drainSeen = resolve;
  });
  const close = vi.fn(() => {
    closeSeen();
    if (closeError) throw closeError;
  });
  let receive: (message: unknown) => void = external.deny;
  const messages: JsonRpcMessage[] = [];
  const value = new McpConnection({
    send: async (message) => {
      messages.push(message);
      if (message.id === undefined) {
        if (message.method !== "notifications/initialized") external.deny();
        return;
      }
      if (message.method !== "initialize" && message.method !== "tools/list") external.deny();
      receive({
        jsonrpc: "2.0",
        id: message.id,
        ...(failStartup && message.method === "initialize"
          ? { error: { code: -1, message: "startup failed" } }
          : {
              result:
                message.method === "initialize"
                  ? {
                      protocolVersion: MCP_PROTOCOL_VERSION,
                      capabilities: { tools: {} },
                      serverInfo: { name: "owner-fixture", version: "1" },
                    }
                  : { tools: [], ttlMs: 60000 },
            }),
      });
    },
    onMessage: (callback) => {
      receive = callback;
    },
    close,
    drain: () => {
      drainSeen();
      return drained;
    },
    diagnostics: "",
  });
  return {
    value,
    close,
    get settled() {
      return settled;
    },
    release: () => {
      if (!settled) {
        settled = true;
        release();
      }
    },
    fail: (cause: Error) => {
      if (!settled) {
        settled = true;
        fail(cause);
      }
    },
    closing,
    draining,
    drained,
    messages,
  };
}

interface Owner {
  manager: McpManager;
  connections: ReturnType<typeof connection>[];
  operations: Set<Promise<unknown>>;
  drain?: Promise<void>;
  settlement?: Promise<PromiseSettledResult<void>[]>;
  drainFailure?: unknown;
  fault?: { close: Error; drain: Error };
}
let active: Owner | undefined;
const schemas = new Set<McpSchemaOwner>();
const retainedFaults: Owner[] = [];
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(active).toBeUndefined();
  expect(schemas.size + external.failures.length).toBe(0);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", external.deny);
  const run = McpSchemaOwner.prototype.run;
  vi.spyOn(McpSchemaOwner.prototype, "run").mockImplementation(function (
    this: McpSchemaOwner,
    ...args
  ) {
    schemas.add(this);
    const original = run.apply(this, args);
    active?.operations.add(original);
    return original;
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  const owner = active;
  if (owner !== undefined) {
    try {
      owner.manager.close();
      for (const original of owner.connections) {
        if (original.settled) continue;
        if (owner.fault === undefined) original.release();
        else original.fail(owner.fault.drain);
      }
      await Promise.allSettled([...owner.operations]);
      owner.drain ??= owner.manager.drain();
      owner.settlement ??= Promise.allSettled([owner.drain]);
      const [result] = await owner.settlement;
      if (owner.fault === undefined) {
        if (result?.status !== "fulfilled") throw result?.reason;
      } else {
        if (result?.status !== "rejected") throw new Error("Original fault drain was not retained");
        owner.drainFailure = result.reason;
        retainedFaults.push(owner);
      }
      for (const original of owner.connections) {
        expect(original.close).toHaveBeenCalledOnce();
        expect(original.value.hasTools).toBe(false);
      }
      for (const schema of schemas) expect(schema.state.status).toBe("closed");
      expect(owner.manager.tools()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP owner drain resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  active = undefined;
  schemas.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["active", "startup failed", "replaced"])(
  "keeps %s connections owned until actual drain",
  async (stage) => {
    const first = connection(stage === "startup failed");
    let second: ReturnType<typeof connection> | undefined;
    let created = 0;
    const manager = new (class extends McpManager {
      protected override createConnection() {
        created += 1;
        if (created === 1) return first.value;
        if (created !== 2 || stage !== "replaced") return external.deny();
        second = connection();
        active?.connections.push(second);
        return second.value;
      }
    })();
    const owner: Owner = { manager, connections: [first], operations: new Set() };
    active = owner;
    const connecting = manager.connectOne("server", { command: "unused" });
    owner.operations.add(connecting);
    if (stage === "startup failed") {
      await first.closing;
      await first.draining;
    } else expect(await connecting).toBe(true);
    if (stage === "replaced") {
      const replacing = manager.reconnect("server");
      owner.operations.add(replacing);
      await first.closing;
      await first.draining;
      expect(created).toBe(1);
      first.release();
      expect(await replacing).toBe(true);
      expect(created).toBe(2);
      expect(second).toBeDefined();
    }
    manager.close();
    const done = vi.fn();
    owner.drain = manager.drain();
    owner.settlement = Promise.allSettled([owner.drain]);
    const draining = owner.drain.then(done);
    const held = stage === "replaced" ? second : first;
    if (held === undefined) throw new Error("Missing original held connection");
    await held.draining;
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    expect(first.close).toHaveBeenCalledOnce();
    if (stage === "replaced") expect(second?.close).toHaveBeenCalledOnce();
    if (stage !== "replaced") first.release();
    if (stage === "replaced") {
      await Promise.resolve();
      expect(done).not.toHaveBeenCalled();
    }
    second?.release();
    await draining;
    expect(await connecting).toBe(stage !== "startup failed");
    expect(done).toHaveBeenCalledOnce();
    expect(manager.tools()).toEqual([]);
  },
);

it("still drains after synchronous close failure and owns drain rejection immediately", async () => {
  const closeError = new Error("close failed"),
    drainError = new Error("drain failed");
  const first = connection(false, closeError);
  const manager = new (class extends McpManager {
    protected override createConnection() {
      return first.value;
    }
  })();
  const owner: Owner = {
    manager,
    connections: [first],
    operations: new Set(),
    fault: { close: closeError, drain: drainError },
  };
  active = owner;
  const connecting = manager.connectOne("server", { command: "unused" });
  owner.operations.add(connecting);
  expect(await connecting).toBe(true);
  expect(() => manager.close()).not.toThrow();
  owner.drain = manager.drain();
  owner.settlement = Promise.allSettled([owner.drain]);
  await first.draining;
  first.fail(drainError);
  const [result] = await owner.settlement;
  expect(result?.status).toBe("rejected");
  if (result?.status !== "rejected") throw new Error("Missing original drain rejection");
  const failure: unknown = result.reason;
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const runtime: unknown = failure.errors[0];
  expect(failure.errors).toHaveLength(1);
  if (!(runtime instanceof AggregateError)) throw runtime;
  expect(runtime.errors).toHaveLength(1);
  const closing: unknown = runtime.errors[0];
  if (!(closing instanceof AggregateError)) throw closing;
  expect(closing.errors).toHaveLength(2);
  expect(closing.errors[0]).toBe(closeError);
  const combined: unknown = closing.errors[1];
  if (!(combined instanceof AggregateError)) throw combined;
  expect(combined.errors).toEqual([closeError, drainError]);
  expect(combined.errors[0]).toBe(closeError);
  expect(combined.errors[1]).toBe(drainError);
});
