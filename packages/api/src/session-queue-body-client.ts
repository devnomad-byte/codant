import {
  INPUT_QUEUE_PAGE_BYTES,
  INPUT_QUEUE_WORKING_BYTES,
  queuedInputBodySchema,
  queuedInputSnapshotSchema,
  savedQueueInputSchema,
  queueUploadTargetSchema,
  sessionQueueUploadResponseSchema,
} from "./session-queue-protocol.js";
import type {
  QueuedInputBody,
  QueuedInputSnapshot,
  QueueUploadTarget,
  SavedQueueInput,
  SavedQueuePage,
} from "./session-queue-protocol.js";
import { SessionQueueClientError } from "./session-queue-client.js";
import type { SessionQueueClient, SessionQueueUploadEvidence } from "./session-queue-client.js";

export interface SessionQueueBodyClient {
  send(target: QueueUploadTarget, body: QueuedInputBody): ReturnType<SessionQueueClient["input"]>;
  read(snapshot: QueuedInputSnapshot): Promise<QueuedInputBody>;
  readSaved?(
    scope: Pick<SavedQueuePage, "scopeSessionId" | "subscriptionId" | "instanceId">,
    entry: SavedQueueInput,
  ): Promise<QueuedInputBody>;
}

type ContentQuery = Extract<Parameters<SessionQueueClient["get"]>[0], { view: "content" }>;
type ContentPage = Extract<Awaited<ReturnType<SessionQueueClient["get"]>>, { view: "content" }>;

