import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertMcpPermissionCeiling,
  connectMcpDaemon,
  McpDaemonInitializationError,
} from "../src/mcp-daemon-owner.js";
import type { McpDaemonOwner } from "../src/mcp-daemon-owner.js";
import { ConnectionProtocol } from "../src/protocol-initialization.js";

const net = vi.hoisted(() => ({ createConnection: vi.fn() }));
vi.mock("node:net", () => net);
const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP handshake fixture");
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

type Available = ReturnType<ConstructorParameters<typeof ConnectionProtocol>[0]["available"]>;
type Corruption = "missing-marker" | "malformed-marker" | "unknown-capability";
type Request = { id: string; method: string; params: Record<string, unknown> };

/** Only transport IO is replaced: actual daemon initialization, schemas and owners run unchanged. */
class MemorySocket extends EventEmitter {
  readonly writableLength = 0;
  destroyed = false;
  physicallyClosed = false;
  readonly requests: Request[] = [];
  readonly protocol: ConnectionProtocol;
  readonly callbacks = new Set<(error?: Error | null) => void>();
  readonly failures: unknown[] = [];
  readonly closed: Promise<void>;
  #confirmClosed = (): void => undefined;

  constructor(
    available: Partial<Available>,
    corruption?: Corruption,
    initialNotice?: object,
    notifyBeforeResponse = false,
  ) {
    super();
    this.closed = new Promise<void>((resolve) => {
      this.#confirmClosed = resolve;
    });
    const send = (value: unknown): boolean => {
      const frame = value as { result?: Record<string, unknown> };
      if (frame.result !== undefined) {
        if (corruption === "missing-marker") delete frame.result.permissionCeiling;
        if (corruption === "malformed-marker") frame.result.permissionCeiling = { version: 2 };
        if (corruption === "unknown-capability" && Array.isArray(frame.result.capabilities))
          frame.result.capabilities.push("unknown/future-capability");
      }
      const bytes = Buffer.from(
        `${JSON.stringify(value)}\n${!notifyBeforeResponse && frame.result !== undefined && initialNotice !== undefined ? `${JSON.stringify(initialNotice)}\n` : ""}`,
      );
      queueMicrotask(() => {
        if (!this.destroyed) this.emit("data", bytes);
      });
      return true;
    };
    this.protocol = new ConnectionProtocol({
      instanceId: "00000000-0000-4000-8000-000000000067",
      available: () => ({
        runtime: true,
        history: true,
        shutdown: true,
        submission: true,
        queries: true,
        inputQueue: true,
        permissionCeiling: true,
        ...available,
      }),
      connectApprovals: () => {},
      onInitialized: () => {
        if (notifyBeforeResponse && initialNotice !== undefined) send(initialNotice);
      },
      send,
      fail: (id, code, message) => {
        send({ jsonrpc: "2.0", id, error: { code, message } });
      },
      failOperation: (_id, error) => {
        throw error;
      },
    });
  }

  write(frame: string, callback: (error?: Error | null) => void): boolean {
    const request = JSON.parse(frame) as Request;
    this.requests.push(request);
    if (request.method !== "daemon/initialize") throw new Error("Unexpected business request");
    this.callbacks.add(callback);
    queueMicrotask(() => {
      this.callbacks.delete(callback);
      try {
        callback();
      } catch (cause) {
        this.failures.push(cause);
        this.emit("error", cause);
      }
    });
    this.protocol.initialize(request.id, request.params);
    return true;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      this.physicallyClosed = true;
      this.emit("close");
      this.#confirmClosed();
    });
    return this;
  }
}

