import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponseSchema,
} from "./history-attachment-protocol.js";
import {
  sessionStartParamsSchema,
  sessionStartResponseSchema,
  sessionResumeV4ParamsSchema,
  sessionAttachResponseSchema,
  sessionResumeResponseSchema,
  sessionListParamsSchema,
  sessionListResponseSchema,
  sessionCatalogParamsSchema,
  sessionCatalogResponseSchema,
  sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryReadParamsSchema,
  sessionHistoryReadResponseSchema,
  sessionHistoryCloseParamsSchema,
  sessionHistoryCloseResponseSchema,
  modeSetResponseSchema,
  taskCancelResponseSchema,
} from "./protocol.js";
import {
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";
import {
  sessionSendV13ParamsSchema,
  sessionSendCeilingParamsSchema,
} from "./daily-input-protocol.js";
import { sessionSendV6ResponseSchema } from "./submission-protocol.js";
import type { SessionTaskAcceptedNotification } from "./submission-protocol.js";
import { createSessionImageClient, SessionImageClientError } from "./session-image-client.js";
import { execModeSchema } from "./exec-protocol.js";
import type { ExecMode } from "./exec-protocol.js";
import {
  McpDaemonInitializationError,
  McpDaemonTransportError,
  McpDaemonRpcError,
  assertMcpPermissionCeiling,
  mcpHostModeRejection,
  selectMcpHostMode,
} from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import { McpStdioLifecycleError } from "./mcp-stdio.js";
import { mcpToolResult } from "./mcp-tool-result.js";

const mode = execModeSchema.optional();
const sendBase = sessionSendV13ParamsSchema.unwrap();
const send = sendBase.omit({ submissionId: true }).extend({
  action: z.literal("send"),
  submissionId: sendBase.shape.submissionId.optional(),
  mode,
});
const status = taskInspectParamsSchema.safeExtend({ action: z.literal("status") });
const cancel = taskInspectParamsSchema.safeExtend({
  action: z.literal("cancel"),
  sessionId: z.string().min(1).max(256),
  reason: z.string().max(1024).optional(),
});
const argumentsSchema = z.union([
  sessionStartParamsSchema.extend({
    action: z.literal("start"),
    cwd: z.string().min(1).optional(),
    mode,
  }),
  sessionResumeV4ParamsSchema.extend({
    action: z.literal("resume"),
    cwd: z.string().min(1).optional(),
    mode,
  }),
  send,
  sessionListParamsSchema.extend({ action: z.literal("list") }),
  sessionCatalogParamsSchema.extend({ action: z.literal("catalog") }),
  sessionHistoryOpenParamsSchema.extend({ action: z.literal("historyOpen") }),
  sessionHistoryReadParamsSchema.extend({
    includeAttachments: z.literal(true).optional(),
    action: z.literal("historyRead"),
  }),
  sessionHistoryCloseParamsSchema.extend({ action: z.literal("historyClose") }),
  status,
  taskEvidenceParamsSchema.extend({ action: z.literal("evidence") }),
  cancel,
]);
export const mcpSessionDefinition = {
  name: "codant_session",
  description:
    "原会话 start/send/resume/list；catalog 与 historyOpen/historyRead/historyClose 完整分页读取。" +
    "historyRead 的 includeAttachments:true 公开保存的有序图文引用、文件选择和附件事实，未重新核验资产或模型交付。" +
    "send 支持原 images/files/init operation 与 submissionId；原 progressToken 存在时先输出原 UUID 与真实受理进度。" +
    "status 按原 taskId 或 submissionId 查询持久事实；evidence 使用原 fullTaskCursor/nextCursor；" +
    "cancel 必须提供原 sessionId 与准确任务或 UUID，不能取消后来会话轮次。preview 只是预览，未知结果不能重发。",
  inputSchema: {
    ...z.toJSONSchema(argumentsSchema, { io: "input" }),
    allOf: [
      {
        if: { properties: { action: { enum: ["status", "cancel"] } }, required: ["action"] },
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
function output(value: unknown, isError = false): Readonly<Record<string, unknown>> {
  return mcpToolResult(value, {}, isError);
}
function originalFailure(
  error: unknown,
  originalResult: (value: unknown) => unknown,
): {
  kind: "not_sent" | "unknown";
  acquired?: unknown;
  received?: { kind: "result" } | { kind: "error"; code: number };
} {
  const queue: unknown[] = [error];
  let kind: "not_sent" | "unknown" = "unknown",
    acquired: unknown;
  let response: { kind: "result" } | { kind: "error"; code: number } | undefined;
  for (let checked = 0; queue.length > 0 && checked < 16; checked++) {
    const current = queue.shift();
    if (current instanceof SessionImageClientError) {
      kind = current.kind;
      acquired ??= originalResult(current.acquired);
    }
    if (current instanceof McpDaemonRpcError) response ??= { kind: "error", code: current.code };
    if (current instanceof McpDaemonTransportError) {
      kind = current.kind;
      const received = current.received;
      if (received !== null && typeof received === "object" && "result" in received) {
        response ??= { kind: "result" };
        acquired ??= originalResult(received.result);
      } else if (
        received !== null &&
        typeof received === "object" &&
        "error" in received &&
        received.error instanceof McpDaemonRpcError
      ) {
        response ??= { kind: "error", code: received.error.code };
      }
    }
    if (current instanceof AggregateError) queue.push(...current.errors.slice(0, 16));
    if (current instanceof Error && current.cause !== undefined) queue.push(current.cause);
  }
  return {
    kind,
    ...(acquired === undefined ? {} : { acquired }),
    ...(response === undefined ? {} : { received: response }),
  };
}
export interface McpSessionTool {
  handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>>;
}
/** One daemon client owns transient admission only; durable UUID/task/history remain in the daemon. */
export function createMcpSessionTool(owner: McpDaemonOwner): McpSessionTool {
  const mutating = new Set<string>();
  const acquire = (sessionId: string): (() => void) => {
    if (mutating.has(sessionId) || mutating.size >= 16)
      throw new Error("Original MCP session mutation is already active or full");
    mutating.add(sessionId);
    return () => {
      mutating.delete(sessionId);
    };
  };
  return {
    handle(args, context) {
      // Fix the cleanup owner before starting any original call.
      context.onDetach(() =>
        work === undefined
          ? Promise.resolve()
          : work.then(
              () => {},
              () => {},
            ),
      );
      const work: Promise<Readonly<Record<string, unknown>>> = run(args, context);
      return work;
    },
  };
  async function setMode(
    sessionId: string,
    selected: ExecMode,
    context?: McpRequestContext,
  ): Promise<void> {
    const attached = sessionAttachResponseSchema.parse(
      await owner.call("session/attach", { sessionId }),
    );
    if (attached.sessionId !== sessionId) throw new Error("Original session attachment changed");
    const scene = owner.sessionScene;
    const assertCurrentAttachment = (): void => {
      if (
        context !== undefined &&
        (context.signal.aborted ||
          !context.isCurrent() ||
          !owner.isCurrent() ||
          owner.selectedSessionId !== sessionId ||
          owner.sessionScene !== scene)
      )
        throw new Error("Original MCP request or attachment changed");
    };
    assertCurrentAttachment();
    if (attached.mode === selected) return;
    if (attached.status === "busy") throw new Error("Cannot change another active turn mode");
    const confirmed = modeSetResponseSchema.parse(
      await owner.call("mode/set", { sessionId, mode: selected }),
    );
    if (confirmed.mode !== selected) throw new Error("Original session mode confirmation changed");
    assertCurrentAttachment();
  }
  async function run(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>> {
    const parsed = argumentsSchema.safeParse(args);
    if (!parsed.success)
      return output(
        { phase: "validation", outcome: "not_sent", reason: "Invalid codant_session arguments" },
        true,
      );
    const input = parsed.data;
    let phase = "admission",
      sessionId: string | undefined,
      submissionId: string | undefined;
    let receipt: SessionTaskAcceptedNotification | undefined,
      completed = false;
    let returned: { action: string; value: unknown } | undefined;
    let awaitingAction: string | undefined;
    let taskId: string | undefined;
    if ("sessionId" in input) sessionId = input.sessionId;
    if ("submissionId" in input) submissionId = input.submissionId;
    if ("taskId" in input) taskId = input.taskId;
    let release: (() => void) | undefined;
    const render = (value: unknown, isError = false): Readonly<Record<string, unknown>> =>
      mcpToolResult(
        value,
        {
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(submissionId === undefined ? {} : { submissionId }),
          ...(taskId === undefined
            ? receipt === undefined
              ? {}
              : { taskId: receipt.taskId }
            : { taskId }),
          ...("handle" in input ? { handle: input.handle } : {}),
        },
        isError,
      );
    const responses: Readonly<Record<string, z.ZodType>> = {
      start: sessionStartResponseSchema,
      resume: sessionResumeResponseSchema,
      send: sessionSendV6ResponseSchema,
      list: sessionListResponseSchema,
      catalog: sessionCatalogResponseSchema,
      historyOpen: sessionHistoryOpenResponseSchema,
      historyRead:
        input.action === "historyRead" && input.includeAttachments === true
          ? sessionHistoryAttachmentReadResponseSchema
          : sessionHistoryReadResponseSchema,
      historyClose: sessionHistoryCloseResponseSchema,
      evidence: taskEvidenceResponseSchema,
      status: taskInspectResponseSchema,
      cancelQuery: taskInspectResponseSchema,
      cancel: taskCancelResponseSchema,
    };
    const originalResult = (action: string | undefined, value: unknown): unknown => {
      if (action === undefined) return undefined;
      const response = responses[action]?.safeParse(value);
      if (response?.success !== true) return undefined;
      if (action === "start" || action === "resume") {
        const parsed = sessionStartResponseSchema.safeParse(response.data);
        const resumed = sessionResumeResponseSchema.safeParse(response.data);
        const id = parsed.success
          ? parsed.data.sessionId
          : resumed.success
            ? resumed.data.sessionId
            : undefined;
        if (id === undefined || (sessionId !== undefined && id !== sessionId)) return undefined;
      }
      if (action === "send") {
        const parsed = sessionSendV6ResponseSchema.safeParse(response.data);
        if (!parsed.success || sessionId === undefined || submissionId === undefined)
          return undefined;
        const identity = parsed.data.status === "pending" ? parsed.data : parsed.data.receipt;
        if (identity.sessionId !== sessionId || identity.submissionId !== submissionId)
          return undefined;
      }
      if (action === "historyOpen" && input.action === "historyOpen") {
        const parsed = sessionHistoryOpenResponseSchema.safeParse(response.data);
        if (!parsed.success || parsed.data.id !== input.id || parsed.data.source !== input.source)
          return undefined;
      }
      if (action === "historyRead" && input.action === "historyRead") {
        const parsed = (
          input.includeAttachments === true
            ? sessionHistoryAttachmentReadResponseSchema
            : sessionHistoryReadResponseSchema
        ).safeParse(response.data);
        if (!parsed.success || parsed.data.cursor !== input.cursor) return undefined;
      }
      if (action === "status" || action === "cancelQuery") {
        const parsed = taskInspectResponseSchema.safeParse(response.data);
        if (
          !parsed.success ||
          (parsed.data.status === "found" && taskId !== undefined && parsed.data.task.id !== taskId)
        )
          return undefined;
      }
      if (action === "evidence") {
        const parsed = taskEvidenceResponseSchema.safeParse(response.data);
        if (!parsed.success || (parsed.data.status === "found" && parsed.data.taskId !== taskId))
          return undefined;
      }
      return response.data;
    };
    const call = async (
      action: string,
      method: string,
      params: Record<string, unknown>,
      channel = owner,
    ): Promise<unknown> => {
      phase = action;
      awaitingAction = action;
      const raw = await channel.call(method, params);
      const value = originalResult(action, raw);
      if (value === undefined) throw new Error("Original session response identity changed");
      returned = { action, value };
      awaitingAction = undefined;
      return value;
    };
    try {
      if (!context.isCurrent() || !owner.isCurrent()) throw new Error("Original owner changed");
      if (input.action === "start" || input.action === "resume") {
        assertMcpPermissionCeiling(owner);
        const selected = selectMcpHostMode(input.mode, context.hostMode);
        const cwd = input.cwd ?? process.cwd();
        const method = input.action === "start" ? "session/start" : "session/resume";
        const openSelection = owner.openSelection;
        if (
          openSelection === undefined ||
          !owner.negotiated.supportsAttachment ||
          !owner.negotiated.capabilities.includes("mode/set") ||
          (input.action === "resume" && !owner.negotiated.supportsResumeCwd)
        )
          throw new Error("Original session selection or attachment capability unavailable");
        phase = "startupMode";
        let closing: Promise<void> | undefined;
        const closeSelection = (): Promise<void> =>
          (closing ??= (async () => {
            const peer = await opening.catch((error: unknown) => {
              if (error instanceof McpDaemonInitializationError)
                throw new McpStdioLifecycleError([error], [error.closeOriginal]);
              // Initialization already confirmed close when it returned a normal error.
              return undefined;
            });
            if (peer === undefined || peer === owner) return;
            try {
              await peer.close();
            } catch (error) {
              throw new McpStdioLifecycleError([error], [() => peer.close()]);
            }
          })());
        const opening = (async () => {
          context.onDetach(closeSelection);
          return openSelection.call(owner, context.signal);
        })();
        const peer = await opening;
        const assertSelection = (): void => {
          assertMcpPermissionCeiling(owner);
          assertMcpPermissionCeiling(peer);
          if (
            context.signal.aborted ||
            !context.isCurrent() ||
            peer === owner ||
            peer.negotiated.instanceId !== owner.negotiated.instanceId ||
            peer.selectedSessionId !== undefined
          )
            throw new Error("Original unbound MCP selection connection unavailable");
        };
        assertSelection();
        if (
          !peer.negotiated.capabilities.includes("mode/set") ||
          !peer.negotiated.capabilities.includes(method) ||
          (input.action === "resume" && !peer.negotiated.supportsResumeCwd)
        )
          throw new Error(
            "Original daemon startup mode or session selection capability unavailable",
          );
        const prepared = modeSetResponseSchema.parse(
          await peer.call("mode/set", { mode: selected }),
        );
        if (prepared.mode !== selected) throw new Error("Original startup mode was not confirmed");
        assertSelection();
        const result =
          input.action === "start"
            ? sessionStartResponseSchema.parse(await call("start", method, { cwd }, peer))
            : sessionResumeResponseSchema.parse(
                await call(
                  "resume",
                  method,
                  {
                    cwd,
                    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
                  },
                  peer,
                ),
              );
        sessionId = result.sessionId;
        release = acquire(sessionId);
        phase = "selectionClose";
        await closeSelection();
        if (context.signal.aborted || !context.isCurrent() || !owner.isCurrent())
          throw new Error("Original MCP request changed before attachment");
        phase = "mode";
        await setMode(sessionId, selected, context);
        const response = {
          action: input.action,
          ...result,
          mode: selected,
          ...(input.action === "resume"
            ? { previewComplete: false, historyAction: "historyOpen" }
            : {}),
        };
        if (owner.hookConfigWarnings !== undefined) {
          const responseWithWarnings = render({
            ...response,
            hookConfigWarnings: owner.hookConfigWarnings,
          });
          if (responseWithWarnings.isError !== true) return responseWithWarnings;
        }
        return render(response);
      }
      if (input.action === "send") {
        assertMcpPermissionCeiling(owner);
        const selected = selectMcpHostMode(input.mode, context.hostMode);
        sessionId = input.sessionId;
        submissionId = input.submissionId ?? randomUUID();
        const supplied = Object.fromEntries(
          Object.entries(input).filter(([key]) => key !== "action" && key !== "mode"),
        );
        const request = sessionSendCeilingParamsSchema.parse({
          ...supplied,
          submissionId,
          permissionCeiling: selected,
        });
        release = acquire(sessionId);
        let resolveReceipt:
          ((value: SessionTaskAcceptedNotification | undefined) => void) | undefined;
        const accepted = new Promise<SessionTaskAcceptedNotification | undefined>((resolve) => {
          resolveReceipt = resolve;
        });
        let progressWork: Promise<void> = Promise.resolve();
        context.onCancel(async () => {
          const original = await accepted;
          if (original === undefined || completed) return;
          taskCancelResponseSchema.parse(
            await owner.call("task/cancel", {
              taskId: original.taskId,
              reason: "Original MCP request explicitly cancelled",
            }),
          );
        });
        try {
          await context.progress(JSON.stringify({ phase: "submission", sessionId, submissionId }));
          if (!context.isCurrent())
            throw new Error("Original MCP observation cancelled before send");
          phase = "mode";
          await setMode(sessionId, selected);
          if (!context.isCurrent())
            throw new Error("Original MCP observation cancelled before send");
          phase = "send";
          awaitingAction = "send";
          const result = await createSessionImageClient(owner).send(request, (original) => {
            if (receipt !== undefined) return;
            receipt = original;
            resolveReceipt?.(original);
            progressWork = context.progress(JSON.stringify({ phase: "accepted", ...original }));
            // The original progress promise is adopted below; prevent a floating early rejection.
            void progressWork.catch(() => {});
          });
          completed = true;
          returned = { action: "send", value: result };
          awaitingAction = undefined;
          await progressWork;
          return render(result);
        } finally {
          resolveReceipt?.(receipt);
          if (completed) await progressWork;
          else void progressWork.catch(() => {});
        }
      }
      if (input.action === "list")
        return render(sessionListResponseSchema.parse(await call("list", "session/list", {})));
      const { action, ...params } = input;
      phase = action;
      if (action === "catalog")
        return render(
          sessionCatalogResponseSchema.parse(await call("catalog", "session/catalog", params)),
        );
      if (action === "historyOpen")
        return render(
          sessionHistoryOpenResponseSchema.parse(
            await call("historyOpen", "session/historyOpen", params),
          ),
        );
      if (action === "historyRead")
        return render(
          (input.includeAttachments === true
            ? sessionHistoryAttachmentReadResponseSchema
            : sessionHistoryReadResponseSchema
          ).parse(
            await call(
              "historyRead",
              "session/historyRead",
              input.includeAttachments === true
                ? sessionHistoryAttachmentReadParamsSchema.parse(params)
                : params,
            ),
          ),
        );
      if (action === "historyClose")
        return render(
          sessionHistoryCloseResponseSchema.parse(
            await call("historyClose", "session/historyClose", params),
          ),
        );
      if (action === "evidence")
        return render(
          taskEvidenceResponseSchema.parse(await call("evidence", "task/evidence", params)),
        );
      if (!owner.negotiated.supportsTaskQueries) throw new Error("Original task query unavailable");
      if (action === "status")
        return render(
          taskInspectResponseSchema.parse(await call("status", "task/inspect", params)),
        );
      if (action === "cancel") {
        sessionId = input.sessionId;
        submissionId = input.submissionId;
        const { action: cancelAction, reason, ...selection } = input;
        if (cancelAction !== "cancel") throw new Error("Original cancellation action changed");
        const found = taskInspectResponseSchema.parse(
          await call("cancelQuery", "task/inspect", selection),
        );
        if (found.status !== "found")
          return render({ action, cancelled: false, query: found }, true);
        if (!context.isCurrent())
          throw new Error("Original MCP observation ended before cancellation");
        taskId = found.task.id;
        const result = taskCancelResponseSchema.parse(
          await call("cancel", "task/cancel", {
            taskId: found.task.id,
            ...(reason === undefined ? {} : { reason }),
          }),
        );
        return render({
          action,
          sessionId,
          ...(submissionId === undefined ? {} : { submissionId }),
          taskId: found.task.id,
          ...result,
        });
      }
      throw new Error("Unknown original session action");
    } catch (error) {
      const modeRejection =
        phase === "admission" ? mcpHostModeRejection(error, "Session") : undefined;
      const failure = originalFailure(error, (value) => originalResult(awaitingAction, value));
      const acquired =
        failure.acquired === undefined
          ? returned
          : { action: awaitingAction, value: failure.acquired };
      if (acquired?.action === "start" || acquired?.action === "resume") {
        const started = sessionStartResponseSchema.safeParse(acquired.value);
        const resumed = sessionResumeResponseSchema.safeParse(acquired.value);
        sessionId ??= started.success
          ? started.data.sessionId
          : resumed.success
            ? resumed.data.sessionId
            : undefined;
      }
      if (acquired?.action === "status" || acquired?.action === "cancelQuery") {
        const found = taskInspectResponseSchema.safeParse(acquired.value);
        if (found.success && found.data.status === "found") taskId ??= found.data.task.id;
      }
      return render(
        {
          phase,
          outcome: phase === "admission" || phase === "startupMode" ? "not_sent" : failure.kind,
          reason:
            modeRejection ??
            (phase === "startupMode"
              ? "Original startup mode is unconfirmed; session selection was not sent"
              : "Original session operation failed or remains unconfirmed; retain its IDs and query without replay"),
          ...(failure.received === undefined ? {} : { received: failure.received }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(submissionId === undefined ? {} : { submissionId }),
          ...(taskId === undefined ? {} : { taskId }),
          ...(receipt === undefined ? {} : { receipt }),
          ...(acquired === undefined
            ? {}
            : { acquiredAction: acquired.action, acquired: acquired.value }),
        },
        true,
      );
    } finally {
      release?.();
    }
  }
}
