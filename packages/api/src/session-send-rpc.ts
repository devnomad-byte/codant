import type { SessionTaskReceipt } from "@codant/core/ant";
import type { DesktopTurnFactory } from "@codant/core/desktop/turn";
import {
  sessionSendV13ParamsSchema,
  sessionSendCeilingParamsSchema,
} from "./daily-input-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import type { SessionSendCeilingParams } from "./daily-input-protocol.js";

import {
  DAILY_PROTOCOL_VERSION,
  DailyToolsUnavailableError,
  hasDailySubmissionFields,
} from "./daily-protocol.js";
import type { ScoutRuntimeLike } from "./connection-types.js";
import {
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
  sessionSendParamsSchema,
} from "./protocol.js";
import { sessionSendV6ParamsSchema } from "./submission-protocol.js";
import {
  SESSION_OUTPUT_NOTICE,
  SESSION_OUTPUT_UNAVAILABLE_CODE,
  type SessionOutputFallback,
} from "./session-output-protocol.js";

interface SessionSendDependencies {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly protocolVersion: string;
  readonly permissionCeilingEnabled?: boolean;
  readonly desktop?: (sessionId: string, submissionId: string) => DesktopTurnFactory | undefined;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  sendSessionOutput(
    value: unknown,
    fallback: SessionOutputFallback,
    current: () => boolean,
  ): boolean;
  captureOutputOwner(sessionId: string): () => boolean;
  fail(id: string, code: number, message: string): void;
  failOperation(id: string, error: unknown, data?: unknown): void;
}

/** Both protocol forms enter the original Session owner; disconnect owns no cancellation. */
export class SessionSendRequests {
  constructor(private readonly deps: SessionSendDependencies) {}

