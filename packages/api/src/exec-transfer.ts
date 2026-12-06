import { createHash, randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";

import {
  EXEC_CHUNK_BYTES,
  EXEC_DRAFT_TIMEOUT_MS,
  EXEC_IO_TIMEOUT_MS,
  EXEC_POOL_BYTES,
  EXEC_REPLY_BYTES,
  EXEC_TEXT_BYTES,
  execInputAppendParamsSchema,
  execInputOpenParamsSchema,
  execRequestSchema,
  execCeilingRequestSchema,
  type ExecCeilingRequest,
} from "./exec-protocol.js";

import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";

export class ExecTransferError extends Error {
  constructor(
    readonly kind: "invalid" | "capacity" | "expired" | "closed",
    message: string,
  ) {
    super(message);
  }
}

interface Draft {
  readonly owner: string;
  readonly permissionCeilingEnabled: boolean;
  readonly id: string;
  readonly submissionId: string;
  readonly sha256: string;
  readonly data: Buffer;
  readonly timer: NodeJS.Timeout;
  offset: number;
}
interface Reply {
  readonly owner: string;
  readonly token: string;
  charged: number;
  data?: Buffer;
  taskId?: string;
  sha256?: string;
  offset: number;
  timer?: NodeJS.Timeout;
}

/** One daemon pool; transport disposal releases memory without cancelling accepted work. */
export class ExecTransferPool {
  readonly #drafts = new Map<string, Draft>();
  readonly #replies = new Map<string, Reply>();
  #bytes = 0;
  #closed = false;

  #assertOpen(): void {
    if (this.#closed) throw new ExecTransferError("closed", "exec transfer pool is closed");
  }
  #reserve(bytes: number): void {
    this.#assertOpen();
    if (this.#bytes + bytes > EXEC_POOL_BYTES)
      throw new ExecTransferError(
        "capacity",
        "exec transfer capacity is full; no task was submitted",
      );
    this.#bytes += bytes;
  }
  #clearDraft(owner: string): void {
    const draft = this.#drafts.get(owner);
    if (draft === undefined) return;
    clearTimeout(draft.timer);
    this.#drafts.delete(owner);
    this.#bytes -= draft.data.length;
  }
  #clearReply(token: string): void {
    const reply = this.#replies.get(token);
    if (reply === undefined) return;
    if (reply.timer !== undefined) clearTimeout(reply.timer);
    this.#replies.delete(token);
    this.#bytes -= reply.charged;
  }
  #hasReply(owner: string): boolean {
    for (const reply of this.#replies.values()) if (reply.owner === owner) return true;
    return false;
  }

  open(
    owner: string,
    params: unknown,
    permissionCeilingEnabled = false,
  ): { transferId: string; offset: number } {
    this.#assertOpen();
    const input = execInputOpenParamsSchema.parse(params);
    if (this.#drafts.has(owner) || this.#hasReply(owner))
      throw new ExecTransferError(
        "capacity",
        "finish or close this connection's existing exec transfer first",
      );
    // Bound metadata as well as bytes, including retained empty replies.
    if (this.#drafts.size + this.#replies.size >= 64)
      throw new ExecTransferError("capacity", "exec transfer owner capacity is full");
    this.#reserve(input.bytes);
    let data: Buffer;
    try {
      data = Buffer.alloc(input.bytes);
    } catch (error) {
      this.#bytes -= input.bytes;
      throw error;
    }
    const id = randomUUID();
    const timer = setTimeout(() => this.#clearDraft(owner), EXEC_DRAFT_TIMEOUT_MS);
    timer.unref();
    this.#drafts.set(owner, {
      owner,
      permissionCeilingEnabled,
      id,
      submissionId: input.submissionId,
      sha256: input.sha256,
      data,
      timer,
      offset: 0,
    });
    return { transferId: id, offset: 0 };
  }

  append(owner: string, params: unknown): { transferId: string; offset: number } {
    this.#assertOpen();
    try {
      const input = execInputAppendParamsSchema.parse(params);
      const draft = this.#drafts.get(owner);
      if (draft === undefined || draft.id !== input.transferId)
        throw new ExecTransferError(
          "expired",
          "exec input transfer is missing, expired or belongs to another connection",
        );
      const chunk = Buffer.from(input.dataB64, "base64");
      if (
        chunk.length === 0 ||
        chunk.length > EXEC_CHUNK_BYTES ||
        chunk.toString("base64") !== input.dataB64
      )
        throw new ExecTransferError("invalid", "exec input chunk is not canonical bounded base64");
      if (input.offset !== draft.offset || draft.offset + chunk.length > draft.data.length)
        throw new ExecTransferError(
          "invalid",
          "exec input offset or declared length does not match",
        );
      chunk.copy(draft.data, draft.offset);
      draft.offset += chunk.length;
      return { transferId: draft.id, offset: draft.offset };
    } catch (error) {
      this.#clearDraft(owner);
      throw error;
    }
  }

  take(
    owner: string,
    transferId: string,
    permissionCeilingEnabled = false,
  ): { request: ExecCeilingRequest; replyToken: string } {
    this.#assertOpen();
    const draft = this.#drafts.get(owner);
    let token: string | undefined;
    try {
      if (draft === undefined || draft.id !== transferId)
        throw new ExecTransferError(
          "expired",
          "exec input transfer is missing or expired; no task was submitted",
        );
      if (
        draft.offset !== draft.data.length ||
        createHash("sha256").update(draft.data).digest("hex") !== draft.sha256
      )
        throw new ExecTransferError(
          "invalid",
          "exec input length or SHA256 does not match; no task was submitted",
        );
      const text = new TextDecoder("utf-8", { fatal: true }).decode(draft.data);
      const raw: unknown = JSON.parse(text);
      const capped = hasPermissionCeiling(raw);
      if (
        capped &&
        (!draft.permissionCeilingEnabled ||
          !permissionCeilingEnabled ||
          (raw as { readonly permissionCeiling?: unknown }).permissionCeiling === undefined)
      )
        throw new ExecTransferError(
          "invalid",
          "Original connection has not negotiated an explicit execution ceiling; no task was submitted",
        );
      const request = (capped ? execCeilingRequestSchema : execRequestSchema).parse(raw);
      if (
        request.submissionId !== draft.submissionId ||
        Buffer.byteLength(request.text) > EXEC_TEXT_BYTES
      )
        throw new ExecTransferError(
          "invalid",
          "exec input identity or text byte budget does not match",
        );
      if (request.text.trim().length === 0 && (request.images?.length ?? 0) === 0)
        throw new ExecTransferError("invalid", "exec requires a prompt, stdin content or an image");
      if (request.ephemeral && request.resumeLast)
        throw new ExecTransferError("invalid", "ephemeral exec cannot resume a saved conversation");
      this.#reserve(EXEC_REPLY_BYTES);
      token = randomUUID();
      this.#replies.set(token, { owner, token, charged: EXEC_REPLY_BYTES, offset: 0 });
      return { request, replyToken: token };
    } catch (error) {
      if (token !== undefined) this.#clearReply(token);
      throw error;
    } finally {
      this.#clearDraft(owner);
    }
  }

  retain(
    owner: string,
    token: string,
    taskId: string,
    text: string,
  ): { token: string; bytes: number; sha256: string } {
    this.#assertOpen();
    const reply = this.#replies.get(token);
    if (reply === undefined || reply.owner !== owner || reply.data !== undefined)
      throw new ExecTransferError(
        "closed",
        "exec reply reservation is no longer owned by this connection",
      );
    const bytes = Buffer.byteLength(text);
    if (bytes > EXEC_REPLY_BYTES) {
      this.#clearReply(token);
      throw new ExecTransferError(
        "capacity",
        "complete reply exceeds the delivery budget; original audit history is retained",
      );
    }
    let data: Buffer;
    try {
      data = Buffer.from(text, "utf8");
    } catch (error) {
      this.#clearReply(token);
      throw error;
    }
    this.#bytes -= reply.charged - bytes;
    reply.charged = bytes;
    reply.data = data;
    reply.taskId = taskId;
    reply.sha256 = createHash("sha256").update(data).digest("hex");
    this.#armReply(reply);
    return { token, bytes, sha256: reply.sha256 };
  }

  #armReply(reply: Reply): void {
    if (reply.timer !== undefined) clearTimeout(reply.timer);
    reply.timer = setTimeout(() => this.#clearReply(reply.token), EXEC_IO_TIMEOUT_MS);
    reply.timer.unref();
  }

  read(
    owner: string,
    token: string,
    offset: number,
  ): {
    token: string;
    taskId: string;
    offset: number;
    nextOffset: number;
    bytes: number;
    sha256: string;
    dataB64: string;
    done: boolean;
  } {
    this.#assertOpen();
    const reply = this.#replies.get(token);
    if (
      reply === undefined ||
      reply.owner !== owner ||
      reply.data === undefined ||
      reply.taskId === undefined ||
      reply.sha256 === undefined
    )
      throw new ExecTransferError(
        "expired",
        "exec reply is missing, expired or belongs to another connection; inspect original task/history",
      );
    if (!Number.isSafeInteger(offset) || offset !== reply.offset)
      throw new ExecTransferError(
        "invalid",
        "exec reply offset does not match the previous confirmed read",
      );
    const nextOffset = Math.min(offset + EXEC_CHUNK_BYTES, reply.data.length);
    const dataB64 = reply.data.subarray(offset, nextOffset).toString("base64");
    reply.offset = nextOffset;
    this.#armReply(reply);
    return {
      token,
      taskId: reply.taskId,
      offset,
      nextOffset,
      bytes: reply.data.length,
      sha256: reply.sha256,
      dataB64,
      done: nextOffset === reply.data.length,
    };
  }

  closeReply(owner: string, token: string): { ok: true } {
    const reply = this.#replies.get(token);
    if (reply === undefined || reply.owner !== owner)
      throw new ExecTransferError("expired", "exec reply is not owned by this connection");
    this.#clearReply(token);
    return { ok: true };
  }
  disconnect(owner: string): void {
    this.#clearDraft(owner);
    for (const reply of this.#replies.values())
      if (reply.owner === owner) this.#clearReply(reply.token);
  }
  close(): void {
    this.#closed = true;
    for (const owner of this.#drafts.keys()) this.#clearDraft(owner);
    for (const token of this.#replies.keys()) this.#clearReply(token);
  }
  get retainedBytes(): number {
    return this.#bytes;
  }
}