function fixture(
  available: Partial<Available>,
  corruption?: Corruption,
  initialNotice?: object,
  notifyBeforeResponse = false,
): MemorySocket {
  const socket = new MemorySocket(available, corruption, initialNotice, notifyBeforeResponse);
  sockets.add(socket);
  net.createConnection.mockImplementationOnce(() => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return socket;
}

const sockets = new Set<MemorySocket>(),
  owners = new Set<McpDaemonOwner>();
const initializations = new Set<Promise<McpDaemonOwner>>();
const lifetimes = new Set<AbortController>();
const closes = new Map<McpDaemonOwner, Promise<void>>();
const initializationFailures: unknown[] = [];
let boundary = "";
let retained: AggregateError | undefined;
function connectOriginal(): Promise<McpDaemonOwner> {
  const lifetime = new AbortController();
  lifetimes.add(lifetime);
  const original = connectMcpDaemon({ dataDirectory: boundary, signal: lifetime.signal });
  initializations.add(original);
  void original.then(
    (owner) => {
      owners.add(owner);
    },
    (cause: unknown) => {
      initializationFailures.push(cause);
    },
  );
  return original;
}
function closeOriginal(owner: McpDaemonOwner): Promise<void> {
  let original = closes.get(owner);
  if (original === undefined) {
    original = owner.close();
    closes.set(owner, original);
    void original.catch(() => undefined);
  }
  return original;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(
    sockets.size +
      owners.size +
      initializations.size +
      closes.size +
      initializationFailures.length +
      external.failures.length,
  ).toBe(0);
  boundary = join(tmpdir(), "codant-mcp-handshake-" + randomUUID());
  vi.stubEnv("CODANT_DATA_DIR", boundary);
  vi.stubEnv("CODANT_CONFIG", join(boundary, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(boundary, "auth.toml"));
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = initializationFailures.filter(
    (cause) => cause instanceof McpDaemonInitializationError,
  );
  if (failures.length === 0) {
    for (const lifetime of lifetimes)
      lifetime.abort(new Error("Original handshake fixture closing"));
    for (const owner of owners) {
      try {
        await closeOriginal(owner);
      } catch (cause) {
        failures.push(cause);
      }
    }
    await Promise.allSettled([...initializations]);
    for (const cause of initializationFailures)
      if (cause instanceof McpDaemonInitializationError && !failures.includes(cause))
        failures.push(cause);
  }
  if (failures.length === 0) {
    try {
      for (const socket of sockets) {
        await socket.closed;
        expect(socket.destroyed).toBe(true);
        expect(socket.physicallyClosed).toBe(true);
        expect(socket.callbacks.size).toBe(0);
        failures.push(...socket.failures);
      }
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP handshake owner retained", {
      cause: failures[0],
    });
    throw retained;
  }
  sockets.clear();
  owners.clear();
  initializations.clear();
  lifetimes.clear();
  closes.clear();
  initializationFailures.length = 0;
  net.createConnection.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("WIKI-067 MCP daemon initialization ownership", () => {
  it.each([true, false])(
    "validates the hook diagnostic before the initialization reply (valid=%s)",
    async (valid) => {
      const socket = fixture(
        { modelCapacity: true, memoryUsage: true, taskHistory: true, taskChanges: true },
        undefined,
        {
          jsonrpc: "2.0",
          method: "hook/diagnostic",
          params: { seq: 1, at: 1, phase: valid ? "configured" : "invalid", message: "Hook ready" },
        },
        true,
      );
      const opening = connectOriginal();
      if (valid) {
        const owner = await opening;
        expect(owner.isCurrent()).toBe(true);
        await closeOriginal(owner);
      } else {
        await expect(opening).rejects.toMatchObject({ kind: "unknown" });
        expect(socket.physicallyClosed).toBe(true);
      }
      expect(socket.requests.map((request) => request.method)).toEqual(["daemon/initialize"]);
    },
  );

  it("keeps the same MCP owner available when a valid capacity notification arrives with initialization", async () => {
    const instanceId = "00000000-0000-4000-8000-000000000067";
    const socket = fixture({ modelCapacity: true }, undefined, {
      jsonrpc: "2.0",
      method: "model/capacityChanged",
      params: { instanceId, seq: "1", activity: null },
    });
    const owner = await connectOriginal();
    try {
      expect(owner.negotiated.supportsModelCapacity).toBe(true);
      expect(owner.isCurrent()).toBe(true);
      const expected = { seq: 1, ants: [], tasks: [], pheromones: [] };
      const write = vi.spyOn(socket, "write").mockImplementationOnce((frame, callback) => {
        const request = JSON.parse(frame) as Request;
        expect(request.method).toBe("swarm/snapshot");
        queueMicrotask(() => {
          callback();
          socket.emit(
            "data",
            Buffer.from(
              `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: expected })}\n`,
            ),
          );
        });
        return true;
      });
      await expect(owner.call("swarm/snapshot", {})).resolves.toEqual(expected);
      expect(write).toHaveBeenCalledTimes(1);
      expect(owner.isCurrent()).toBe(true);
    } finally {
      await closeOriginal(owner);
    }
  });

  it.each([
    { jsonrpc: "2.0", method: "model/capacityChanged", params: { instanceId: "x", seq: -1 } },
    { jsonrpc: "2.0", method: "unknown/futureNotification", params: {} },
  ])("closes the MCP owner on a malformed or unknown daemon notification", async (notice) => {
    const socket = fixture({ modelCapacity: true });
    const owner = await connectOriginal();
    try {
      socket.emit("data", Buffer.from(`${JSON.stringify(notice)}\n`));
      expect(owner.isCurrent()).toBe(false);
      expect(socket.destroyed).toBe(true);
    } finally {
      await closeOriginal(owner);
    }
  });

  it.each([
    ["capacity + history + changes", true, true, true],
    ["history + changes", false, true, true],
    ["capacity + changes", true, false, true],
    ["changes", false, false, true],
    ["capacity + history", true, true, false],
    ["history", false, true, false],
    ["capacity", true, false, false],
    ["queue fallback", false, false, false],
  ] as const)("accepts current .14 %s", async (_label, modelCapacity, taskHistory, taskChanges) => {
    const socket = fixture({ modelCapacity, taskHistory, taskChanges });
    const owner = await connectOriginal();
    try {
      expect(owner.negotiated).toMatchObject({
        protocolVersion: "0.14",
        supportsModelCapacity: modelCapacity,
        supportsTaskHistory: taskHistory,
        supportsTaskChanges: taskChanges,
        supportsInputQueue: true,
      });
      expect(owner.initialization).toMatchObject({ permissionCeiling: { version: 1 } });
      expect(owner.supportsPermissionCeiling).toBe(true);
      expect(owner.isCurrent()).toBe(true);
      expect(() => assertMcpPermissionCeiling(owner)).not.toThrow();
      expect(socket.protocol.permissionCeilingEnabled).toBe(true);
      expect(net.createConnection).toHaveBeenCalledTimes(1);
      if (!modelCapacity && !taskHistory && !taskChanges) {
        const profiles = [
          { requestModelCapacity: true, requestTaskHistory: true, requestTaskChanges: true },
          { requestTaskHistory: true, requestTaskChanges: true },
          { requestModelCapacity: true, requestTaskChanges: true },
          { requestTaskChanges: true },
          { requestModelCapacity: true, requestTaskHistory: true },
          { requestTaskHistory: true },
          { requestModelCapacity: true },
          {},
        ];
        const expected = profiles.flatMap((profile) => [
          {
            protocolVersion: "0.14",
            requestMemoryUsage: true,
            ...profile,
            requestPermissionCeiling: true,
            nonInteractive: true,
          },
          {
            protocolVersion: "0.14",
            ...profile,
            requestPermissionCeiling: true,
            nonInteractive: true,
          },
        ]);
        expect(socket.requests.map((request) => request.params)).toEqual(expected);
        expect(new Set(socket.requests.map((request) => request.id)).size).toBe(16);
        expect(socket.requests.every((request) => request.method === "daemon/initialize")).toBe(
          true,
        );
      }
    } finally {
      await closeOriginal(owner);
    }
    expect(socket.physicallyClosed).toBe(true);
    expect(owner.supportsPermissionCeiling).toBe(false);
    expect(owner.isCurrent()).toBe(false);
  });

  it.each([true, false])("keeps .13 optional ceiling marker = %s", async (permissionCeiling) => {
    const socket = fixture({ inputQueue: false, permissionCeiling });
    const owner = await connectOriginal();
    try {
      expect(owner.negotiated.protocolVersion).toBe("0.13");
      expect(owner.isCurrent()).toBe(true);
      expect(owner.supportsPermissionCeiling).toBe(permissionCeiling);
      expect(socket.requests.at(-1)?.params).toEqual({
        protocolVersion: "0.13",
        requestPermissionCeiling: true,
      });
      if (permissionCeiling) {
        expect(owner.initialization).toMatchObject({ permissionCeiling: { version: 1 } });
        expect(() => assertMcpPermissionCeiling(owner)).not.toThrow();
      } else {
        expect(owner.initialization).not.toHaveProperty("permissionCeiling");
        expect(() => assertMcpPermissionCeiling(owner)).toThrow("not sent");
      }
      expect(net.createConnection).toHaveBeenCalledTimes(1);
    } finally {
      await closeOriginal(owner);
    }
    expect(socket.physicallyClosed).toBe(true);
  });

  it.each<Corruption>(["missing-marker", "malformed-marker", "unknown-capability"])(
    "rejects current %s without downgrade and closes the original socket",
    async (corruption) => {
      const socket = fixture(
        { modelCapacity: true, taskHistory: true, taskChanges: true },
        corruption,
      );
      await expect(connectOriginal()).rejects.toThrow("初始化响应无效");
      const profile = {
        protocolVersion: "0.14",
        requestModelCapacity: true,
        requestTaskHistory: true,
        requestTaskChanges: true,
        requestPermissionCeiling: true,
        nonInteractive: true,
      };
      expect(socket.requests.map((request) => request.params)).toEqual([
        { ...profile, requestMemoryUsage: true },
        profile,
      ]);
      expect(new Set(socket.requests.map((request) => request.id)).size).toBe(2);
      expect(socket.requests.every((request) => request.method === "daemon/initialize")).toBe(true);
      expect(net.createConnection).toHaveBeenCalledTimes(1);
      expect(socket.destroyed).toBe(true);
      expect(socket.physicallyClosed).toBe(true);
    },
  );
});
