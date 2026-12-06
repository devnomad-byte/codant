import {
  modelDiscoverParamsSchema,
  modelDiscoverResponseSchema,
  type ModelDiscoverParams,
  type ModelDiscoverResponse,
} from "./model-discovery-protocol.js";
import { initializeModelDiscoveryResponseSchema } from "./protocol-initialization.js";

export interface ModelDiscoveryConnection {
  /** Raw RPC on one dedicated, uninitialized connection; honor the remaining timeout. */
  call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  isCurrent(): boolean;
}
export interface ModelDiscoveryClient {
  discover(params?: ModelDiscoverParams): Promise<ModelDiscoverResponse>;
}

/** One explicit refresh, without fallback or replay after an unconfirmed reply. */
export function createModelDiscoveryClient(
  connection: ModelDiscoveryConnection,
): ModelDiscoveryClient {
  let initialization: Promise<void> | undefined;
  return {
    async discover(params = {}) {
      const input = modelDiscoverParamsSchema.parse(params);
      if (!connection.isCurrent()) throw new Error("模型发现连接已改变，未发送请求。");
      const deadline = performance.now() + 130_000;
      const remaining = (): number => {
        const time = deadline - performance.now();
        if (time <= 0) throw new Error("模型发现协商超时，发现请求未发送；不自动重试。");
        return time;
      };
      initialization ??= (async () => {
        const value = await connection.call(
          "daemon/initialize",
          { protocolVersion: "0.1", requestModelDiscovery: true },
          remaining(),
        );
        const peer = initializeModelDiscoveryResponseSchema.safeParse(value);
        if (!peer.success || !peer.data.capabilities.includes("model/discover"))
          throw new Error("Daemon未确认模型发现能力；请求未发送，请升级或检查 daemon。");
      })();
      await initialization;
      if (!connection.isCurrent()) throw new Error("模型发现连接已改变，未发送请求。");
      const value = await connection.call("model/discover", input, remaining());
      if (!connection.isCurrent())
        throw new Error("模型发现结果未确认；请检查 daemon 配置，不自动重发。");
      const result = modelDiscoverResponseSchema.safeParse(value);
      if (!result.success) throw new Error("模型发现回执格式无效，结果未确认；不自动重发。");
      return result.data;
    },
  };
}
