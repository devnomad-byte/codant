import { z } from "zod";
import { createPlanClient } from "./plan-client.js";
import type { PlanClient } from "./plan-client.js";
import { createUsageClient } from "./usage-client.js";
import type { UsageClient } from "./usage-client.js";
import { createWorkspaceDiffClient } from "./workspace-diff-client.js";
import type { WorkspaceDiffClient } from "./workspace-diff-client.js";
import { sessionPlanParamsSchema, sessionPlanResponseSchema } from "./session-plan-protocol.js";
import { sessionUsageParamsSchema, sessionUsageResponseSchema } from "./session-usage-protocol.js";
import {
  sessionWorkspaceDiffParamsSchema,
  sessionWorkspaceDiffResponseSchema,
} from "./workspace-diff-protocol.js";
import {
  sessionContextParamsSchema,
  sessionContextResponseSchema,
  sessionCompactParamsSchema,
  sessionCompactResponseSchema,
  sessionRefreshParamsSchema,
  sessionRefreshResponseSchema,
} from "./protocol.js";
import {
  McpDaemonRpcError,
  McpDaemonTransportError,
  assertMcpPermissionCeiling,
} from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import { mcpToolResult } from "./mcp-tool-result.js";

const argumentsSchema = z.union([
  sessionContextParamsSchema.extend({ action: z.literal("get").default("get") }),
  sessionCompactParamsSchema.extend({ action: z.literal("compact") }),
  sessionRefreshParamsSchema.extend({ action: z.literal("refresh") }),
  sessionPlanParamsSchema.extend({ action: z.literal("plan") }),
  sessionUsageParamsSchema.extend({ action: z.literal("usage") }),
  sessionWorkspaceDiffParamsSchema.options[0].unwrap().extend({ action: z.literal("diff") }),
  sessionWorkspaceDiffParamsSchema.options[1].unwrap().extend({ action: z.literal("diff") }),
  sessionWorkspaceDiffParamsSchema.options[2].unwrap().extend({ action: z.literal("diff") }),
]);
export const mcpContextDefinition = {
  name: "codant_context",
  description:
    "原会话 context 占用（get，默认）；明确 compact/refresh 原动作；plan/usage 原事实分页；" +
    "diff 的 open/page/close 原始字节分页。sessionId 必须是本 MCP 连接原先 start/resume/attach 的会话，" +
    "此工具不会偷偷切换场景。保完整 source/coverage/unknown、预算、cursor/queryId/version与转换未执行声明；" +
    "不足能力或过预算明确拒绝，不剪裁或补造零。旧游标只在原场景内续读，diff 明确 close 后才能刷新。",
  inputSchema: z.toJSONSchema(argumentsSchema, { io: "input" }),
};
class OriginalContextCallFailure extends Error {
  constructor(
    readonly method: string,
    cause: unknown,
    readonly outcome: "not_sent" | "unknown",
    readonly acquired: unknown,
    readonly received: { kind: "result" } | { kind: "error"; code: number } | undefined,
  ) {
    super("Original context action failed or remains unconfirmed", { cause });
  }
}
interface SceneClients {
  readonly scene: object;
  readonly plan: PlanClient;
  readonly usage: UsageClient;
  readonly diff: WorkspaceDiffClient;
}
/** All original issued pages remain attached to one actual daemon selection, never a per-call replacement. */
export function createMcpContextTool(owner: McpDaemonOwner): {
  handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>>;
} {
  let clients: SceneClients | undefined;
  const current = (scene: object): boolean => owner.isCurrent() && owner.sessionScene === scene;
  const decode = (method: string, params: Record<string, unknown>, raw: unknown): unknown => {
    if (method === "session/context") return sessionContextResponseSchema.parse(raw);
    if (method === "session/compact") return sessionCompactResponseSchema.parse(raw);
    if (method === "session/refresh") return sessionRefreshResponseSchema.parse(raw);
    if (method === "session/plan") {
      const value = sessionPlanResponseSchema.parse(raw);
      if (value.status !== "unsupported" && value.sessionId !== params.sessionId)
        throw new Error("Original plan owner differs");
      return value;
    }
    if (method === "session/usage") {
      const value = sessionUsageResponseSchema.parse(raw);
      if (value.status !== "unsupported" && value.sessionId !== params.sessionId)
        throw new Error("Original usage owner differs");
      return value;
    }
    if (method === "session/workspaceDiff") {
      const value = sessionWorkspaceDiffResponseSchema.parse(raw);
      if (params.kind === "close") {
        if (value.kind !== "closed" || value.queryId !== params.queryId)
          throw new Error("Original close receipt differs");
      } else if (
        value.kind !== "page" ||
        value.sessionId !== params.sessionId ||
        (params.kind === "page" &&
          (value.queryId !== params.queryId || value.version !== params.version))
      )
        throw new Error("Original diff owner differs");
      return value;
    }
    throw new Error("Unsupported original context method");
  };
  const call = async (
    scene: object,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<unknown> => {
    let acquired: unknown;
    try {
      if (!current(scene))
        throw new McpDaemonTransportError(
          "not_sent",
          new Error("Original context scene changed before dispatch"),
        );
      const raw = await owner.call(method, params, timeoutMs);
      acquired = decode(method, params, raw);
      if (!current(scene)) throw new Error("Original context scene changed during read");
      return acquired;
    } catch (error) {
      let received: { kind: "result" } | { kind: "error"; code: number } | undefined;
      const response = error instanceof McpDaemonTransportError ? error.received : undefined;
      if (response !== null && typeof response === "object" && "result" in response) {
        received = { kind: "result" };
        try {
          acquired ??= decode(method, params, response.result);
        } catch {
          /* Invalid wire data never becomes acquired fact. */
        }
      } else if (
        response !== null &&
        typeof response === "object" &&
        "error" in response &&
        response.error instanceof McpDaemonRpcError
      )
        received = { kind: "error", code: response.error.code };
      if (error instanceof McpDaemonRpcError) received = { kind: "error", code: error.code };
      throw new OriginalContextCallFailure(
        method,
        error,
        error instanceof McpDaemonTransportError ? error.kind : "unknown",
        acquired,
        received,
      );
    }
  };
  const originalClients = (): SceneClients => {
    if (clients !== undefined && clients.scene === owner.sessionScene) return clients;
    const scene = owner.sessionScene;
    const originalCall = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<unknown> => call(scene, method, params, timeoutMs);
    const isCurrent = (): boolean => current(scene);
    clients = {
      scene,
      plan: createPlanClient({
        call: originalCall,
        isCurrent,
        supportsTaskPlan: owner.negotiated.supportsTaskPlan,
        supportsSessionPlan: owner.negotiated.supportsSessionPlan,
        supportsTaskObservation: owner.negotiated.supportsTaskObservation,
      }),
      usage: createUsageClient({
        call: originalCall,
        isCurrent,
        supported: owner.negotiated.supportsUsage,
      }),
      diff: createWorkspaceDiffClient({
        call: originalCall,
        isCurrent,
        supported: owner.negotiated.supportsWorkspaceDiff,
      }),
    };
    return clients;
  };
  return {
    handle(args, context) {
      context.onDetach(() =>
        work === undefined
          ? Promise.resolve()
          : work.then(
              () => {},
              () => {},
            ),
      );
      const work: Promise<Readonly<Record<string, unknown>>> = handle(args, context);
      return work;
    },
  };
  async function handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>> {
    const parsed = argumentsSchema.safeParse(args);
    if (!parsed.success)
      return mcpToolResult(
        { phase: "validation", outcome: "not_sent", reason: "Invalid codant_context arguments" },
        {},
        true,
      );
    const input = parsed.data,
      identity = { sessionId: input.sessionId };
    let phase = "admission";
    try {
      if (!context.isCurrent() || !owner.isCurrent() || owner.selectedSessionId !== input.sessionId)
        throw new Error(
          "Original selected session unavailable; explicitly start/resume/attach the intended session first",
        );
      const original = originalClients();
      if (input.action === "compact" || input.action === "refresh")
        assertMcpPermissionCeiling(owner);
      const params = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "action"));
      if (input.action === "compact") params.permissionCeiling = context.hostMode;
      let value: unknown;
      if (input.action === "plan") {
        phase = "session/plan";
        value = await original.plan.session(sessionPlanParamsSchema.parse(params));
      } else if (input.action === "usage") {
        phase = "session/usage";
        value = await original.usage.read(sessionUsageParamsSchema.parse(params));
      } else if (input.action === "diff") {
        phase = "session/workspaceDiff";
        value = await original.diff.query(sessionWorkspaceDiffParamsSchema.parse(params));
      } else {
        const method =
          input.action === "get"
            ? "session/context"
            : input.action === "compact"
              ? "session/compact"
              : "session/refresh";
        if (!owner.negotiated.capabilities.includes(method))
          throw new Error("Original context action was not negotiated");
        phase = method;
        value = await call(
          original.scene,
          method,
          params,
          input.action === "compact" ? 600_000 : 30_000,
        );
      }
      return mcpToolResult(value, identity);
    } catch (error) {
      let failure: OriginalContextCallFailure | undefined;
      const queue: unknown[] = [error],
        seen = new Set<unknown>();
      for (let checked = 0; queue.length > 0 && checked < 16; checked++) {
        const value = queue.shift();
        if (seen.has(value)) continue;
        seen.add(value);
        if (value instanceof OriginalContextCallFailure) failure ??= value;
        if (value instanceof AggregateError) queue.push(...value.errors.slice(0, 16));
        if (value instanceof Error && value.cause !== undefined) queue.push(value.cause);
      }
      return mcpToolResult(
        {
          phase,
          outcome: failure?.outcome ?? (phase === "admission" ? "not_sent" : "unknown"),
          ...identity,
          ...(failure?.received === undefined ? {} : { received: failure.received }),
          ...(failure?.acquired === undefined
            ? {}
            : {
                acquired: {
                  method: failure.method,
                  value: failure.acquired,
                  adoption: "unconfirmed",
                },
              }),
          reason:
            "Original context action failed or remains unconfirmed; retain its complete source. Do not repeat compact/refresh. Read-only pages may only confirm the exact original request on the same scene; old cursors cannot move to a new selection.",
        },
        identity,
        true,
      );
    }
  }
}
