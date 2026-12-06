import {
  memoryUsageParamsSchema,
  memoryUsageResponseSchema,
  type MemoryUsageParams,
  type MemoryUsageResponse,
} from "./memory-usage-protocol.js";
export interface MemoryUsageConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  supported(): boolean;
}
export interface MemoryUsageClient {
  usage(params?: MemoryUsageParams): Promise<MemoryUsageResponse>;
}
/** One bounded page on the original negotiated connection; no fallback to an empty ledger. */
export function createMemoryUsageClient(connection: MemoryUsageConnection): MemoryUsageClient {
  return {
    async usage(params = {}) {
      const input = memoryUsageParamsSchema.parse(params);
      if (!connection.isCurrent()) throw new Error("记忆用量查询连接已变化，请重新查询。");
      if (!connection.supported())
        throw new Error("后台不支持记忆用量查询，请升级 daemon 并重新连接。");
      const result = await connection.call("memory/usage", input);
      if (!connection.isCurrent()) throw new Error("记忆用量查询连接已变化，未采用迟到结果。");
      return memoryUsageResponseSchema.parse(result);
    },
  };
}
