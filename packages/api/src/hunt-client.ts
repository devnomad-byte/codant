import type { z } from "zod";
import {
  initializeV12ResponseSchema,
  taskSubmitResponseSchema,
  taskCancelParamsSchema,
  taskCancelResponseSchema,
  taskGetParamsSchema,
  taskGetResponseSchema,
  busSubscribeParamsSchema,
  busSubscribeResponseSchema,
  busStateParamsSchema,
  busStateResponseSchema,
  approvalRespondParamsSchema,
  approvalRespondResponseSchema,
} from "./protocol.js";
import {
  HUNT_PROTOCOL_VERSION,
  HUNT_PLAN_CAPABILITY,
  huntSubmitParamsSchema,
  huntSubmitCeilingParamsSchema,
} from "./hunt-protocol.js";
import type { HuntSubmitCeilingParams } from "./hunt-protocol.js";
import { initializeSharedHuntResponseSchema } from "./protocol-initialization.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";

export interface HuntClientConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Original initialize receipt from this exact connection, never a reconstructed capability list. */
  ready?: Promise<unknown>;
  readonly supportsPermissionCeiling?: boolean;
  isCurrent?: () => boolean;
}
export class HuntClientError extends Error {
  constructor(
    message: string,
    readonly outcome: "not-sent" | "unknown" | "invalid-response",
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "HuntClientError";
  }
}
export interface HuntClient {
  submit(params: HuntSubmitCeilingParams): Promise<z.infer<typeof taskSubmitResponseSchema>>;
  cancel(
    params: z.infer<typeof taskCancelParamsSchema>,
  ): Promise<z.infer<typeof taskCancelResponseSchema>>;
  get(params: z.infer<typeof taskGetParamsSchema>): Promise<z.infer<typeof taskGetResponseSchema>>;
  subscribe(
    params?: z.infer<typeof busSubscribeParamsSchema>,
  ): Promise<z.infer<typeof busSubscribeResponseSchema>>;
  state(
    params?: z.infer<typeof busStateParamsSchema>,
  ): Promise<z.infer<typeof busStateResponseSchema>>;
  respondApproval(
    params: z.infer<typeof approvalRespondParamsSchema>,
  ): Promise<z.infer<typeof approvalRespondResponseSchema>>;
}

type HuntInitialization = z.infer<typeof initializeSharedHuntResponseSchema>;

/** Same-connection Hunt methods. A failed submit is never retried or downgraded. */
export function createHuntClient(connection: HuntClientConnection): HuntClient {
  let initialized: Promise<HuntInitialization> | undefined;
  const current = (): void => {
    if (connection.isCurrent?.() === false)
      throw new HuntClientError("围猎连接归属已变化。", "not-sent");
  };
  const ready = (): Promise<HuntInitialization> => {
    current();
    initialized ??= (async () => {
      let value: unknown;
      let usesSharedReady = false;
      try {
        const externalReady = connection.ready;
        usesSharedReady = externalReady !== undefined && externalReady !== null;
        value = await (externalReady ??
          connection.call("daemon/initialize", { protocolVersion: HUNT_PROTOCOL_VERSION }));
      } catch (cause) {
        const unsupported =
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          (cause.code === -32001 || cause.code === -32601);
        throw new HuntClientError(
          unsupported
            ? "后台不支持协议0.12，请升级daemon/client后重新连接；尚未提交围猎任务。"
            : "围猎初始化未取得回执，尚未提交任务；请检查原连接失败原因。",
          "not-sent",
          cause,
        );
      }
      current();
      const schema = usesSharedReady
        ? initializeSharedHuntResponseSchema
        : initializeV12ResponseSchema;
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        throw new HuntClientError(
          usesSharedReady
            ? "围猎初始化需要有效的0.12–0.14回执，请升级daemon/client后重新连接；尚未提交任务。"
            : "围猎初始化需要有效的0.12回执，请升级daemon/client后重新连接；尚未提交任务。",
          "not-sent",
          parsed.error,
        );
      const result = parsed.data;
      if (
        result.huntPlan === undefined ||
        !(result.capabilities as readonly string[]).includes(HUNT_PLAN_CAPABILITY)
      )
        throw new HuntClientError("后台不支持完整0.12围猎计划，请升级后重新连接。", "not-sent");
      return result;
    })();
    return initialized;
  };
  const call = async <T>(
    method: string,
    params: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<T> => {
    const peer = await ready();
    current();
    if (!(peer.capabilities as readonly string[]).includes(method))
      throw new HuntClientError("后台缺少围猎方法：" + method, "not-sent");
    let value: unknown;
    try {
      value = await connection.call(method, params);
    } catch (cause) {
      throw new HuntClientError(
        "围猎请求未取得回执；请查询原任务，避免重复提交。",
        "unknown",
        cause,
      );
    }
    if (connection.isCurrent?.() === false)
      throw new HuntClientError("围猎请求后连接归属变化；结果未确认。", "unknown");
    const parsed = schema.safeParse(value);
    if (!parsed.success)
      throw new HuntClientError("围猎回执无效。", "invalid-response", parsed.error);
    return parsed.data;
  };
  return {
    async submit(params) {
      const capped = hasPermissionCeiling(params);
      if (
        capped &&
        (connection.supportsPermissionCeiling !== true || params.permissionCeiling === undefined)
      )
        throw new HuntClientError("原连接未协商显式执行上限，围猎尚未提交。", "not-sent");
      const input = (capped ? huntSubmitCeilingParamsSchema : huntSubmitParamsSchema).parse(params);
      if (capped) {
        const peer = await ready();
        if (!("permissionCeiling" in peer) || peer.permissionCeiling?.version !== 1)
          throw new HuntClientError("原初始化回执未确认执行上限，围猎尚未提交。", "not-sent");
      }
      return call("task/submit", input, taskSubmitResponseSchema);
    },
    cancel: (params) =>
      call("task/cancel", taskCancelParamsSchema.parse(params), taskCancelResponseSchema),
    get: (params) => call("task/get", taskGetParamsSchema.parse(params), taskGetResponseSchema),
    subscribe: (params = {}) =>
      call("bus/subscribe", busSubscribeParamsSchema.parse(params), busSubscribeResponseSchema),
    state: (params = {}) =>
      call("bus/state", busStateParamsSchema.parse(params), busStateResponseSchema),
    respondApproval: (params) =>
      call(
        "approval/respond",
        approvalRespondParamsSchema.parse(params),
        approvalRespondResponseSchema,
      ),
  };
}
