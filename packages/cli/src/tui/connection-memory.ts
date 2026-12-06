import { createMemoryUsageClient } from "@codant/api/memory-usage-client";
import {
  memoryCatalogResponseSchema,
  memoryReadResponseSchema,
  type MemoryCatalogParams,
  type MemoryReadParams,
} from "@codant/api/protocol";
import type { TuiDaemonClient } from "./connection.js";

export function memoryReader(
  client: Pick<TuiDaemonClient, "call" | "connected">,
  supported: boolean,
  isCurrent: () => boolean,
  usageSupported = false,
) {
  async function request<T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
  ): Promise<T> {
    if (!client.connected || !isCurrent())
      throw new Error("daemon 连接已变化，已读内容保留，请按Home重新打开");
    if (!supported) throw new Error("记忆浏览需要新版daemon，请升级并重新连接");
    const result = await client.call(method, params);
    if (!isCurrent() || !client.connected) throw new Error("读取连接已变化，请按Home重新打开");
    return parse(result);
  }
  const usage = createMemoryUsageClient({
    call: (method, params) => client.call(method, params),
    isCurrent: () => client.connected && isCurrent(),
    supported: () => usageSupported,
  });
  return {
    usage: usage.usage,
    catalog: (params: MemoryCatalogParams) =>
      request(
        "memory/catalog",
        { ...params, cwd: process.cwd() },
        memoryCatalogResponseSchema.parse,
      ),
    read: (params: MemoryReadParams) =>
      request("memory/read", params, memoryReadResponseSchema.parse),
  };
}