function encode64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const result = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One bounded foreground body workspace; queued and historical bodies are never preloaded. */
export function createSessionQueueBodyClient(client: SessionQueueClient): SessionQueueBodyClient {
  let busy = false;
  const assertCurrent = (): void => {
    if (!client.supported) throw new Error("原输入连接已变化，请保留原稿与ID并重新查询。");
  };
  const read = async (
    snapshot: Pick<
      QueuedInputSnapshot,
      "sessionId" | "inputId" | "revision" | "contentSha256" | "contentBytes"
    >,
    getPage: (query: ContentQuery) => Promise<ContentPage | undefined>,
    assertScope: () => void,
  ): Promise<QueuedInputBody> => {
    if (busy) throw new Error("另一份输入正文正在传输，请稍后读取。");
    assertScope();
    busy = true;
    try {
      const payload = new Uint8Array(snapshot.contentBytes);
      for (let offset = 0; offset < payload.byteLength;) {
        const page = await getPage({
          view: "content",
          sessionId: snapshot.sessionId,
          inputId: snapshot.inputId,
          revision: snapshot.revision,
          sha256: snapshot.contentSha256,
          offset,
          limit: INPUT_QUEUE_PAGE_BYTES,
        });
        if (page?.totalBytes !== payload.byteLength)
          throw new Error("原正文页的类型或完整长度不符。");
        const binary = atob(page.data);
        if (
          btoa(binary) !== page.data ||
          binary.length === 0 ||
          binary.length > INPUT_QUEUE_PAGE_BYTES ||
          offset + binary.length > payload.byteLength
        )
          throw new Error("原正文分片编码或范围不符，未显示不完整内容。");
        const next = offset + binary.length;
        if (page.nextOffset !== (next < payload.byteLength ? next : undefined))
          throw new Error("原正文页不连续，未拼接不同修订。");
        for (let i = 0; i < binary.length; i++) payload[offset + i] = binary.charCodeAt(i);
        offset = next;
      }
      if ((await digest(payload)) !== snapshot.contentSha256)
        throw new Error("原输入正文SHA-256不符，未显示或重发。");
      assertScope();
      return queuedInputBodySchema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
      );
    } finally {
      busy = false;
    }
  };
  return {
    async send(rawTarget, rawBody) {
      const target = queueUploadTargetSchema.parse(rawTarget);
      const command = target.kind === "submit" ? target.command : target;
      const identity = {
        sessionId: command.sessionId,
        inputId: command.inputId,
        operationId: command.operationId,
      };
      const uploadIdentity = {
        ...identity,
        submissionId: command.submissionId,
        transferId: command.operationId,
      };
      let upload: SessionQueueUploadEvidence = Object.freeze({
        ...uploadIdentity,
        state: "not_opened",
      });
      let committing = false;
      let owned = false;
      try {
        if (busy) throw new Error("上一份正文仍在传输，请保留新稿稍后发送。");
        assertCurrent();
        if (!client.interactive) throw new Error("当前连接未启用交互输入。");
        busy = owned = true;
        const body = queuedInputBodySchema.parse(rawBody);
        if (
          target.kind === "submit" &&
          target.command.mode === "steer" &&
          ((body.intent ?? "message") !== "message" || body.operation !== undefined)
        )
          throw new Error("指导只能补充原任务，不能同时提交并行或初始化操作。");
        const serialized = JSON.stringify(body);
        if (serialized.length > INPUT_QUEUE_WORKING_BYTES)
          throw new Error("原正文超过32MiB上传预算。");
        const payload = new TextEncoder().encode(serialized);
        if (payload.byteLength > INPUT_QUEUE_WORKING_BYTES)
          throw new Error("原正文超过32MiB上传预算。");
        const sha256 = await digest(payload);
        assertCurrent();
        // Once open is invoked its result may be lost, even if the body commit never started.
        upload = Object.freeze({ ...uploadIdentity, state: "unknown" });
        const opened = sessionQueueUploadResponseSchema.parse(
          await client.uploadOpen({ target, bytes: payload.byteLength, sha256 }),
        );
        if (opened.transferId !== identity.operationId || opened.offset > payload.byteLength)
          throw new Error("原上传打开回执身份或偏移不符。");
        upload = Object.freeze({
          ...uploadIdentity,
          state: "opened",
          offset: opened.offset,
          bytes: payload.byteLength,
          sha256,
        });
        for (let offset = opened.offset; offset < payload.byteLength;) {
          const next = Math.min(offset + INPUT_QUEUE_PAGE_BYTES, payload.byteLength);
          await client.uploadAppend({
            transferId: opened.transferId,
            offset,
            dataB64: encode64(payload.subarray(offset, next)),
          });
          offset = next;
        }
        // The commit is the sole admission request. Its uncertainty must not trigger another send.
        committing = true;
        return await (target.kind === "submit"
          ? client.input({ command: target.command, transferId: opened.transferId })
          : client.edit({
              sessionId: target.sessionId,
              inputId: target.inputId,
              operationId: target.operationId,
              expectedRevision: target.expectedRevision,
              expectedQueueVersion: target.expectedQueueVersion,
              submissionId: target.submissionId,
              transferId: opened.transferId,
            }));
      } catch (cause) {
        const original =
          cause instanceof SessionQueueClientError &&
          cause.identity.sessionId === identity.sessionId &&
          cause.identity.inputId === identity.inputId &&
          cause.identity.operationId === identity.operationId;
        // Before commit, no input admission was sent; an open result can still be unknown.
        // After commit begins, only the client's same-identity proof may narrow uncertainty.
        const kind = committing ? (original ? cause.kind : "unknown") : "not_sent";
        throw new SessionQueueClientError(
          kind,
          Object.freeze(identity),
          original ? cause.cause : cause,
          upload,
          kind === "rejected" && original && cause.unconfirmedOrder,
        );
      } finally {
        if (owned) busy = false;
      }
    },
    async read(rawSnapshot) {
      return read(
        queuedInputSnapshotSchema.parse(rawSnapshot),
        async (query) => {
          const page = await client.get(query);
          return page.view === "content" ? page : undefined;
        },
        assertCurrent,
      );
    },
    async readSaved(scope, rawEntry) {
      const { scopeSessionId, subscriptionId, instanceId } = scope;
      return read(
        savedQueueInputSchema.parse(rawEntry),
        async (query) => {
          const page = await client.saved?.({ ...query, scopeSessionId, subscriptionId });
          return page?.view === "content" && page.instanceId === instanceId ? page : undefined;
        },
        () => {
          if (!client.savedCurrent?.({ scopeSessionId, subscriptionId, instanceId }))
            throw new Error("The original saved input observation is no longer current");
        },
      );
    },
  };
}
