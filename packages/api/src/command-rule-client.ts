import {
  rememberCommandParamsSchema,
  rememberCommandResponseSchema,
  commandRuleListParamsSchema,
  commandRuleListResponseSchema,
  commandRuleRevokeParamsSchema,
  commandRuleRevokeResponseSchema,
  type RememberCommandParams,
  type CommandRuleListParams,
  type CommandRuleRevokeParams,
} from "./command-rule-protocol.js";

export interface CommandRuleConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  supported(): boolean;
}

/** Shared by CLI/UI/SDK. A lost mutation response is never automatically replayed. */
export function createCommandRuleClient(connection: CommandRuleConnection) {
  async function call<T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
  ) {
    if (!connection.isCurrent()) throw new Error("原命令规则连接已变化。");
    if (!connection.supported())
      throw new Error("当前 daemon 未协商持久命令规则，请升级并重新连接。");
    const result = await connection.call(method, params);
    if (!connection.isCurrent())
      throw new Error("原连接已变化，规则操作结果待查阅；请勿自动重发批准。");
    return parse(result);
  }
  return {
    remember: (params: RememberCommandParams) =>
      call(
        "approval/rememberCommand",
        rememberCommandParamsSchema.parse(params),
        rememberCommandResponseSchema.parse,
      ),
    list: (params: CommandRuleListParams = {}) =>
      call(
        "commandRule/list",
        commandRuleListParamsSchema.parse(params),
        commandRuleListResponseSchema.parse,
      ),
    revoke: (params: CommandRuleRevokeParams) =>
      call(
        "commandRule/revoke",
        commandRuleRevokeParamsSchema.parse(params),
        commandRuleRevokeResponseSchema.parse,
      ),
  };
}
export type CommandRuleClient = ReturnType<typeof createCommandRuleClient>;
