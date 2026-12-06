import { createHash, randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";

import {
  DAILY_PROTOCOL_VERSION,
  DailyToolsUnavailableError,
  hasDailySubmissionFields,
} from "./daily-protocol.js";
import {
  sessionSendV13ParamsSchema,
  sessionSendCeilingParamsSchema,
} from "./daily-input-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import type { SessionSendCeilingParams } from "./daily-input-protocol.js";
import {
  IMAGE_PROTOCOL_VERSION,
  SESSION_INPUT_CHUNK_BYTES,
  SESSION_INPUT_CHUNKS,
  SESSION_INPUT_DRAFTS,
  SESSION_INPUT_POOL_BYTES,
  SESSION_INPUT_TIMEOUT_MS,
  sessionInputAppendParamsSchema,
  sessionInputCloseParamsSchema,
  sessionInputOpenParamsSchema,
  sessionSendTransferParamsSchema,
} from "./session-input-protocol.js";
import { sessionSendV6ParamsSchema } from "./submission-protocol.js";

export class SessionInputTransferError extends Error {
  constructor(
    readonly kind: "invalid" | "capacity" | "expired" | "closed",
    message: string,
  ) {
    super(message);
  }
}

interface SessionInputDraft {
  readonly id: string;
  readonly sessionId: string;
  readonly submissionId: string;
  readonly sha256: string;
  readonly protocolVersion: string;
  readonly permissionCeilingEnabled: boolean;
  readonly data: Buffer;
  readonly timer: NodeJS.Timeout;
  offset: number;
  chunks: number;
}

/** Daemon-wide bounded memory only; closing a draft never cancels accepted session work. */
export class SessionInputTransferPool {
  readonly #drafts = new Map<string, SessionInputDraft>();
  #bytes = 0;
  #closed = false;

  #assertOpen(): void {
    if (this.#closed) throw new SessionInputTransferError("closed", "图片上传池已关闭。");
  }

  #release(owner: string, expectedId?: string): void {
    const draft = this.#drafts.get(owner);
    if (draft === undefined || (expectedId !== undefined && draft.id !== expectedId)) return;
    clearTimeout(draft.timer);
    this.#drafts.delete(owner);
    this.#bytes -= draft.data.length;
  }

  open(
    owner: string,
    params: unknown,
    protocolVersion: string = IMAGE_PROTOCOL_VERSION,
    permissionCeilingEnabled = false,
  ): { transferId: string; offset: number } {
    this.#assertOpen();
    const input = sessionInputOpenParamsSchema.parse(params);
    if (owner.length === 0 || owner.length > 256)
      throw new SessionInputTransferError("invalid", "图片上传连接身份无效。");
    if (this.#drafts.has(owner))
      throw new SessionInputTransferError("capacity", "请完成或关闭此连接的原图片上传。");
    if (
      this.#drafts.size >= SESSION_INPUT_DRAFTS ||
      this.#bytes + input.bytes > SESSION_INPUT_POOL_BYTES
    )
      throw new SessionInputTransferError("capacity", "图片上传容量已满；尚未提交会话任务。");
    const data = Buffer.alloc(input.bytes);
    const id = randomUUID();
    const timer = setTimeout(() => this.#release(owner, id), SESSION_INPUT_TIMEOUT_MS);
    timer.unref();
    this.#drafts.set(owner, {
      id,
      sessionId: input.sessionId,
      submissionId: input.submissionId,
      sha256: input.sha256,
      protocolVersion,
      permissionCeilingEnabled:
        protocolVersion === DAILY_PROTOCOL_VERSION && permissionCeilingEnabled,
      data,
      timer,
      offset: 0,
      chunks: 0,
    });
    this.#bytes += input.bytes;
    return { transferId: id, offset: 0 };
  }

  append(owner: string, params: unknown): { transferId: string; offset: number } {
    this.#assertOpen();
    let ownedDraftId: string | undefined;
    try {
      const input = sessionInputAppendParamsSchema.parse(params);
      const draft = this.#drafts.get(owner);
      if (draft === undefined || draft.id !== input.transferId)
        throw new SessionInputTransferError("expired", "原图片上传已失效或不属于此连接。");
      ownedDraftId = draft.id;
      const chunk = Buffer.from(input.dataB64, "base64");
      if (
        chunk.length === 0 ||
        chunk.length > SESSION_INPUT_CHUNK_BYTES ||
        chunk.toString("base64") !== input.dataB64
      )
        throw new SessionInputTransferError("invalid", "图片上传分片必须为有界规范Base64。");
      if (
        input.offset !== draft.offset ||
        draft.offset + chunk.length > draft.data.length ||
        draft.chunks >= SESSION_INPUT_CHUNKS
      )
        throw new SessionInputTransferError("invalid", "图片上传偏移、总长度或分片数不匹配。");
      chunk.copy(draft.data, draft.offset);
      draft.offset += chunk.length;
      draft.chunks++;
      return { transferId: draft.id, offset: draft.offset };
    } catch (error) {
      if (ownedDraftId !== undefined) this.#release(owner, ownedDraftId);
      throw error;
    }
  }

  take(
    owner: string,
    params: unknown,
    protocolVersion: string = IMAGE_PROTOCOL_VERSION,
    fileInputSupported = false,
    initSupported = false,
    permissionCeilingEnabled = false,
  ): SessionSendCeilingParams {
    this.#assertOpen();
    let ownedDraftId: string | undefined;
    try {
      const input = sessionSendTransferParamsSchema.parse(params);
      const draft = this.#drafts.get(owner);
      if (draft === undefined || draft.id !== input.transferId)
        throw new SessionInputTransferError("expired", "原图片上传已失效；尚未提交会话任务。");
      ownedDraftId = draft.id;
      if (
        draft.sessionId !== input.sessionId ||
        draft.submissionId !== input.submissionId ||
        draft.protocolVersion !== protocolVersion
      )
        throw new SessionInputTransferError("invalid", "图片上传会话或提交身份不匹配。");
      if (
        draft.offset !== draft.data.length ||
        createHash("sha256").update(draft.data).digest("hex") !== draft.sha256
      )
        throw new SessionInputTransferError("invalid", "图片上传长度或SHA256不匹配；尚未提交。");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(draft.data);
      const body: unknown = JSON.parse(text);
      const capped = hasPermissionCeiling(body);
      if (
        capped &&
        (protocolVersion !== DAILY_PROTOCOL_VERSION ||
          !permissionCeilingEnabled ||
          !draft.permissionCeilingEnabled ||
          (body as { readonly permissionCeiling?: unknown }).permissionCeiling === undefined)
      )
        throw new SessionInputTransferError(
          "invalid",
          "原上传没有同一已协商执行上限身份；尚未提交。",
        );
      const fileInput = hasDailySubmissionFields(body);
      if (fileInput) {
        const hasFiles = Object.hasOwn(body as object, "files");
        const hasOperation = Object.hasOwn(body as object, "operation");
        if (
          protocolVersion !== DAILY_PROTOCOL_VERSION ||
          (hasFiles && !fileInputSupported) ||
          (hasOperation && !initSupported)
        )
          throw new SessionInputTransferError(
            "invalid",
            new DailyToolsUnavailableError(protocolVersion).message,
          );
        if (
          (hasFiles && (body as { readonly files?: unknown }).files === undefined) ||
          (hasOperation && (body as { readonly operation?: unknown }).operation === undefined)
        )
          throw new SessionInputTransferError("invalid", "文件引用与初始化操作必须是显式有效值。");
      }
      const request = (
        capped
          ? sessionSendCeilingParamsSchema
          : fileInput
            ? sessionSendV13ParamsSchema
            : sessionSendV6ParamsSchema
      ).parse(body);
      if (request.sessionId !== draft.sessionId || request.submissionId !== draft.submissionId)
        throw new SessionInputTransferError("invalid", "原图片上传正文身份不匹配。");
      return request;
    } finally {
      if (ownedDraftId !== undefined) this.#release(owner, ownedDraftId);
    }
  }

  closeInput(owner: string, params: unknown): { ok: true } {
    const input = sessionInputCloseParamsSchema.parse(params);
    const draft = this.#drafts.get(owner);
    if (draft === undefined || draft.id !== input.transferId)
      throw new SessionInputTransferError("expired", "原图片上传已失效或不属于此连接。");
    this.#release(owner, input.transferId);
    return { ok: true };
  }

  disconnect(owner: string): void {
    this.#release(owner);
  }

  close(): void {
    this.#closed = true;
    for (const owner of this.#drafts.keys()) this.#release(owner);
  }

  get retainedBytes(): number {
    return this.#bytes;
  }
}
