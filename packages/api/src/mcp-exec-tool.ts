import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createExecClient, ExecClientError } from "./exec-client.js";
import {
  EXEC_CHUNK_BYTES,
  execRequestSchema,
  execCeilingRequestSchema,
  execModeSchema,
  execStatusParamsSchema,
  execStatusResponseSchema,
  execCancelParamsSchema,
  execCancelResponseSchema,
  execResultSchema,
  execInputOpenResponseSchema,
  execInputAppendResponseSchema,
  execResultReadResponseSchema,
  execResultCloseResponseSchema,
} from "./exec-protocol.js";
import type { ExecResult } from "./exec-protocol.js";
import type { SessionTaskAcceptedNotification } from "./submission-protocol.js";
import {
  McpDaemonTransportError,
  McpDaemonRpcError,
  assertMcpPermissionCeiling,
  mcpHostModeRejection,
  selectMcpHostMode,
} from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import { mcpToolResult } from "./mcp-tool-result.js";

const run = execRequestSchema.omit({ submissionId: true, checkIds: true }).extend({
  action: z.literal("run").default("run"),
  submissionId: execRequestSchema.shape.submissionId.optional(),
  cwd: z.string().min(1).max(32768).optional(),
  mode: execModeSchema.optional(),
  timeoutMs: z.int().min(1).max(600_000).default(600_000),
});
const promptRun = run.omit({ text: true }).extend({ prompt: execRequestSchema.shape.text });
const argumentsSchema = z.union([
  run,
  promptRun,
  execStatusParamsSchema.extend({ action: z.literal("status") }),
  execCancelParamsSchema.extend({ action: z.literal("cancel") }),
]);
export const mcpExecDefinition = {
  name: "codant_exec",
  description:
    "原 exec 非交互执行，run（默认）支持完整 text 或旧 prompt、cwd、modelAlias、images、" +
    "ephemeral/resumeLast/skipGitRepoCheck 与原 submissionId；缺省 confirm，无审批 UI 时原审批立即拒绝。" +
    "原 progressToken 存在时先输出 UUID，再输出真实受理任务 ID；status/cancel 精确同 UUID。" +
    "完整 reply、answerCompleted/taskValidation/physicalClosed 各自保留；超时或断线不重发、不自动取消。",
  inputSchema: z.toJSONSchema(argumentsSchema, { io: "input" }),
};
class OriginalExecCallFailure extends Error {
  constructor(
    readonly method: string,
    cause: unknown,
    readonly outcome: "not_sent" | "unknown",
    readonly acquired: unknown,
    readonly received: { kind: "result" } | { kind: "error"; code: number } | undefined,
  ) {
    super("Original exec RPC failed or remains unconfirmed", { cause });
  }
}
/** Actual shared ExecClient consumes the original MCP daemon transport, without a second socket. */
export function createMcpExecTool(owner: McpDaemonOwner): {
  handle(
    args: Readonly<Record<string, unknown>>,
    context: McpRequestContext,
  ): Promise<Readonly<Record<string, unknown>>>;
} {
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
        { phase: "validation", outcome: "not_sent", reason: "Invalid codant_exec arguments" },
        {},
        true,
      );
    const input = parsed.data;
    const submissionId = input.submissionId ?? randomUUID();
    let phase = "admission",
      completed = false;
    let receipt: SessionTaskAcceptedNotification | undefined,
      originalResult: ExecResult | undefined;
    let acquired: { result: ExecResult; reply: string | undefined } | undefined;
    let lastAcquired: { method: string; value: unknown } | undefined;
    let resolveAccepted: ((value: SessionTaskAcceptedNotification | undefined) => void) | undefined;
    const accepted = new Promise<SessionTaskAcceptedNotification | undefined>((resolve) => {
      resolveAccepted = resolve;
    });
    const identity = (): Record<string, string> => ({
      submissionId,
      ...(receipt === undefined
        ? {}
        : { sessionId: receipt.sessionId, taskId: receipt.taskId, rootTaskId: receipt.rootTaskId }),
    });
    const matchingReceipt = (value: SessionTaskAcceptedNotification): boolean =>
      value.submissionId === submissionId &&
      (receipt === undefined || JSON.stringify(receipt) === JSON.stringify(value));
    const responseSchemas: Readonly<Record<string, z.ZodType>> = {
      "exec/input/open": execInputOpenResponseSchema,
      "exec/input/append": execInputAppendResponseSchema,
      "exec/run": execResultSchema,
      "exec/result/read": execResultReadResponseSchema,
      "exec/result/close": execResultCloseResponseSchema,
      "exec/status": execStatusResponseSchema,
      "exec/cancel": execCancelResponseSchema,
    };
    const originalResponse = (
      method: string,
      params: Record<string, unknown>,
      raw: unknown,
    ): unknown => {
      const result = responseSchemas[method]?.safeParse(raw);
      if (result?.success !== true) return undefined;
      if (method === "exec/input/open") {
        const value = execInputOpenResponseSchema.parse(result.data);
        if (value.offset !== 0) return undefined;
      } else if (method === "exec/input/append") {
        const value = execInputAppendResponseSchema.parse(result.data);
        if (
          typeof params.dataB64 !== "string" ||
          typeof params.offset !== "number" ||
          value.transferId !== params.transferId ||
          value.offset !== params.offset + Buffer.from(params.dataB64, "base64").length
        )
          return undefined;
      } else if (method === "exec/run") {
        const value = execResultSchema.parse(result.data);
        if (!matchingReceipt(value.receipt)) return undefined;
      } else if (method === "exec/result/read") {
        const value = execResultReadResponseSchema.parse(result.data),
          reference = originalResult?.reply;
        if (
          reference === undefined ||
          reference === null ||
          receipt === undefined ||
          value.token !== params.token ||
          value.token !== reference.token ||
          value.taskId !== receipt.taskId ||
          value.offset !== params.offset ||
          value.bytes !== reference.bytes ||
          value.sha256 !== reference.sha256 ||
          value.nextOffset !== value.offset + Buffer.from(value.dataB64, "base64").length ||
          Buffer.from(value.dataB64, "base64").toString("base64") !== value.dataB64 ||
          Buffer.from(value.dataB64, "base64").length > EXEC_CHUNK_BYTES ||
          (!value.done && Buffer.from(value.dataB64, "base64").length !== EXEC_CHUNK_BYTES) ||
          value.nextOffset > value.bytes ||
          value.done !== (value.nextOffset === value.bytes)
        )
          return undefined;
      } else if (method === "exec/status") {
        const value = execStatusResponseSchema.parse(result.data);
        if (
          value.submissionId !== submissionId ||
          (value.receipt !== undefined && !matchingReceipt(value.receipt))
        )
          return undefined;
      } else if (method === "exec/cancel") {
        const value = execCancelResponseSchema.parse(result.data);
        if (value.receipt !== undefined && !matchingReceipt(value.receipt)) return undefined;
      }
      return result.data;
    };
    const remember = (method: string, value: unknown): void => {
      lastAcquired = { method, value };
      if (method === "exec/run") {
        const result = execResultSchema.parse(value);
        originalResult = result;
        receipt = result.receipt;
        resolveAccepted?.(receipt);
      } else if (method === "exec/status") {
        const result = execStatusResponseSchema.parse(value);
        receipt ??= result.receipt;
      } else if (method === "exec/cancel") {
        const result = execCancelResponseSchema.parse(value);
        receipt ??= result.receipt;
      }
    };
    const call = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      phase = method;
      try {
        const raw = await owner.call(
          method,
          params,
          method === "exec/run" && "timeoutMs" in input ? input.timeoutMs : 30_000,
        );
        const value = originalResponse(method, params, raw);
        if (value === undefined) throw new Error("Original exec response identity changed");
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
        throw new OriginalExecCallFailure(
          method,
          error,
          error instanceof McpDaemonTransportError ? error.kind : "unknown",
          acquired,
          received,
        );
      }
    };
    const client = createExecClient(
      {
        call,
        protocolVersion: owner.negotiated.protocolVersion,
        get supportsPermissionCeiling() {
          return owner.supportsPermissionCeiling;
        },
        isCurrent: () => owner.isCurrent(),
        observe: (listener) => owner.observe(listener),
      },
      owner.negotiated.supportsExec,
    );
    let progress: Promise<void> = Promise.resolve();
    try {
      if (!context.isCurrent() || !owner.isCurrent() || !owner.negotiated.supportsExec)
        throw new Error("Original complete exec owner unavailable");
      if (input.action === "status")
        return mcpToolResult(await client.status(submissionId), identity());
      if (input.action === "cancel") {
        phase = "cancel-query";
        const status = await client.status(submissionId);
        if (status.status === "not_found" || status.receipt === undefined)
          return mcpToolResult({ cancelled: false, status }, identity(), true);
        if (!context.isCurrent()) throw new Error("Original MCP cancellation detached");
        return mcpToolResult(await client.cancel(submissionId, input.reason), identity());
      }
      assertMcpPermissionCeiling(owner);
      const mode = selectMcpHostMode(input.mode, context.hostMode);
      const fields = Object.fromEntries(
        Object.entries(input).filter(([key]) => !["action", "prompt", "timeoutMs"].includes(key)),
      );
      const request = execCeilingRequestSchema.parse({
        ...fields,
        submissionId,
        mode,
        permissionCeiling: mode,
        cwd: input.cwd ?? process.cwd(),
        text: "prompt" in input ? input.prompt : input.text,
      });
      if (
        (request.ephemeral && request.resumeLast) ||
        (request.text.trim().length === 0 && (request.images?.length ?? 0) === 0)
      )
        throw new Error("Original exec input cannot be dispatched");
      context.onCancel(async () => {
        const original = await accepted;
        if (original === undefined || completed) return;
        await client.cancel(submissionId, "Original MCP request explicitly cancelled");
      });
      await context.progress(JSON.stringify({ phase: "submission", submissionId }));
      if (!context.isCurrent())
        throw new Error("Original MCP observation cancelled before exec dispatch");
      acquired = await client.run(request, {
        onAccepted: (original) => {
          if (!matchingReceipt(original)) throw new Error("Original exec receipt changed");
          receipt = original;
          resolveAccepted?.(original);
          progress = context.progress(JSON.stringify({ phase: "accepted", ...original }));
          void progress.catch(() => {});
        },
      });
      completed = true;
      await progress;
      const result = acquired.result;
      return mcpToolResult(
        acquired,
        identity(),
        result.status !== "completed" ||
          !result.answerCompleted ||
          !result.physicalClosed ||
          result.taskValidation === "unverified",
      );
    } catch (error) {
      const modeRejection = phase === "admission" ? mcpHostModeRejection(error, "Exec") : undefined;
      let outcome = phase === "admission" ? "not_sent" : "unknown";
      let received: { kind: "result" } | { kind: "error"; code: number } | undefined;
      const queue: unknown[] = [error],
        seen = new Set<unknown>();
      for (let checked = 0; queue.length > 0 && checked < 16; checked++) {
        const current = queue.shift();
        if (seen.has(current)) continue;
        seen.add(current);
        if (current instanceof ExecClientError) {
          if (
            current.submissionId === submissionId &&
            current.receipt !== undefined &&
            matchingReceipt(current.receipt)
          )
            receipt = current.receipt;
          const result = execResultSchema.safeParse(current.acquired?.result);
          if (
            result.success &&
            matchingReceipt(result.data.receipt) &&
            (current.acquired?.reply === undefined || typeof current.acquired.reply === "string")
          )
            acquired ??= { result: result.data, reply: current.acquired?.reply };
        }
        if (current instanceof OriginalExecCallFailure) {
          outcome = current.outcome;
          received ??= current.received;
        }
        if (current instanceof AggregateError) queue.push(...current.errors.slice(0, 16));
        if (current instanceof Error && current.cause !== undefined) queue.push(current.cause);
      }
      if (acquired !== undefined) receipt ??= acquired.result.receipt;
      return mcpToolResult(
        {
          phase,
          outcome,
          ...identity(),
          ...(received === undefined ? {} : { received }),
          ...(acquired === undefined ? {} : { acquired }),
          ...(originalResult === undefined ? {} : { originalResult }),
          ...(lastAcquired === undefined ? {} : { lastAcquired }),
          reason:
            modeRejection ??
            "Original exec result failed or remains unconfirmed; retain its complete facts and query original UUID without replay",
        },
        identity(),
        true,
      );
    } finally {
      resolveAccepted?.(receipt);
      void progress.catch(() => {});
    }
  }
}
