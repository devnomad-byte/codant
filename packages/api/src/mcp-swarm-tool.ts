import { z } from "zod";
import { swarmMessageParamsSchema, swarmMessageResponseSchema } from "./protocol.js";
import {
  McpDaemonRpcError,
  McpDaemonTransportError,
  assertMcpPermissionCeiling,
} from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import { mcpToolResult } from "./mcp-tool-result.js";

/** Exact current SwarmHub projection; this read never invents persistent history or crops the working set. */
const snapshotSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  ants: z.array(
    z.strictObject({
      id: z.string().min(1),
      caste: z.string(),
      status: z.enum(["pending-init", "running", "interrupted", "completed", "failed", "shutdown"]),
      depth: z.number().int().nonnegative(),
      agentPath: z.string(),
      spawnedAt: z.number().int().nonnegative(),
      lastActiveAt: z.number().int().nonnegative(),
      detail: z.string().optional(),
    }),
  ),
  tasks: z.array(
    z.strictObject({
      id: z.string().min(1),
      title: z.string(),
      status: z.enum(["pending", "claimed", "running", "completed", "failed", "cancelled"]),
      claimedBy: z.string().min(1).optional(),
    }),
  ),
  pheromones: z.array(
    z.strictObject({
      taskId: z.string().min(1),
      type: z.enum(["alarm", "intent", "doubt", "trail", "success"]),
      effective: z.number(),
      count: z.number().int().nonnegative(),
    }),
  ),
});
const argumentsSchema = z.union([
  z.strictObject({ action: z.literal("snapshot").default("snapshot") }),
  swarmMessageParamsSchema
    .extend({ action: z.literal("message") })
    .refine(
      (input) => Buffer.byteLength(input.content, "utf8") <= 65_536,
      "Original mailbox byte budget exceeded",
    ),
]);
export const mcpSwarmDefinition = {
  name: "codant_swarm",
  description:
    "完整原 SwarmHub 当前工作集快照（snapshot，默认）：蚁状态、原任务标题和信息素，" +
    "不是持久历史的完整列表。message 仅执行用户明确请求的原 swarm/message 定向消息，" +
    "保留原 antId 与确认回执；协作唤醒是新的只读执行身份，不借用用户权限。" +
    "无公开 deliveryMode 或 mode 参数；不虚构新任务 ID，不自动重发或裁剪结果。",
  inputSchema: z.toJSONSchema(argumentsSchema, { io: "input" }),
};

export function createMcpSwarmTool(owner: McpDaemonOwner): {
  handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>>;
} {
  return {
    handle(args, context) {
      context.onDetach(() =>
        original === undefined
          ? Promise.resolve()
          : original.then(
              () => {},
              () => {},
            ),
      );
      const original: Promise<Readonly<Record<string, unknown>>> = handle(args, context);
      return original;
    },
  };
  async function handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>> {
    const parsed = argumentsSchema.safeParse(args);
    if (!parsed.success)
      return mcpToolResult(
        { phase: "validation", outcome: "not_sent", reason: "Invalid codant_swarm arguments" },
        {},
        true,
      );
    const input = parsed.data;
    const method = input.action === "message" ? "swarm/message" : "swarm/snapshot";
    const identity = input.action === "message" ? { antId: input.antId } : {};
    const params =
      input.action === "message"
        ? swarmMessageParamsSchema.parse({ antId: input.antId, content: input.content })
        : {};
    const decode = (raw: unknown): unknown =>
      input.action === "message"
        ? { ...identity, ...swarmMessageResponseSchema.parse(raw) }
        : snapshotSchema.parse(raw);
    let acquired: unknown;
    let admitted = false;
    try {
      if (!context.isCurrent() || !owner.isCurrent())
        throw new McpDaemonTransportError(
          "not_sent",
          new Error("Original observation no longer active"),
        );
      if (input.action === "message") assertMcpPermissionCeiling(owner);
      admitted = true;
      acquired = decode(await owner.call(method, params));
      if (!context.isCurrent()) throw new Error("Original observation ended after receipt");
      return mcpToolResult(acquired, identity);
    } catch (error) {
      let received: { kind: "result" } | { kind: "error"; code: number } | undefined;
      if (
        error instanceof McpDaemonTransportError &&
        error.received !== null &&
        typeof error.received === "object"
      ) {
        if ("result" in error.received) {
          received = { kind: "result" };
          try {
            acquired ??= decode(error.received.result);
          } catch {
            /* Unvalidated wire data never becomes fact. */
          }
        } else if ("error" in error.received && error.received.error instanceof McpDaemonRpcError)
          received = { kind: "error", code: error.received.error.code };
      }
      if (error instanceof McpDaemonRpcError) received = { kind: "error", code: error.code };
      return mcpToolResult(
        {
          phase: method,
          outcome:
            error instanceof McpDaemonTransportError
              ? error.kind
              : admitted
                ? "unknown"
                : "not_sent",
          ...identity,
          ...(received === undefined ? {} : { received }),
          ...(acquired === undefined
            ? {}
            : { acquired: { method, value: acquired, adoption: "unconfirmed" } }),
          reason:
            "Original swarm action failed or remains unconfirmed; retain this original antId/receipt and never replay automatically",
        },
        identity,
        true,
      );
    }
  }
}
