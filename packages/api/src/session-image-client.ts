import { DailyToolsUnavailableError, hasDailySubmissionFields } from "./daily-protocol.js";
import {
  sessionSendV13ParamsSchema,
  sessionSendCeilingParamsSchema,
} from "./daily-input-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import type { SessionSendCeilingParams } from "./daily-input-protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  sessionSendV6ParamsSchema,
  sessionSendV6ResponseSchema,
  sessionTaskAcceptedNotificationSchema,
} from "./submission-protocol.js";
import type {
  SessionSendV6Response,
  SessionTaskAcceptedNotification,
} from "./submission-protocol.js";
import {
  SESSION_INPUT_BYTES,
  SESSION_INPUT_CHUNK_BYTES,
  SESSION_INPUT_CHUNKS,
  SESSION_INPUT_IO_TIMEOUT_MS,
  sessionInputOpenResponseSchema,
  sessionInputAppendResponseSchema,
  sessionInputCloseResponseSchema,
} from "./session-input-protocol.js";

export interface SessionImageConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  observeAccepted(listener: (value: unknown) => void): () => void;
  isCurrent(): boolean;
  readonly supported: boolean;
  readonly supportsImageInput: boolean;
  readonly supportsFileInput?: boolean;
  readonly supportsInit?: boolean;
  readonly supportsPermissionCeiling?: boolean;
  isNotSent?(error: unknown): boolean;
}
export interface SessionImageClient {
  send(
    input: SessionSendCeilingParams,
    onAccepted?: (receipt: SessionTaskAcceptedNotification) => void,
  ): Promise<SessionSendV6Response>;
}
export class SessionImageClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown",
    readonly sessionId: string,
    readonly submissionId: string,
    readonly receipt: SessionTaskAcceptedNotification | undefined,
    cause: unknown,
    readonly acquired?: SessionSendV6Response,
  ) {
    super(
      kind === "not_sent"
        ? cause instanceof DailyToolsUnavailableError
          ? cause.message
          : "原会话任务未发送；请保留原稿和附件并检查连接与daemon版本。"
        : "原会话提交结果未确认；请按原UUID查询，勿自动重复提交。",
      { cause },
    );
  }
}
function encode64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Browser-safe typed consumer; upload never creates a task or replays the final session/send. */
export function createSessionImageClient(connection: SessionImageConnection): SessionImageClient {
  let running = false;
  return {
    async send(input, onAccepted) {
      let request: SessionSendCeilingParams;
      let payload: Uint8Array<ArrayBuffer> | undefined;
      try {
        if (!connection.supported || !connection.isCurrent() || running)
          throw new Error("原会话提交连接不可用或同客户端已有提交。");
        const capped = hasPermissionCeiling(input);
        if (
          capped &&
          (!connection.supportsPermissionCeiling || input.permissionCeiling === undefined)
        )
          throw new Error("原连接未显式协商执行上限或上限值无效；尚未上传或提交。");
        const fileInput = hasDailySubmissionFields(input);
        if (Object.hasOwn(input, "files") && !connection.supportsFileInput)
          throw new DailyToolsUnavailableError();
        if (Object.hasOwn(input, "operation") && !connection.supportsInit)
          throw new DailyToolsUnavailableError();
        if (Object.hasOwn(input, "operation") && input.operation === undefined)
          throw new Error("初始化操作必须是显式有效对象，不能传undefined。");
        if (Object.hasOwn(input, "files") && input.files === undefined)
          throw new Error("文件引用必须是显式有序数组，不能传undefined。");
        if (input.text.length > SESSION_INPUT_BYTES) throw new Error("提交正文超过32MiB输入预算。");
        request = (
          capped
            ? sessionSendCeilingParamsSchema
            : fileInput
              ? sessionSendV13ParamsSchema
              : sessionSendV6ParamsSchema
        ).parse(input);
        if (request.operation !== undefined) Object.freeze(request.operation);
        for (const file of request.files ?? []) Object.freeze(file);
        if (request.files !== undefined) Object.freeze(request.files);
        for (const image of request.images ?? []) Object.freeze(image);
        if (request.images !== undefined) Object.freeze(request.images);
        Object.freeze(request);
        const body = JSON.stringify(request);
        if (body.length > SESSION_INPUT_BYTES) throw new Error("提交JSON超过32MiB输入预算。");
        const bytes = new TextEncoder().encode(body);
        if (bytes.byteLength > SESSION_INPUT_BYTES) throw new Error("提交UTF8超过32MiB输入预算。");
        // The largest allowed string ID has six encoded bytes per code unit.
        const wrapper =
          new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "\0".repeat(256),
              method: "session/send",
              params: {},
            }) + "\n",
          ).byteLength - 2;
        if ((request.images?.length ?? 0) > 0 || bytes.byteLength + wrapper > MAX_FRAME_BYTES) {
          if (!connection.supportsImageInput)
            throw new Error("图片或大文本需要原协议0.10分片输入，请升级daemon并重新连接。");
          payload = bytes;
        }
      } catch (error) {
        throw new SessionImageClientError(
          "not_sent",
          input.sessionId,
          input.submissionId,
          undefined,
          error,
        );
      }
      running = true;
      let transferId: string | undefined, receipt: SessionTaskAcceptedNotification | undefined;
      let acquired: SessionSendV6Response | undefined, failure: unknown, observerFailure: unknown;
      let finalStarted = false,
        finalNotSent = false;
      let unobserve: (() => void) | undefined;
      const assertCurrent = (): void => {
        if (!connection.isCurrent()) throw new Error("原会话提交连接已改变。");
      };
      const accept = (value: unknown): void => {
        try {
          const accepted = sessionTaskAcceptedNotificationSchema.parse(value);
          if (accepted.submissionId !== request.submissionId) return;
          if (
            accepted.sessionId !== request.sessionId ||
            accepted.rootTaskId !== accepted.taskId ||
            (receipt !== undefined && JSON.stringify(receipt) !== JSON.stringify(accepted))
          )
            throw new Error("原会话受理身份发生变化。");
          if (receipt !== undefined) return;
          receipt = accepted;
          onAccepted?.(accepted);
        } catch (error) {
          observerFailure ??= error;
        }
      };
      try {
        unobserve = connection.observeAccepted((value) => {
          if (connection.isCurrent()) accept(value);
        });
        let params: Record<string, unknown> = request;
        if (payload !== undefined) {
          const sha256 = await digest(payload);
          assertCurrent();
          const opened = sessionInputOpenResponseSchema.parse(
            await connection.call(
              "session/input/open",
              {
                sessionId: request.sessionId,
                submissionId: request.submissionId,
                bytes: payload.length,
                sha256,
              },
              SESSION_INPUT_IO_TIMEOUT_MS,
            ),
          );
          transferId = opened.transferId;
          if (opened.offset !== 0) throw new Error("图片上传起始偏移不符。");
          let offset = 0,
            chunks = 0;
          while (offset < payload.length) {
            if (++chunks > SESSION_INPUT_CHUNKS) throw new Error("图片上传分片数超过预算。");
            assertCurrent();
            const next = Math.min(offset + SESSION_INPUT_CHUNK_BYTES, payload.length);
            const confirmed = sessionInputAppendResponseSchema.parse(
              await connection.call(
                "session/input/append",
                { transferId, offset, dataB64: encode64(payload.subarray(offset, next)) },
                SESSION_INPUT_IO_TIMEOUT_MS,
              ),
            );
            if (confirmed.transferId !== transferId || confirmed.offset !== next)
              throw new Error("图片上传分片确认身份或偏移不符。");
            offset = next;
          }
          params = { sessionId: request.sessionId, submissionId: request.submissionId, transferId };
        }
        assertCurrent();
        finalStarted = true;
        let result: unknown;
        try {
          result = await connection.call("session/send", params, 600_000);
        } catch (error) {
          finalNotSent = receipt === undefined && connection.isNotSent?.(error) === true;
          throw error;
        }
        assertCurrent();
        const parsed = sessionSendV6ResponseSchema.parse(result);
        if (parsed.status === "pending") {
          if (
            parsed.sessionId !== request.sessionId ||
            parsed.submissionId !== request.submissionId
          )
            throw new Error("会话排队回执身份不符。");
        } else {
          if (
            parsed.receipt.sessionId !== request.sessionId ||
            parsed.receipt.submissionId !== request.submissionId ||
            parsed.receipt.rootTaskId !== parsed.receipt.taskId
          )
            throw new Error("会话最终回执身份不符。");
          if (receipt !== undefined && JSON.stringify(receipt) !== JSON.stringify(parsed.receipt))
            throw new Error("原会话最终回执与已受理身份不符。");
          accept(parsed.receipt);
        }
        acquired = parsed;
        if (observerFailure !== undefined) throw observerFailure;
      } catch (error) {
        failure = error;
      } finally {
        if (transferId !== undefined && (!finalStarted || finalNotSent) && connection.isCurrent()) {
          try {
            sessionInputCloseResponseSchema.parse(
              await connection.call(
                "session/input/close",
                { transferId },
                SESSION_INPUT_IO_TIMEOUT_MS,
              ),
            );
          } catch (error) {
            failure =
              failure === undefined
                ? error
                : new AggregateError([failure, error], "原上传失败与关闭未确认", {
                    cause: failure,
                  });
          }
        }
        try {
          unobserve?.();
        } catch (error) {
          failure =
            failure === undefined
              ? error
              : new AggregateError([failure, error], "原提交失败与观察关闭失败", {
                  cause: failure,
                });
        }
        running = false;
      }
      if (failure !== undefined)
        throw new SessionImageClientError(
          !finalStarted || finalNotSent ? "not_sent" : "unknown",
          request.sessionId,
          request.submissionId,
          receipt,
          failure,
          acquired,
        );
      if (acquired === undefined)
        throw new SessionImageClientError(
          "unknown",
          request.sessionId,
          request.submissionId,
          receipt,
          new Error("原提交缺少最终回执。"),
        );
      return acquired;
    },
  };
}
