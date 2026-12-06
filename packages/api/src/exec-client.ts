import {
  EXEC_CHUNK_BYTES,
  EXEC_CHECK_CAPABILITY,
  EXEC_MODEL_SELECTION_REJECTION,
  EXEC_REPLY_BYTES,
  EXEC_INPUT_BYTES,
  execRequestSchema,
  execCheckCapabilityResponseSchema,
  execCheckRejectionDataSchema,
  execModelRejectionDataSchema,
  execCeilingRequestSchema,
  execInputOpenResponseSchema,
  execInputAppendResponseSchema,
  execResultSchema,
  execResultReadResponseSchema,
  execResultCloseResponseSchema,
  execStatusResponseSchema,
  execCancelResponseSchema,
  execEventNotificationSchema,
  execEventV13NotificationSchema,
  type ExecCeilingRequestInput,
  type ExecResult,
  type ExecEvent,
} from "./exec-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";
import type { SessionTaskAcceptedNotification } from "./submission-protocol.js";

export interface ExecTransport {
  /** Exact version from this transport's original successful initialization receipt. */
  readonly protocolVersion?: string;
  readonly supportsPermissionCeiling?: boolean;
  readonly supportsSearchStatusEvents?: boolean;
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  observe(listener: (method: string, params: unknown) => void): () => void;
  isCurrent(): boolean;
}
export interface ExecClient {
  readonly supportsSearchStatusEvents?: boolean;
  run(
    input: ExecCeilingRequestInput,
    options?: {
      onAccepted?: (receipt: SessionTaskAcceptedNotification) => void;
      onEvent?: (event: ExecEvent) => void;
    },
  ): Promise<{ result: ExecResult; reply: string | undefined }>;
  status(submissionId: string): Promise<ReturnType<typeof execStatusResponseSchema.parse>>;
  cancel(
    submissionId: string,
    reason: string,
  ): Promise<ReturnType<typeof execCancelResponseSchema.parse>>;
}

/** The original admission path explicitly rejected the submission. */
export class ExecNotSubmittedError extends Error {}

/** The capability probe or the original check selection proved no task was accepted. */
export class ExecCheckNotSubmittedError extends ExecNotSubmittedError {}

export class ExecClientError extends Error {
  constructor(
    readonly submissionId: string,
    readonly receipt: SessionTaskAcceptedNotification | undefined,
    cause: unknown,
    readonly acquired?: { result: ExecResult; reply: string | undefined },
  ) {
    super(
      `exec结果未确认，提交ID ${submissionId}${receipt === undefined ? "" : `，任务ID ${receipt.taskId}`}；请查询原任务，勿自动重复提交。`,
      { cause },
    );
  }
}

