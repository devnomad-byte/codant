import {
  SANDBOX_RESPONSE_BYTES,
  sandboxStatusParamsSchema,
  sandboxStatusResponseSchema,
  sandboxResourcesParamsSchema,
  sandboxResourcesResponseSchema,
} from "./sandbox-protocol.js";
import type {
  SandboxStatusParams,
  SandboxStatusResponse,
  SandboxResourcesParams,
  SandboxResourcesResponse,
} from "./sandbox-protocol.js";

export const sandboxMethods = {
  "sandbox/status": [sandboxStatusParamsSchema, sandboxStatusResponseSchema],
  "sandbox/resources": [sandboxResourcesParamsSchema, sandboxResourcesResponseSchema],
} as const;
export type SandboxQueryMethod = keyof typeof sandboxMethods;
export type SandboxQueryResult<M extends SandboxQueryMethod> = ReturnType<
  (typeof sandboxMethods)[M][1]["parse"]
>;
export interface SandboxClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
}
export interface SandboxClient {
  status(params?: SandboxStatusParams): Promise<SandboxStatusResponse>;
  resources(params?: SandboxResourcesParams): Promise<SandboxResourcesResponse>;
}
export function createSandboxClient(connection: SandboxClientConnection): SandboxClient {
  async function call<M extends SandboxQueryMethod>(
    method: M,
    params: unknown,
  ): Promise<SandboxQueryResult<M>> {
    if (!connection.isCurrent()) throw new Error("沙箱查询连接已改变。");
    const input = sandboxMethods[method][0].parse(params);
    const result = await connection.call(method, input, 30_000);
    if (!connection.isCurrent()) throw new Error("沙箱查询连接已改变，请重新查询。");
    if (new TextEncoder().encode(JSON.stringify(result)).length > SANDBOX_RESPONSE_BYTES)
      throw new Error("沙箱诊断超过单页上限。");
    return sandboxMethods[method][1].parse(result) as SandboxQueryResult<M>;
  }
  return {
    async status(params = {}) {
      const result = await call("sandbox/status", params);
      if (
        result.mode !== (params.mode ?? "workspace-write") ||
        (params.workspace !== undefined && result.workspace !== params.workspace)
      )
        throw new Error("沙箱状态与原工作区/模式不符。");
      return result;
    },
    async resources(params = {}) {
      const result = await call("sandbox/resources", params);
      if (params.cursor && params.cursor === result.nextCursor)
        throw new Error("沙箱资源游标没有前进。");
      if (
        result.data.length > (params.limit ?? 16) ||
        (params.workspace !== undefined && result.workspace !== params.workspace)
      )
        throw new Error("沙箱资源页与原工作区/数量不符。");
      if (new Set(result.data.map((row) => row.id)).size !== result.data.length)
        throw new Error("沙箱资源页包含重复来源。");
      return result;
    },
  };
}
