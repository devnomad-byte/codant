import { z } from "zod";
import {
  taskGetParamsSchema,
  taskSubmitResponseSchema,
  taskGetResponseSchema,
  taskCancelParamsSchema,
  busEventNotificationSchema,
  taskCancelResponseSchema,
  busSubscribeResponseSchema,
} from "./protocol.js";
import { huntSubmitParamsSchema } from "./hunt-protocol.js";
import { createHuntClient, HuntClientError } from "./hunt-client.js";
import {
  taskArtifactListParamsSchema,
  taskArtifactReadParamsSchema,
  taskArtifactListResponseSchema,
  taskArtifactReadResponseSchema,
} from "./hunt-artifact-protocol.js";
import { createHuntArtifactClient } from "./hunt-artifact-client.js";
import {
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";
import { taskPlanParamsSchema, taskPlanResponseSchema } from "./task-plan-protocol.js";
import {
  McpDaemonTransportError,
  McpDaemonRpcError,
  assertMcpPermissionCeiling,
} from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import { mcpToolResult } from "./mcp-tool-result.js";

type Receipt = z.infer<typeof taskSubmitResponseSchema>;
type State = z.infer<typeof taskGetResponseSchema>;
const timeoutMs = z.int().min(1).max(600_000).default(600_000);
const submit = z
  .strictObject({
    ...huntSubmitParamsSchema.shape,
    action: z.literal("submit").default("submit"),
    real: z.literal(true).default(true),
    wait: z.boolean().default(true),
    timeoutMs,
  })
  .pipe(
    huntSubmitParamsSchema.safeExtend({
      action: z.literal("submit"),
      wait: z.boolean(),
      timeoutMs: timeoutMs.unwrap(),
    }),
  );
const legacySubmit = z.strictObject({
  action: z.literal("submit").default("submit"),
  task: huntSubmitParamsSchema.shape.title,
  acceptance: huntSubmitParamsSchema.shape.acceptance,
  cwd: huntSubmitParamsSchema.shape.cwd,
  deliverable: huntSubmitParamsSchema.shape.deliverable,
  checkIds: huntSubmitParamsSchema.shape.checkIds,
  fromTaskId: huntSubmitParamsSchema.shape.fromTaskId,
  fromArtifactId: huntSubmitParamsSchema.shape.fromArtifactId,
  wait: z.boolean().default(true),
  timeoutMs,
});
const argumentsSchema = z.union([
  submit,
  legacySubmit,
  taskGetParamsSchema.extend({ action: z.literal("status") }),
  taskGetParamsSchema.extend({ action: z.literal("wait"), timeoutMs }),
  taskCancelParamsSchema.extend({ action: z.literal("cancel") }),
  taskInspectParamsSchema.safeExtend({ action: z.literal("inspect") }),
  taskEvidenceParamsSchema.extend({ action: z.literal("evidence") }),
  taskPlanParamsSchema.extend({ action: z.literal("plan") }),
  taskArtifactListParamsSchema.extend({ action: z.literal("artifacts") }),
  taskArtifactReadParamsSchema.extend({ action: z.literal("artifactRead") }),
]);
export const mcpHuntDefinition = {
  name: "codant_hunt",
  description:
    "提交完整 title（旧 task 字段为完整正文别名）/acceptance/deliverable/checkIds/fromTaskId/fromArtifactId 原围猎计划。" +
    "submit 默认等待原根任务终态；wait:false 仅确认受理，wait/status 按原 ID 继续观察。" +
    "inspect/evidence/plan/artifacts/artifactRead 使用原分页游标读取全部证据与保留工件；cancel 精确原 taskId。" +
    "围猎没有提交 UUID，原 taskId/rootTaskId 取得后才发送 progressToken 进度。mode 不受支持；宿主 plan 未派发。",
  inputSchema: {
    ...z.toJSONSchema(argumentsSchema, { io: "input" }),
    allOf: [
      {
        if: { properties: { action: { const: "inspect" } }, required: ["action"] },
        then: {
          oneOf: [
            { required: ["taskId"], not: { required: ["submissionId"] } },
            { required: ["submissionId"], not: { required: ["taskId"] } },
          ],
        },
      },
    ],
  },
};
class OriginalHuntCallFailure extends Error {
  constructor(
    readonly method: string,
    cause: unknown,
    readonly outcome: "not_sent" | "unknown",
    readonly acquired: unknown,
    readonly received: { kind: "result" } | { kind: "error"; code: number } | undefined,
  ) {
    super("Original Hunt RPC failed or remains unconfirmed", { cause });
  }
}
/** Original same-client Hunt factory; no pre-dispatch ID invention or second execution kernel. */
export function createMcpHuntTool(owner: McpDaemonOwner): {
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
      const original: Promise<Readonly<Record<string, unknown>>> = run(args, context);
      return original;
    },
  };
  async function wait(
    client: ReturnType<typeof createHuntClient>,
    taskId: string,
    context: McpRequestContext,
    duration: number,
  ): Promise<{ timedOut: boolean; state: State }> {
    let timedOut = false,
      changed = false;
    let wake: (() => void) | undefined;
    const notify = (): void => {
      changed = true;
      wake?.();
      wake = undefined;
    };
    const unobserve = owner.observe((method, value) => {
      if (method !== "bus/event") return;
      const event = busEventNotificationSchema.parse(value);
      if (
        event.taskId === taskId &&
        ["task/statusChanged", "task/cancelled", "task/accepted"].includes(event.kind)
      )
        notify();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      notify();
    }, duration);
    context.signal.addEventListener("abort", notify);
    try {
      await client.subscribe();
      for (;;) {
        if (!context.isCurrent()) throw new Error("Original MCP wait detached");
        changed = false;
        const state = await client.get({ taskId });
        if (state.task.id !== taskId) throw new Error("Original Hunt task identity changed");
        if (["completed", "failed", "cancelled"].includes(state.task.status))
          return { timedOut: false, state };
        if (timedOut) return { timedOut: true, state };
        if (!changed)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    } finally {
      clearTimeout(timer);
      unobserve();
      context.signal.removeEventListener("abort", notify);
    }
  }
  async function run(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>> {
    const parsed = argumentsSchema.safeParse(args);
    if (!parsed.success)
      return mcpToolResult(
        {
          phase: "validation",
          outcome: "not_sent",
          reason: "Invalid codant_hunt arguments; mode and submission UUID are unsupported",
        },
        {},
        true,
      );
    const input = parsed.data;
    let phase = "admission",
      receipt: Receipt | undefined,
      taskId: string | undefined;
    if ("taskId" in input) taskId = input.taskId;
    let observedFinished = false,
      cancelId: string | undefined,
      resolveAccepted: ((id: string | undefined) => void) | undefined;
    const accepted = new Promise<string | undefined>((resolve) => {
      resolveAccepted = resolve;
    });
    const identity = (): Record<string, string> => ({
      ...(taskId === undefined ? {} : { taskId }),
      ...(receipt === undefined ? {} : { rootTaskId: receipt.rootTaskId }),
      ...("submissionId" in input && input.submissionId !== undefined
        ? { submissionId: input.submissionId }
        : {}),
      ...("entryId" in input ? { entryId: input.entryId } : {}),
    });
    let lastAcquired: { method: string; value: unknown } | undefined, lastState: State | undefined;
    const responses: Readonly<Record<string, z.ZodType>> = {
      "task/submit": taskSubmitResponseSchema,
      "task/get": taskGetResponseSchema,
      "task/cancel": taskCancelResponseSchema,
      "bus/subscribe": busSubscribeResponseSchema,
      "task/inspect": taskInspectResponseSchema,
      "task/evidence": taskEvidenceResponseSchema,
      "task/plan": taskPlanResponseSchema,
      "task/artifactList": taskArtifactListResponseSchema,
      "task/artifactRead": taskArtifactReadResponseSchema,
    };
    const originalResponse = (
      method: string,
      params: Record<string, unknown>,
      raw: unknown,
    ): unknown => {
      const result = responses[method]?.safeParse(raw);
      if (result?.success !== true) return undefined;
      if (method === "task/submit") {
        const value = taskSubmitResponseSchema.parse(result.data);
        if (value.rootTaskId !== value.taskId || (taskId !== undefined && value.taskId !== taskId))
          return undefined;
      } else if (method === "task/get") {
        const value = taskGetResponseSchema.parse(result.data);
        if (
          value.task.id !== params.taskId ||
          (receipt !== undefined && value.task.rootTaskId !== receipt.rootTaskId)
        )
          return undefined;
      } else if (method === "task/inspect") {
        const value = taskInspectResponseSchema.parse(result.data);
        if (
          value.status === "found" &&
          ((params.taskId !== undefined && value.task.id !== params.taskId) ||
            (typeof params.limit === "number" && value.children.length > params.limit))
        )
          return undefined;
      } else if (method === "task/evidence") {
        const value = taskEvidenceResponseSchema.parse(result.data);
        if (
          value.status === "found" &&
          (value.taskId !== params.taskId ||
            (typeof params.limit === "number" && value.data.length > params.limit))
        )
          return undefined;
      } else if (method === "task/plan") {
        const value = taskPlanResponseSchema.parse(result.data);
        if (value.status !== "unsupported" && value.taskId !== params.taskId) return undefined;
        if (
          value.status === "found" &&
          value.confirmed !== undefined &&
          typeof params.limit === "number" &&
          value.confirmed.data.length > params.limit
        )
          return undefined;
      } else if (method === "task/artifactList") {
        const value = taskArtifactListResponseSchema.parse(result.data);
        if (typeof params.limit === "number" && value.data.length > params.limit) return undefined;
      } else if (method === "task/artifactRead") {
        const value = taskArtifactReadResponseSchema.parse(result.data);
        if (
          value.entryId !== params.entryId ||
          (typeof params.limit === "number" && value.chunks.length > params.limit)
        )
          return undefined;
      }
      return result.data;
    };
    const remember = (method: string, value: unknown): void => {
      lastAcquired = { method, value };
      if (method === "task/submit") {
        receipt = taskSubmitResponseSchema.parse(value);
        taskId = receipt.taskId;
        cancelId = taskId;
        resolveAccepted?.(taskId);
      } else if (method === "task/get") lastState = taskGetResponseSchema.parse(value);
    };
    const call = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      try {
        const raw = await owner.call(method, params);
        const value = originalResponse(method, params, raw);
        if (value === undefined) throw new Error("Original Hunt response identity changed");
        remember(method, value);
        return value;
      } catch (error) {
        let acquired: unknown,
          received: { kind: "result" } | { kind: "error"; code: number } | undefined;
        const response = error instanceof McpDaemonTransportError ? error.received : undefined;
        if (response !== null && typeof response === "object" && "result" in response) {
          received = { kind: "result" };
          acquired = originalResponse(method, params, response.result);
          if (acquired !== undefined) remember(method, acquired);
        } else if (
          response !== null &&
          typeof response === "object" &&
          "error" in response &&
          response.error instanceof McpDaemonRpcError
        )
          received = { kind: "error", code: response.error.code };
        if (error instanceof McpDaemonRpcError) received = { kind: "error", code: error.code };
        throw new OriginalHuntCallFailure(
          method,
          error,
          error instanceof McpDaemonTransportError ? error.kind : "unknown",
          acquired,
          received,
        );
      }
    };
    const connection = {
      call,
      ready: Promise.resolve(owner.initialization),
      isCurrent: () => owner.isCurrent(),
      get supportsPermissionCeiling() {
        return owner.supportsPermissionCeiling;
      },
    };
    const client = createHuntClient(connection),
      artifacts = createHuntArtifactClient(connection);
    try {
      if (!owner.isCurrent() || !context.isCurrent())
        throw new Error("Original Hunt owner changed");
      if (input.action === "submit" || input.action === "wait") {
        context.onCancel(async () => {
          const original = await accepted;
          if (original === undefined || observedFinished) return;
          await client.cancel({
            taskId: original,
            reason: "Original MCP request explicitly cancelled",
          });
        });
      }
      if (input.action === "submit") {
        assertMcpPermissionCeiling(owner);
        if (context.hostMode === "plan")
          throw new HuntClientError("No original Hunt plan mode DTO", "not-sent");
        const fields = Object.fromEntries(
          Object.entries(input).filter(
            ([key]) => !["action", "wait", "timeoutMs", "task"].includes(key),
          ),
        );
        const request = huntSubmitParamsSchema.parse({
          ...fields,
          ...("task" in input ? { title: input.task, real: true } : {}),
          cwd: input.cwd ?? process.cwd(),
        });
        phase = "submit";
        receipt = await client.submit({ ...request, permissionCeiling: context.hostMode });
        taskId = receipt.taskId;
        if (receipt.rootTaskId !== taskId) throw new Error("Original Hunt root receipt changed");
        cancelId = taskId;
        resolveAccepted?.(taskId);
        await context.progress(JSON.stringify({ phase: "accepted", ...receipt }));
        if (!input.wait) {
          observedFinished = true;
          return mcpToolResult({ status: "accepted", receipt }, identity());
        }
        phase = "wait";
        const result = await wait(client, taskId, context, input.timeoutMs);
        observedFinished = !result.timedOut;
        return mcpToolResult(
          { receipt, ...result },
          identity(),
          result.timedOut || ["failed", "cancelled"].includes(result.state.task.status),
        );
      }
      const { action, ...params } = input;
      phase = action;
      if (action === "wait") {
        const original = await client.get({ taskId: input.taskId });
        if (original.task.id !== input.taskId)
          throw new Error("Original Hunt wait identity changed");
        cancelId = input.taskId;
        resolveAccepted?.(cancelId);
        const result = await wait(client, input.taskId, context, input.timeoutMs);
        observedFinished = !result.timedOut;
        return mcpToolResult(
          result,
          identity(),
          result.timedOut || ["failed", "cancelled"].includes(result.state.task.status),
        );
      }
      if (action === "status")
        return mcpToolResult(await client.get(taskGetParamsSchema.parse(params)), identity());
      if (action === "cancel") {
        const original = await client.get({ taskId: input.taskId });
        if (original.task.id !== input.taskId || !context.isCurrent())
          throw new Error("Original Hunt cancellation identity changed");
        return mcpToolResult(await client.cancel(taskCancelParamsSchema.parse(params)), identity());
      }
      if (action === "inspect")
        return mcpToolResult(
          taskInspectResponseSchema.parse(await call("task/inspect", params)),
          identity(),
        );
      if (action === "evidence")
        return mcpToolResult(
          taskEvidenceResponseSchema.parse(await call("task/evidence", params)),
          identity(),
        );
      if (action === "plan")
        return mcpToolResult(
          taskPlanResponseSchema.parse(await call("task/plan", params)),
          identity(),
        );
      if (action === "artifacts")
        return mcpToolResult(
          await artifacts.list(taskArtifactListParamsSchema.parse(params)),
          identity(),
        );
      if (action === "artifactRead")
        return mcpToolResult(
          await artifacts.read(taskArtifactReadParamsSchema.parse(params)),
          identity(),
        );
      throw new Error("Unknown Hunt action");
    } catch (error) {
      let outcome = "unknown",
        received: { kind: string; code?: number } | undefined;
      const queue: unknown[] = [error],
        seen = new Set<unknown>();
      for (let checked = 0; checked < 16 && queue.length > 0; checked++) {
        const current = queue.shift();
        if (seen.has(current)) continue;
        seen.add(current);
        if (current instanceof HuntClientError) outcome = current.outcome;
        if (current instanceof OriginalHuntCallFailure) {
          outcome = current.outcome;
          received ??= current.received;
        }
        if (current instanceof McpDaemonRpcError)
          received ??= { kind: "error", code: current.code };
        if (current instanceof AggregateError) queue.push(...current.errors.slice(0, 16));
        if (current instanceof Error && current.cause !== undefined) queue.push(current.cause);
      }
      return mcpToolResult(
        {
          phase,
          outcome: phase === "admission" ? "not_sent" : outcome,
          ...identity(),
          ...(receipt === undefined ? {} : { receipt }),
          ...(received === undefined ? {} : { received }),
          ...(lastAcquired === undefined
            ? {}
            : { acquiredMethod: lastAcquired.method, acquired: lastAcquired.value }),
          ...(lastState === undefined ? {} : { originalState: lastState }),
          reason:
            "Original Hunt request is failed or unconfirmed; query its real IDs without automatic replay",
        },
        identity(),
        true,
      );
    } finally {
      resolveAccepted?.(cancelId);
    }
  }
}
