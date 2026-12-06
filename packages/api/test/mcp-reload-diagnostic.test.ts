import { EventEmitter } from "node:events";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MCP_CONFIG_HINTS, MCP_RELOAD_CONFIG_NOTICE } from "@codant/core/mcp-config-diagnostic";
import { McpManagementError } from "@codant/core/mcp";
import type { McpManager } from "@codant/core/mcp";
import { MCP_PROTOCOL_VERSION } from "../src/protocol-initialization.js";
import { McpRequests } from "../src/mcp-rpc.js";
import { createMcpClient, McpClientError, McpRpcError } from "../src/mcp-client.js";
import { connectMcpClient } from "../src/mcp-ipc.js";

const external = vi.hoisted(() => ({
  createConnection: vi.fn(),
  unexpected: [] as Error[],
  deny(): never {
    const error = new Error("Unexpected external IO in MCP reload RPC fixture");
    external.unexpected.push(error);
    throw error;
  },
}));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof Net>()),
  createConnection: external.createConnection,
  connect: external.deny,
  createServer: external.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
vi.mock("../src/session-handshake.js", () => ({
  negotiateSessionProtocol: async () => ({
    instanceId: "mcp-reload-fixture",
    supportsMcp: true,
    supportsNetworkStatus: false,
    supportsModelCapacity: false,
  }),
}));

const known = `${MCP_RELOAD_CONFIG_NOTICE}；${MCP_CONFIG_HINTS["MCP command and URL must be mutually exclusive"]}`;

class MemoryRpcError extends Error {
  constructor(
    readonly code: number,
    readonly rawMessage: string,
  ) {
    super("untrusted transport error");
  }
}

class MemorySocket extends EventEmitter {
  readonly writableLength = 0;
  readonly requests: string[] = [];
  destroyed = false;
  physicallyClosed = false;
  responseMessage: string = known;
  write(frame: string, callback: (error?: Error | null) => void): boolean {
    const request = JSON.parse(frame) as { id: string; method: string };
    this.requests.push(request.method);
    queueMicrotask(() => {
      callback();
      this.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32008, message: this.responseMessage } })}\n`,
        ),
      );
    });
    return true;
  }
  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      this.physicallyClosed = true;
      this.emit("close");
    });
    return this;
  }
}

beforeEach(() => {
  external.unexpected.length = 0;
  external.createConnection.mockReset().mockImplementation(external.deny);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  expect(external.unexpected).toEqual([]);
  vi.unstubAllGlobals();
});

it("RPC 和共享客户端只传递固定 reload 提示", async () => {
  const manager = {
    reloadConfiguration: async () => {
      throw new McpManagementError("reload_unconfirmed", {
        hintKey: "MCP command and URL must be mutually exclusive",
      });
    },
  } as unknown as McpManager;
  const response = await new Promise<{ error: { code: number; message: string } }>((resolve) => {
    const requests = new McpRequests({
      manager,
      protocolVersion: MCP_PROTOCOL_VERSION,
      run: (operation, failure) => void operation().catch(failure),
      send: (frame) => {
        resolve(frame as { error: { code: number; message: string } });
        return true;
      },
      close: external.deny,
    });
    expect(requests.handle("fixture", "mcp/reload", {})).toBe(true);
  });
  expect(response.error).toEqual({ code: -32008, message: known });
  const client = createMcpClient({
    supported: true,
    isCurrent: () => true,
    call: async () => {
      throw new MemoryRpcError(response.error.code, response.error.message);
    },
    rpcCode: (error) => (error instanceof MemoryRpcError ? error.code : undefined),
    rpcMessage: (error) => (error instanceof MemoryRpcError ? error.rawMessage : undefined),
  });
  const error: unknown = await client.reload().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(McpRpcError);
  if (!(error instanceof McpRpcError)) throw error;
  expect(error.reloadConfigNotice).toBe(known);
  expect(error.message).toBe(known);
  expect(error.cause).toBeUndefined();
  expect(McpRpcError.isReloadConfigNotice(known)).toBe(true);
});

it("非白名单、其他方法和失效连接不会保留或展示远端原文", async () => {
  const secret = "remote-secret\u001b[31m";
  expect(McpRpcError.isReloadConfigNotice(`${known}${secret}`)).toBe(false);
  expect(new McpRpcError(-32008, secret).reloadConfigNotice).toBeUndefined();
  expect(new McpRpcError(-32603, known).reloadConfigNotice).toBeUndefined();
  const transport = (message: string, code = -32008) =>
    createMcpClient({
      supported: true,
      isCurrent: () => true,
      call: async () => {
        throw new MemoryRpcError(code, message);
      },
      rpcCode: (error) => (error instanceof MemoryRpcError ? error.code : undefined),
      rpcMessage: (error) => (error instanceof MemoryRpcError ? error.rawMessage : undefined),
    });
  for (const request of [
    () => transport(`${known}${secret}`).reload(),
    () => transport(known, -32603).reload(),
    () => transport(known).list(),
  ]) {
    const error: unknown = await request().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpRpcError);
    if (!(error instanceof McpRpcError)) throw error;
    expect(error.reloadConfigNotice).toBeUndefined();
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  }
  let current = true;
  const disconnected = createMcpClient({
    supported: true,
    isCurrent: () => current,
    call: async () => {
      throw new MemoryRpcError(-32008, known);
    },
    rpcCode: (error) => (error instanceof MemoryRpcError ? error.code : undefined),
    rpcMessage: () => {
      current = false;
      return known;
    },
  });
  const error: unknown = await disconnected.reload().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(McpClientError);
  if (!(error instanceof McpClientError)) throw error;
  expect(error.kind).toBe("unknown");
});

it("真实 IPC 客户端经内存 socket 只保留当前 reload 的固定消息", async () => {
  const socket = new MemorySocket();
  external.createConnection.mockImplementationOnce(() => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  const owner = await connectMcpClient(join(tmpdir(), "unwritten-mcp-fixture"));
  try {
    const reload: unknown = await owner.client.reload().catch((cause: unknown) => cause);
    expect(reload).toBeInstanceOf(McpRpcError);
    if (!(reload instanceof McpRpcError)) throw reload;
    expect(reload.reloadConfigNotice).toBe(known);
    expect(reload.message).toBe(known);
    const list: unknown = await owner.client.list().catch((cause: unknown) => cause);
    expect(list).toBeInstanceOf(McpRpcError);
    if (!(list instanceof McpRpcError)) throw list;
    expect(list.reloadConfigNotice).toBeUndefined();
    socket.responseMessage = `${known} remote-secret`;
    const invalid: unknown = await owner.client.reload().catch((cause: unknown) => cause);
    expect(invalid).toBeInstanceOf(McpRpcError);
    if (!(invalid instanceof McpRpcError)) throw invalid;
    expect(invalid.reloadConfigNotice).toBeUndefined();
    expect(invalid.message).not.toContain("remote-secret");
    expect(invalid.cause).toBeUndefined();
  } finally {
    owner.close();
    await closed;
  }
  expect(socket.physicallyClosed).toBe(true);
  expect(socket.requests).toEqual(["mcp/reload", "mcp/list", "mcp/reload"]);
});