  #sendReply(
    id: string,
    result: unknown,
    current: () => boolean,
    receipt?: SessionTaskReceipt,
  ): void {
    this.deps.sendSessionOutput(
      { jsonrpc: "2.0", id, result },
      {
        jsonrpc: "2.0",
        id,
        error: {
          code: SESSION_OUTPUT_UNAVAILABLE_CODE,
          message: SESSION_OUTPUT_NOTICE,
          ...(receipt === undefined ? {} : { data: { receipt } }),
        },
      },
      current,
    );
  }

  /** Advertise only this actual .13 consumer paired with its original capable Session owner. */
  get fileInputSupported(): boolean {
    const runtime = this.deps.runtime;
    return (
      this.deps.protocolVersion === DAILY_PROTOCOL_VERSION &&
      runtime?.sessions.supportsFileInput === true &&
      runtime.sessions.sendSubmission !== undefined
    );
  }

  /** Paired only with the original create-only producer and its accepted submission owner. */
  get initSupported(): boolean {
    const runtime = this.deps.runtime;
    return (
      this.deps.protocolVersion === DAILY_PROTOCOL_VERSION &&
      runtime !== undefined &&
      "supportsInit" in runtime.sessions &&
      runtime.sessions.supportsInit === true &&
      runtime.sessions.sendSubmission !== undefined
    );
  }

  /** Availability reflects this exact original capped submission producer; opt-in remains per connection. */
  get permissionCeilingSupported(): boolean {
    const runtime = this.deps.runtime;
    return (
      this.deps.protocolVersion === DAILY_PROTOCOL_VERSION &&
      runtime?.sessions.supportsPermissionCeiling === true &&
      runtime.sessions.sendSubmission !== undefined
    );
  }

  /** Both daily send capabilities are owned by this exact original submission consumer. */
  get availableCapabilities(): { fileInput: boolean; init: boolean } {
    return { fileInput: this.fileInputSupported, init: this.initSupported };
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "session/send") return false;
    const capped = hasPermissionCeiling(params);
    if (capped && (!this.deps.permissionCeilingEnabled || !this.permissionCeilingSupported)) {
      this.deps.fail(id, -32602, "执行上限需要原连接显式协商及完整原任务创建路径；尚未提交。");
      return true;
    }
    if (
      capped &&
      (params as { readonly permissionCeiling?: unknown }).permissionCeiling === undefined
    ) {
      this.deps.fail(id, -32602, "执行上限必须是显式有效四档值；尚未提交。");
      return true;
    }
    const fileInput = hasDailySubmissionFields(params);
    if (fileInput) {
      const hasFiles = Object.hasOwn(params as object, "files");
      const hasOperation = Object.hasOwn(params as object, "operation");
      if (
        this.deps.protocolVersion !== DAILY_PROTOCOL_VERSION ||
        (hasFiles && !this.fileInputSupported) ||
        (hasOperation && !this.initSupported)
      ) {
        this.deps.fail(
          id,
          -32601,
          new DailyToolsUnavailableError(this.deps.protocolVersion).message,
        );
        return true;
      }
      if (hasOperation && (params as { readonly operation?: unknown }).operation === undefined) {
        this.deps.fail(id, -32602, "初始化操作必须是显式有效对象，不能传undefined。");
        return true;
      }
      if (hasFiles && (params as { readonly files?: unknown }).files === undefined) {
        this.deps.fail(id, -32602, "文件引用必须是显式有序数组，不能省略或传undefined。");
        return true;
      }
    }
    const correlated =
      params !== null &&
      typeof params === "object" &&
      (capped ||
        fileInput ||
        Object.hasOwn(params, "submissionId") ||
        Object.hasOwn(params, "intent"));
    if (correlated) {
      if (
        ![
          SCHEDULER_PROTOCOL_VERSION,
          SKILLS_PROTOCOL_VERSION,
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
        ].includes(this.deps.protocolVersion)
      ) {
        this.deps.fail(id, -32602, "提交关联与并行意图需要协议0.6，请升级客户端并重新连接。");
        return true;
      }
      const parsed = (
        capped
          ? sessionSendCeilingParamsSchema
          : fileInput
            ? sessionSendV13ParamsSchema
            : sessionSendV6ParamsSchema
      ).safeParse(params);
      if (!parsed.success || id.length > 256) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      const runtime = this.deps.runtime,
        submit = runtime?.sessions.sendSubmission;
      if (
        runtime === undefined ||
        submit === undefined ||
        (fileInput && Object.hasOwn(params as object, "files") && !this.fileInputSupported) ||
        (fileInput && Object.hasOwn(params as object, "operation") && !this.initSupported)
      ) {
        this.deps.fail(id, -32601, "原会话提交关联不可用，请升级 daemon。");
        return true;
      }
      const input: SessionSendCeilingParams = parsed.data;
      const outputOwner = this.deps.captureOutputOwner(input.sessionId);
      let receipt: SessionTaskReceipt | undefined;
      this.deps.run(
        async () => {
          const desktop = this.deps.desktop?.(input.sessionId, input.submissionId);
          const result = await submit.call(runtime.sessions, input.sessionId, input.text, {
            ...(desktop === undefined ? {} : { desktop }),
            submissionId: input.submissionId,
            ...(input.intent === undefined ? {} : { intent: input.intent }),
            ...(input.permissionCeiling === undefined
              ? {}
              : { permissionCeiling: input.permissionCeiling }),
            ...(input.files === undefined ? {} : { files: input.files }),
            ...(input.operation === undefined ? {} : { operation: input.operation }),
            ...(input.images === undefined
              ? {}
              : {
                  images: input.images.map((image) => ({
                    mime: image.mime,
                    dataB64: image.dataB64,
                    ...(image.detail === undefined ? {} : { detail: image.detail }),
                  })),
                }),
            onTaskAccepted: (accepted) => {
              if (
                accepted.sessionId !== input.sessionId ||
                accepted.submissionId !== input.submissionId
              )
                throw new Error("Original submission receipt identity mismatch");
              receipt = accepted;
              this.deps.send({ jsonrpc: "2.0", method: "session/taskAccepted", params: accepted });
            },
          });
          const computed =
            result.status === "completed"
              ? runtime.sessions.contextBreakdown?.(input.sessionId)
              : undefined;
          if (result.status === "completed") {
            this.#sendReply(
              id,
              {
                ...result,
                ...(computed === undefined
                  ? {}
                  : { pressure: { ratio: computed.ratio, source: computed.source } }),
              },
              outputOwner,
              result.receipt,
            );
          } else this.deps.send({ jsonrpc: "2.0", id, result });
        },
        (error) =>
          this.deps.failOperation(id, error, receipt === undefined ? undefined : { receipt }),
      );
      return true;
    }
    // No new fields preserves the exact 0.1–0.5 request and final-reply behavior.
    this.deps.run(
      async () => {
        const parsed = sessionSendParamsSchema.safeParse(params);
        if (!parsed.success) {
          this.deps.fail(id, -32602, "Invalid params");
          return;
        }
        const runtime = this.deps.runtime;
        if (runtime === undefined) {
          this.deps.fail(id, -32601, "Scout runtime not available");
          return;
        }
        const outputOwner = this.deps.captureOutputOwner(parsed.data.sessionId);
        const reply = await runtime.sessions.send(
          parsed.data.sessionId,
          parsed.data.text,
          ...(parsed.data.images === undefined ? [] : [{ images: parsed.data.images }]),
        );
        const computed = runtime.sessions.contextBreakdown?.(parsed.data.sessionId);
        this.#sendReply(
          id,
          {
            reply,
            ...(computed === undefined
              ? {}
              : { pressure: { ratio: computed.ratio, source: computed.source } }),
          },
          outputOwner,
        );
      },
      (error) => this.deps.failOperation(id, error),
    );
    return true;
  }
}