function encode64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function decode64(text: string): Uint8Array<ArrayBuffer> {
  if (text.length > 4 * Math.ceil(EXEC_CHUNK_BYTES / 3))
    throw new Error("reply chunk exceeds budget");
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.length > EXEC_CHUNK_BYTES || encode64(bytes) !== text)
    throw new Error("reply chunk is not canonical bounded base64");
  return bytes;
}
async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Shared strict wire consumer for native, browser and SDK transports; never retries business. */
export function createExecClient(transport: ExecTransport, supported: boolean): ExecClient {
  const assertCurrent = (): void => {
    if (!supported || !transport.isCurrent())
      throw new Error("完整exec需要协议0.9与原会话运行时，请升级daemon/client后重试。");
  };
  let running = false;
  return {
    supportsSearchStatusEvents: transport.supportsSearchStatusEvents === true,
    async run(input, options = {}) {
      assertCurrent();
      if (running) throw new Error("this exec client already owns a run");
      const capped = hasPermissionCeiling(input);
      if (
        capped &&
        (transport.protocolVersion !== DAILY_PROTOCOL_VERSION ||
          transport.supportsPermissionCeiling !== true ||
          input.permissionCeiling === undefined)
      )
        throw new Error("原连接未协商显式执行上限，exec正文未散列、上传或执行。");
      const request = (capped ? execCeilingRequestSchema : execRequestSchema).parse(input);
      if (request.cwd.length > 32768) throw new Error("exec工作目录超过路径预算，任务未发送。");
      running = true;
      if (request.checkIds !== undefined) {
        try {
          execCheckCapabilityResponseSchema.parse(await transport.call(EXEC_CHECK_CAPABILITY, {}));
          assertCurrent();
        } catch (error) {
          running = false;
          throw new ExecCheckNotSubmittedError(
            "未确认 daemon 支持 exec 文件成果检查，请检查连接与版本。任务未上传。",
            { cause: error },
          );
        }
      }
      let receipt: SessionTaskAcceptedNotification | undefined;
      let result: ExecResult | undefined;
      let reply: string | undefined;
      let token: string | undefined;
      let observerFailure: unknown;
      let unobserve: (() => void) | undefined;
      let rejection: ExecNotSubmittedError | undefined;
      let primary: unknown;
      try {
        const eventSchema =
          transport.protocolVersion === DAILY_PROTOCOL_VERSION
            ? execEventV13NotificationSchema
            : execEventNotificationSchema;
        unobserve = transport.observe((method, params) => {
          try {
            if (method === "exec/taskAccepted") {
              const accepted = sessionTaskAcceptedNotificationSchema.parse(params);
              if (accepted.submissionId !== request.submissionId)
                throw new Error("exec acceptance identity mismatch");
              if (receipt !== undefined && JSON.stringify(receipt) !== JSON.stringify(accepted))
                throw new Error("exec acceptance changed");
              receipt = accepted;
              options.onAccepted?.(accepted);
            } else if (method === "exec/event") {
              const event = eventSchema.parse(params);
              if (
                event.submissionId !== request.submissionId ||
                (receipt !== undefined && event.event.sessionId !== receipt.sessionId)
              )
                throw new Error("exec event identity mismatch");
              options.onEvent?.(event);
            }
          } catch (error) {
            // Display errors never cancel or replay the original accepted operation.
            observerFailure ??= error;
          }
        });
        const body = JSON.stringify(request);
        if (body.length > EXEC_INPUT_BYTES) throw new Error("exec input exceeds transfer budget");
        const payload = new TextEncoder().encode(body);
        if (payload.length > EXEC_INPUT_BYTES)
          throw new Error("exec input exceeds UTF8 transfer budget");
        const opened = execInputOpenResponseSchema.parse(
          await transport.call("exec/input/open", {
            submissionId: request.submissionId,
            bytes: payload.length,
            sha256: await sha256(payload),
          }),
        );
        if (opened.offset !== 0) throw new Error("exec input did not start at zero");
        let offset = 0;
        while (offset < payload.length) {
          assertCurrent();
          const next = Math.min(offset + EXEC_CHUNK_BYTES, payload.length);
          const appended = execInputAppendResponseSchema.parse(
            await transport.call("exec/input/append", {
              transferId: opened.transferId,
              offset,
              dataB64: encode64(payload.subarray(offset, next)),
            }),
          );
          if (appended.transferId !== opened.transferId || appended.offset !== next)
            throw new Error("exec input confirmation does not match");
          offset = next;
        }
        assertCurrent();
        let rawResult: unknown;
        try {
          rawResult = await transport.call("exec/run", { transferId: opened.transferId });
        } catch (error) {
          if (
            receipt === undefined &&
            error instanceof Error &&
            "code" in error &&
            error.code === -32022 &&
            "data" in error
          ) {
            const model = execModelRejectionDataSchema.safeParse(error.data);
            if (
              model.success &&
              model.data.submissionId === request.submissionId &&
              observerFailure === undefined &&
              transport.isCurrent()
            ) {
              rejection = new ExecNotSubmittedError(EXEC_MODEL_SELECTION_REJECTION, {
                cause: error,
              });
              throw rejection;
            }
            if (request.checkIds !== undefined) {
              const rejected = execCheckRejectionDataSchema.safeParse(error.data);
              if (rejected.success && rejected.data.submissionId === request.submissionId) {
                rejection = new ExecCheckNotSubmittedError(error.message.slice(0, 512), {
                  cause: error,
                });
                throw rejection;
              }
            }
          }
          throw error;
        }
        const parsedResult = execResultSchema.parse(rawResult);
        if (
          parsedResult.receipt.submissionId !== request.submissionId ||
          (receipt !== undefined &&
            JSON.stringify(receipt) !== JSON.stringify(parsedResult.receipt))
        )
          throw new Error("exec final receipt identity mismatch");
        result = parsedResult;
        receipt = result.receipt;
        token = result.reply?.token;
        if (result.reply !== null) {
          const reference = result.reply;
          if (reference.bytes > EXEC_REPLY_BYTES) throw new Error("exec reply exceeds budget");
          const bytes = new Uint8Array(reference.bytes);
          let readOffset = 0;
          for (let part = 0; ; part++) {
            if (part >= Math.max(1, Math.ceil(EXEC_REPLY_BYTES / EXEC_CHUNK_BYTES)))
              throw new Error("exec reply chunk count exceeds budget");
            assertCurrent();
            const chunk = execResultReadResponseSchema.parse(
              await transport.call("exec/result/read", {
                token: reference.token,
                offset: readOffset,
              }),
            );
            const decoded = decode64(chunk.dataB64);
            if (
              chunk.token !== reference.token ||
              chunk.taskId !== receipt.taskId ||
              chunk.offset !== readOffset ||
              chunk.nextOffset !== readOffset + decoded.length ||
              chunk.bytes !== reference.bytes ||
              chunk.sha256 !== reference.sha256 ||
              chunk.nextOffset > bytes.length ||
              chunk.done !== (chunk.nextOffset === bytes.length)
            )
              throw new Error("exec reply chunk identity, order or length does not match");
            if (!chunk.done && decoded.length !== EXEC_CHUNK_BYTES)
              throw new Error("exec nonfinal reply chunk is incomplete");
            bytes.set(decoded, readOffset);
            readOffset = chunk.nextOffset;
            if (chunk.done) break;
          }
          if ((await sha256(bytes)) !== reference.sha256)
            throw new Error("exec reply SHA256 does not match");
          reply = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        if (observerFailure !== undefined) throw observerFailure;
        return { result, reply };
      } catch (error) {
        primary = error;
        if (rejection !== undefined && error === rejection) throw rejection;
        throw new ExecClientError(
          request.submissionId,
          receipt,
          error,
          result === undefined ? undefined : { result, reply },
        );
      } finally {
        const failures: unknown[] = [];
        try {
          unobserve?.();
        } catch (error) {
          failures.push(error);
        }
        if (token !== undefined && transport.isCurrent()) {
          try {
            execResultCloseResponseSchema.parse(
              await transport.call("exec/result/close", { token }),
            );
          } catch (error) {
            failures.push(error);
          }
        }
        running = false;
        if (failures.length > 0)
          throw new ExecClientError(
            request.submissionId,
            receipt,
            new AggregateError(
              primary === undefined ? failures : [primary, ...failures],
              "exec reply release unconfirmed",
              { cause: primary },
            ),
            result === undefined ? undefined : { result, reply },
          );
      }
    },
    async status(submissionId) {
      assertCurrent();
      const result = execStatusResponseSchema.parse(
        await transport.call("exec/status", { submissionId }),
      );
      if (result.submissionId !== submissionId) throw new Error("exec status identity mismatch");
      return result;
    },
    async cancel(submissionId, reason) {
      assertCurrent();
      const result = execCancelResponseSchema.parse(
        await transport.call("exec/cancel", { submissionId, reason }),
      );
      if (result.receipt !== undefined && result.receipt.submissionId !== submissionId)
        throw new Error("exec cancellation identity mismatch");
      return result;
    },
  };
}
