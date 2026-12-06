/** Native IPC owner for the thin CLI; browser consumers import only mcp-client. */
import { createConnection } from "node:net";
import { runtimePaths } from "@codant/core/platform";
import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import { responseSchema } from "./protocol.js";
import { negotiateSessionProtocol } from "./session-handshake.js";
import { createMcpClient, McpClientError, McpRpcError } from "./mcp-client.js";
import type { McpClient } from "./mcp-client.js";
import { createNetworkClient } from "./network-client.js";
import type { NetworkClient } from "./network-client.js";
import { ModelCapacityClient } from "./model-capacity-client.js";
import { modelCapacityChangedSchema, MODEL_CAPACITY_METHODS } from "./model-capacity-protocol.js";
import { initializeModelCapacityResponseSchema } from "./protocol-initialization.js";
import { INPUT_QUEUE_PROTOCOL_VERSION } from "./session-queue-protocol.js";

class IpcNotSentError extends Error {}
export async function connectMcpClient(
  dataDirectory?: string,
  options: {
    interactive?: boolean;
    signal?: AbortSignal;
    onCapacityChanged?: (notification: unknown) => void;
    capacityOnly?: boolean;
  } = {},
): Promise<{
  client: McpClient;
  network: NetworkClient;
  capacity: ModelCapacityClient;
  instanceId: string;
  close(): void;
}> {
  if (options.signal?.aborted) throw new McpClientError("not_sent", options.signal.reason);
  const socket = createConnection(runtimePaths(dataDirectory).endpoint),
    decoder = new JsonLineDecoder();
  let connected = false,
    closed = false,
    ready = false,
    initializing = true,
    nextId = 0;
  const pending = new Map<
    string,
    {
      method: string;
      resolve(value: unknown): void;
      reject(error: unknown): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let rejectConnect: ((error: unknown) => void) | undefined;
  function close(): void {
    if (closed) return;
    closed = true;
    ready = false;
    options.signal?.removeEventListener("abort", close);
    const error = new McpClientError("unknown");
    rejectConnect?.(error);
    rejectConnect = undefined;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    socket.destroy();
  }
  function call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (closed || !connected || pending.size >= 32)
      return Promise.reject(new IpcNotSentError("MCP IPC request not dispatched"));
    let frame: string, id: string;
    try {
      if (!Number.isSafeInteger(nextId + 1))
        throw new IpcNotSentError("MCP request ID unavailable");
      id = `mcp-${++nextId}`;
      frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      if (
        Buffer.byteLength(frame) > MAX_FRAME_BYTES ||
        socket.writableLength + Buffer.byteLength(frame) > MAX_FRAME_BYTES
      )
        throw new IpcNotSentError("MCP IPC request exceeds frame budget");
    } catch (error) {
      return Promise.reject(
        error instanceof IpcNotSentError
          ? error
          : new IpcNotSentError("MCP request could not be encoded"),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        close,
        initializing ? 5000 : method === "model/capacityProbe" ? 45000 : 30000,
      );
      pending.set(id, { method, resolve, reject, timer });
      try {
        socket.write(frame, (error) => {
          if (error) close();
        });
      } catch {
        close();
      }
    });
  }
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      for (const frame of decoder.push(chunk)) {
        const value: unknown = JSON.parse(frame);
        // Existing callers ignore invalidations; optional observers receive only validated frames.
        const capacityNotice = modelCapacityChangedSchema.safeParse(value);
        if (capacityNotice.success) {
          try {
            options.onCapacityChanged?.(capacityNotice.data);
          } catch {
            // An optional display observer must not change this connection's RPC outcome.
          }
          continue;
        }
        const response = responseSchema.parse(value);
        if (response.id === null) throw new Error("Uncorrelated MCP response");
        const item = pending.get(response.id);
        if (!item) throw new Error("Uncorrelated MCP response");
        pending.delete(response.id);
        clearTimeout(item.timer);
        if ("error" in response)
          item.reject(
            new McpRpcError(
              response.error.code,
              ready && !closed && item.method === "mcp/reload" ? response.error.message : undefined,
            ),
          );
        else item.resolve(response.result);
      }
    } catch {
      close();
    }
  });
  socket.on("error", close);
  socket.on("close", close);
  options.signal?.addEventListener("abort", close, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      rejectConnect = reject;
      const timer = setTimeout(close, 5000);
      socket.once("connect", () => {
        clearTimeout(timer);
        if (closed) return;
        connected = true;
        rejectConnect = undefined;
        resolve();
      });
      socket.once("close", () => clearTimeout(timer));
    });
    const negotiated = options.capacityOnly
      ? await (async () => {
          const response = initializeModelCapacityResponseSchema.parse(
            await call("daemon/initialize", {
              protocolVersion: INPUT_QUEUE_PROTOCOL_VERSION,
              requestPermissionCeiling: true,
              requestModelCapacity: true,
              nonInteractive: true,
            }),
          );
          return {
            instanceId: response.instanceId,
            supportsMcp: false,
            supportsNetworkStatus: false,
            supportsModelCapacity: MODEL_CAPACITY_METHODS.every((method) =>
              response.capabilities.includes(method),
            ),
          };
        })()
      : await negotiateSessionProtocol(
          { call },
          () => connected && !closed,
          (error) => error instanceof McpRpcError && error.code === -32001,
          {
            nonInteractive: options.interactive !== true,
            isInvalidInitializeParams: (error) =>
              error instanceof McpRpcError && error.code === -32602,
          },
        );
    ready = true;
    initializing = false;
    const client = createMcpClient({
      call,
      supported: negotiated.supportsMcp,
      isCurrent: () => ready && !closed,
      isNotSent: (error) => error instanceof IpcNotSentError,
    });
    const network = createNetworkClient({
      call,
      supported: negotiated.supportsNetworkStatus,
      isCurrent: () => ready && !closed,
      isNotSent: (error) => error instanceof IpcNotSentError,
      rpcCode: (error) => (error instanceof McpRpcError ? error.code : undefined),
    });
    const capacity = new ModelCapacityClient({
      call,
      instanceId: negotiated.instanceId,
      supported: negotiated.supportsModelCapacity,
      isCurrent: () => ready && !closed,
    });
    return { client, network, capacity, instanceId: negotiated.instanceId, close };
  } catch (error) {
    close();
    throw new McpClientError("not_sent", error);
  }
}
