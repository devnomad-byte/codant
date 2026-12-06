import type { z } from "zod";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  INPUT_QUEUE_REJECTED_CODE,
  INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
  sessionQueueRejectedErrorSchema,
  sessionClaimInputControlParamsSchema,
  sessionClaimInputControlResponseSchema,
  sessionActivityParamsSchema,
  sessionActivityResponseSchema,
  sessionActivityPermissionsParamsSchema,
  sessionActivityPermissionsResponseSchema,
  sessionQueueInputParamsSchema,
  sessionQueueTransferParamsSchema,
  sessionInputEditParamsSchema,
  sessionInputEditTransferParamsSchema,
  sessionInputPauseParamsSchema,
  sessionInputResumeParamsSchema,
  sessionInputWithdrawParamsSchema,
  sessionInputMoveParamsSchema,
  sessionQueueMutationResponseSchema,
  sessionInputGetParamsSchema,
  sessionInputGetResponseSchema,
  sessionInputListParamsSchema,
  sessionInputListResponseSchema,
  sessionInputObserveParamsSchema,
  sessionInputObserveResponseSchema,
  sessionInputSavedParamsSchema,
  sessionInputSavedResponseSchema,
  sessionInputUnobserveParamsSchema,
  sessionInputUnobserveResponseSchema,
  sessionInputChangedSchema,
  sessionQueueUploadOpenParamsSchema,
  sessionQueueUploadAppendParamsSchema,
  sessionQueueUploadResponseSchema,
  sessionQueueUploadCloseParamsSchema,
  sessionQueueRecoveryCapabilitySchema,
  sessionQueueUploadRecoveryParamsSchema,
  sessionQueueUploadRecoveryResponseSchema,
} from "./session-queue-protocol.js";

type Receipt = z.infer<typeof sessionQueueMutationResponseSchema>;
type Query = z.input<typeof sessionInputGetParamsSchema>;
type QueryResult = z.infer<typeof sessionInputGetResponseSchema>;
type Page = z.infer<typeof sessionInputListResponseSchema>;
type SavedQuery = z.input<typeof sessionInputSavedParamsSchema>;
type SavedResult = z.infer<typeof sessionInputSavedResponseSchema>;
type Changed = z.infer<typeof sessionInputChangedSchema>;
type Submission =
  z.input<typeof sessionQueueInputParamsSchema> | z.input<typeof sessionQueueTransferParamsSchema>;
type Edit =
  | z.input<typeof sessionInputEditParamsSchema>
  | z.input<typeof sessionInputEditTransferParamsSchema>;
const management = {
  pause: sessionInputPauseParamsSchema,
  resume: sessionInputResumeParamsSchema,
  withdraw: sessionInputWithdrawParamsSchema,
  move: sessionInputMoveParamsSchema,
};
type Management = {
  [K in keyof typeof management]: z.input<(typeof management)[K]>;
};
type Identity = { sessionId: string; inputId: string; operationId: string };

/** Facts about this invocation only; they do not establish that an older upload is absent. */
export type SessionQueueUploadEvidence = Readonly<{
  sessionId: string;
  inputId: string;
  operationId: string;
  submissionId: string;
  /** Upload IDs are derived from the original operation; this alone is not an open receipt. */
  transferId: string;
}> &
  (
    | Readonly<{ state: "not_opened" | "unknown" }>
    | Readonly<{ state: "opened"; offset: number; bytes: number; sha256: string }>
  );

export interface SessionQueueClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supportsInputQueue: boolean;
  /** The actual negotiated interactive connection, never inferred from a client display label. */
  readonly interactive: boolean;
  isNotSent?(error: unknown): boolean;
  /** Only extract an actual transport RPC rejection; never infer from arbitrary error properties. */
  getRpcError?(
    error: unknown,
  ): { readonly code: number; readonly data?: unknown; readonly message?: string } | undefined;
}
export interface SessionQueueClient {
  readonly supported: boolean;
  readonly interactive: boolean;
  claim(
    params: z.input<typeof sessionClaimInputControlParamsSchema>,
  ): Promise<z.infer<typeof sessionClaimInputControlResponseSchema>>;
  activity(sessionId: string): Promise<z.infer<typeof sessionActivityResponseSchema>>;
  activityPermissions(
    sessionId: string,
  ): Promise<z.infer<typeof sessionActivityPermissionsResponseSchema> | undefined>;
  input(params: Submission): Promise<Receipt>;
  edit(params: Edit): Promise<Receipt>;
  manage<K extends keyof Management>(kind: K, params: Management[K]): Promise<Receipt>;
  get(params: Query): Promise<QueryResult>;
  list(params: z.input<typeof sessionInputListParamsSchema>): Promise<Page>;
  observe(sessionId: string): Promise<z.infer<typeof sessionInputObserveResponseSchema>>;
  /** Read saved input through an existing observation. Undefined means the daemon lacks the method. */
  saved?(params: SavedQuery): Promise<SavedResult | undefined>;
  savedCurrent?(
    scope: Pick<SavedResult, "scopeSessionId" | "subscriptionId" | "instanceId">,
  ): boolean;
  unobserve(params: z.input<typeof sessionInputUnobserveParamsSchema>): Promise<void>;
  changed(value: unknown): Changed | undefined;
  /** After installing the observed snapshot, consume any notification received before its ACK. */
  takePendingChange(subscriptionId: string): Changed | undefined;
  uploadOpen(
    params: z.input<typeof sessionQueueUploadOpenParamsSchema>,
  ): Promise<z.infer<typeof sessionQueueUploadResponseSchema>>;
  uploadAppend(
    params: z.input<typeof sessionQueueUploadAppendParamsSchema>,
  ): Promise<z.infer<typeof sessionQueueUploadResponseSchema>>;
  uploadClose(transferId: string): Promise<void>;
  /** Explicit, separately negotiated original-upload recovery. */
  recoverUpload?(
    params: z.input<typeof sessionQueueUploadRecoveryParamsSchema>,
  ): Promise<z.infer<typeof sessionQueueUploadRecoveryResponseSchema>>;
}

/** A sent mutation is never automatically resubmitted, including when its response is malformed. */
export class SessionQueueClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "rejected" | "unknown",
    readonly identity: Readonly<Identity>,
    cause: unknown,
    /** Transient evidence only. Unknown commits must never be closed or retried from this fact. */
    readonly upload?: SessionQueueUploadEvidence,
    readonly unconfirmedOrder = false,
  ) {
    super(
      kind === "not_sent"
        ? "输入操作尚未发送，请保留原稿及原ID。"
        : kind === "rejected"
          ? unconfirmedOrder
            ? INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE
            : "输入操作已明确拒绝且未记录，请保留原稿并刷新后明确发起新操作。"
          : "输入操作结果未确认，请用原操作ID查回；勿重复提交。",
      { cause },
    );
  }
}

/** Browser-safe, connection-bound queue protocol. No local FIFO, authority or task is invented. */
export function createSessionQueueClient(
  connection: SessionQueueClientConnection,
): SessionQueueClient {
  const subscriptions = new Map<string, string>();
  const savedInstances = new Map<string, string>();
  const observing = new Map<string, boolean>();
  const earlyChanges = new Map<string, Changed>();
  const uploads = new Map<string, number>();
  const opening = new Set<string>();
  const cursors = new Map<string, { sessionId: string; queueVersion: number }>();
  let permissionsUnsupported = false;
  let savedUnsupported = false;
  const current = (write = false): void => {
    if (!connection.supportsInputQueue || !connection.isCurrent())
      throw new Error("共享输入队列需要当前连接支持0.14，请保留原稿并重新连接。");
    if (write && !connection.interactive)
      throw new Error("该连接没有显式启用交互输入控制，不能管理或发送共享输入。");
  };
  const call = async (
    method: string,
    params: Record<string, unknown>,
    write = false,
  ): Promise<unknown> => {
    current(write);
    if (new TextEncoder().encode(JSON.stringify(params)).byteLength >= MAX_FRAME_BYTES - 1024)
      throw new Error("输入请求超过单帧界限，请使用原操作ID分片上传。");
    const raw = await connection.call(method, params, 30_000);
    current();
    if (new TextEncoder().encode(JSON.stringify(raw)).byteLength >= MAX_FRAME_BYTES)
      throw new Error("输入回执超过单帧界限，未采用该回执。");
    return raw;
  };
  const mutate = async (
    method: string,
    params: Record<string, unknown>,
    identity: Identity,
    revision: number,
    submissionId?: string,
  ): Promise<Receipt> => {
    let sent = false;
    try {
      current(true);
      if (new TextEncoder().encode(JSON.stringify(params)).byteLength >= MAX_FRAME_BYTES - 1024)
        throw new Error("输入正文需分片上传，尚未提交。");
      sent = true;
      const result = sessionQueueMutationResponseSchema.parse(await call(method, params, true));
      if (
        result.operationId !== identity.operationId ||
        result.input.sessionId !== identity.sessionId ||
        result.input.inputId !== identity.inputId ||
        result.input.revision !== revision ||
        (submissionId !== undefined && result.input.submissionId !== submissionId)
      )
        throw new Error("输入回执不属于原操作与修订，未确认另一输入。");
      if (typeof params.transferId === "string") uploads.delete(params.transferId);
      return result;
    } catch (cause) {
      let kind: SessionQueueClientError["kind"] =
        !sent || connection.isNotSent?.(cause) === true ? "not_sent" : "unknown";
      let unconfirmedOrder = false;
      if (kind === "unknown" && connection.isCurrent()) {
        try {
          const rpc = connection.getRpcError?.(cause);
          const proof = sessionQueueRejectedErrorSchema.safeParse(rpc?.data);
          if (
            rpc?.code === INPUT_QUEUE_REJECTED_CODE &&
            proof.success &&
            proof.data.method === method &&
            proof.data.sessionId === identity.sessionId &&
            proof.data.inputId === identity.inputId &&
            proof.data.operationId === identity.operationId
          ) {
            kind = "rejected";
            unconfirmedOrder =
              proof.data.reason === "conflict" &&
              rpc.message === INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE;
          }
        } catch {
          // A malformed adapter or error cannot prove the original mutation was rejected.
        }
      }
      throw new SessionQueueClientError(
        kind,
        Object.freeze({
          sessionId: identity.sessionId,
          inputId: identity.inputId,
          operationId: identity.operationId,
        }),
        cause,
        undefined,
        unconfirmedOrder,
      );
    }
  };
  const page = (sessionId: string, result: Page, cursor?: string): void => {
    const previous = cursor === undefined ? undefined : cursors.get(cursor);
    if (
      cursor !== undefined &&
      (previous?.sessionId !== sessionId || previous.queueVersion !== result.queueVersion)
    )
      throw new Error("队列分页水位或来源已变化，请重新读取第一页。");
    if (
      result.data.some((input) => input.sessionId !== sessionId) ||
      new Set(result.data.map((input) => input.inputId)).size !== result.data.length
    )
      throw new Error("队列列表含不同会话或重复输入，未显示该页。");
    if (result.nextCursor !== undefined) {
      const known = cursors.get(result.nextCursor);
      if (
        result.nextCursor === cursor ||
        (known !== undefined &&
          (known.sessionId !== sessionId || known.queueVersion !== result.queueVersion))
      )
        throw new Error("队列后继游标不属于原查询。");
      if (cursors.size >= 128) {
        const oldest = cursors.keys().next().value;
        if (oldest !== undefined) cursors.delete(oldest);
      }
      cursors.set(result.nextCursor, { sessionId, queueVersion: result.queueVersion });
    }
  };
  return {
    get supported() {
      return connection.supportsInputQueue && connection.isCurrent();
    },
    get interactive() {
      return connection.interactive && connection.supportsInputQueue && connection.isCurrent();
    },
    async claim(params) {
      const input = sessionClaimInputControlParamsSchema.parse(params);
      const result = sessionClaimInputControlResponseSchema.parse(
        await call("session/claimInputControl", input, true),
      );
      if (result.sessionId !== input.sessionId) throw new Error("输入控制回执会话不符。");
      return result;
    },
    async activity(sessionId) {
      const result = sessionActivityResponseSchema.parse(
        await call("session/activity", sessionActivityParamsSchema.parse({ sessionId })),
      );
      if (
        result.sessionId !== sessionId ||
        (result.activity !== undefined && result.activity.sessionId !== sessionId)
      )
        throw new Error("活动回执不属于原会话。");
      return result;
    },
    async activityPermissions(sessionId) {
      current();
      if (permissionsUnsupported) return undefined;
      let raw: unknown;
      try {
        raw = await call(
          "session/activityPermissions",
          sessionActivityPermissionsParamsSchema.parse({ sessionId }),
        );
      } catch (error) {
        if (connection.isCurrent() && connection.getRpcError?.(error)?.code === -32601) {
          permissionsUnsupported = true;
          return undefined;
        }
        throw error;
      }
      const result = sessionActivityPermissionsResponseSchema.parse(raw);
      if (
        result.sessionId !== sessionId ||
        (result.state === "active" && result.identity.sessionId !== sessionId)
      )
        throw new Error("权限快照不属于原会话。");
      return result;
    },
    async input(params) {
      const input =
        "body" in params
          ? sessionQueueInputParamsSchema.parse(params)
          : sessionQueueTransferParamsSchema.parse(params);
      return mutate("session/input", input, input.command, 1, input.command.submissionId);
    },
    async edit(params) {
      const input =
        "body" in params
          ? sessionInputEditParamsSchema.parse(params)
          : sessionInputEditTransferParamsSchema.parse(params);
      return mutate(
        "session/inputEdit",
        input,
        input,
        input.expectedRevision + 1,
        input.submissionId,
      );
    },
    async manage(kind, params) {
      const input = management[kind].parse(params);
      const resume = kind === "resume" ? sessionInputResumeParamsSchema.parse(input) : undefined;
      const submissionId = resume?.action === "requeue" ? resume.submissionId : undefined;
      const methods = {
        pause: "session/inputPause",
        resume: "session/inputResume",
        withdraw: "session/inputWithdraw",
        move: "session/inputMove",
      } as const;
      return mutate(
        methods[kind],
        input,
        input,
        input.expectedRevision + (kind === "resume" ? 1 : 0),
        submissionId,
      );
    },
    async get(params) {
      const input = sessionInputGetParamsSchema.parse(params);
      const result = sessionInputGetResponseSchema.parse(await call("session/inputGet", input));
      if (input.view !== result.view) throw new Error("输入查询回执类型不符。");
      if (input.view === "operation" && result.view === "operation") {
        if (
          result.sessionId !== input.sessionId ||
          result.operationId !== input.operationId ||
          (result.result.status === "recorded" &&
            (result.result.receipt.operationId !== input.operationId ||
              result.result.receipt.input.sessionId !== input.sessionId))
        )
          throw new Error("原操作查询身份不符。");
        if (result.result.status === "recorded") uploads.delete(input.operationId);
      } else if (input.view === "metadata" && result.view === "metadata") {
        if (
          result.input.sessionId !== input.sessionId ||
          result.input.inputId !== input.inputId ||
          (input.revision !== undefined && result.input.revision !== input.revision)
        )
          throw new Error("原输入修订身份不符。");
      } else if (input.view === "content" && result.view === "content") {
        if (
          result.sessionId !== input.sessionId ||
          result.inputId !== input.inputId ||
          result.revision !== input.revision ||
          result.sha256 !== input.sha256 ||
          result.offset !== input.offset
        )
          throw new Error("原输入正文页身份或偏移不符。");
      }
      return result;
    },
    async list(params) {
      const input = sessionInputListParamsSchema.parse(params);
      if (input.cursor !== undefined && cursors.get(input.cursor)?.sessionId !== input.sessionId)
        throw new Error("队列游标不属于当前连接与会话。");
      const result = sessionInputListResponseSchema.parse(await call("session/inputList", input));
      page(input.sessionId, result, input.cursor);
      return result;
    },
    async saved(params) {
      const input = sessionInputSavedParamsSchema.parse(params);
      const { scopeSessionId, subscriptionId } = input;
      current();
      if (subscriptions.get(subscriptionId) !== scopeSessionId)
        throw new Error("The saved queue does not belong to this connection's observation");
      if (savedUnsupported) return undefined;
      let raw: unknown;
      try {
        raw = await call("session/inputSaved", input);
      } catch (error) {
        current();
        if (connection.getRpcError?.(error)?.code !== -32601) throw error;
        savedUnsupported = true;
        return undefined;
      }
      if (subscriptions.get(subscriptionId) !== scopeSessionId)
        throw new Error("The original saved queue observation closed during the read");
      const result = sessionInputSavedResponseSchema.parse(raw);
      const instance = savedInstances.get(subscriptionId);
      if (
        result.scopeSessionId !== scopeSessionId ||
        result.subscriptionId !== subscriptionId ||
        (instance !== undefined && result.instanceId !== instance) ||
        result.view !== input.view
      )
        throw new Error("The original saved queue scope changed");
      if (result.view === "list" && input.view === "list" && result.cursor !== input.cursor)
        throw new Error("The original saved queue page changed");
      if (
        result.view === "content" &&
        input.view === "content" &&
        (result.sessionId !== input.sessionId ||
          result.inputId !== input.inputId ||
          result.revision !== input.revision ||
          result.sha256 !== input.sha256 ||
          result.offset !== input.offset)
      )
        throw new Error("The original saved input page identity changed");
      savedInstances.set(subscriptionId, result.instanceId);
      return result;
    },
    savedCurrent({ scopeSessionId, subscriptionId, instanceId }) {
      return (
        connection.supportsInputQueue &&
        connection.isCurrent() &&
        subscriptions.get(subscriptionId) === scopeSessionId &&
        savedInstances.get(subscriptionId) === instanceId
      );
    },
    async observe(sessionId) {
      if (observing.has(sessionId)) throw new Error("原会话观察仍在建立，请等待原回执。");
      if (new Set([...subscriptions.values(), ...observing.keys(), sessionId]).size > 32)
        throw new Error("当前连接已观察32个会话，请先释放原观察。");
      observing.set(sessionId, false);
      try {
        const result = sessionInputObserveResponseSchema.parse(
          await call("session/inputObserve", sessionInputObserveParamsSchema.parse({ sessionId })),
        );
        page(sessionId, result);
        const known = subscriptions.get(result.subscriptionId);
        const previous = [...subscriptions].find(([, id]) => id === sessionId)?.[0];
        if (
          (known !== undefined && known !== sessionId) ||
          (previous !== undefined && previous !== result.subscriptionId)
        )
          throw new Error("队列订阅身份已属于其它会话。");
        subscriptions.set(result.subscriptionId, sessionId);
        if (observing.get(sessionId) === true)
          earlyChanges.set(result.subscriptionId, {
            subscriptionId: result.subscriptionId,
            sessionId,
            queueVersion: result.queueVersion,
            reason: "resync",
          });
        return result;
      } finally {
        observing.delete(sessionId);
      }
    },
    async unobserve(params) {
      const input = sessionInputUnobserveParamsSchema.parse(params);
      if (subscriptions.get(input.subscriptionId) !== input.sessionId)
        throw new Error("队列观察不属于当前连接。");
      sessionInputUnobserveResponseSchema.parse(await call("session/inputUnobserve", input));
      subscriptions.delete(input.subscriptionId);
      savedInstances.delete(input.subscriptionId);
      earlyChanges.delete(input.subscriptionId);
    },
    takePendingChange(subscriptionId) {
      current();
      const change = earlyChanges.get(subscriptionId);
      earlyChanges.delete(subscriptionId);
      return change;
    },
    changed(value) {
      if (!connection.isCurrent() || !connection.supportsInputQueue) return undefined;
      const result = sessionInputChangedSchema.parse(value);
      if (
        (result.input !== undefined && result.input.sessionId !== result.sessionId) ||
        (result.activity !== undefined && result.activity.sessionId !== result.sessionId)
      )
        throw new Error("队列通知包含其它会话来源。");
      // Re-observing an existing ID also needs resync after the new snapshot is installed.
      if (observing.has(result.sessionId)) observing.set(result.sessionId, true);
      if (subscriptions.get(result.subscriptionId) !== result.sessionId) {
        // Coalesce a bounded dirty flag, never an unbounded stream of early payloads.
        return undefined;
      }
      return result; // Activity/resync with an unchanged queueVersion must still reach the consumer.
    },
    async uploadOpen(params) {
      const input = sessionQueueUploadOpenParamsSchema.parse(params);
      const operationId =
        input.target.kind === "submit"
          ? input.target.command.operationId
          : input.target.operationId;
      if (opening.has(operationId)) throw new Error("原上传仍在建立，请等待原回执。");
      const knownBytes = uploads.get(operationId);
      if (knownBytes !== undefined && knownBytes !== input.bytes)
        throw new Error("原上传ID的完整长度不可改变。");
      if (uploads.size >= 32 && knownBytes === undefined)
        throw new Error("当前连接已有32份上传，请先处理原输入。");
      current(true);
      uploads.set(operationId, input.bytes);
      opening.add(operationId);
      try {
        const result = sessionQueueUploadResponseSchema.parse(
          await call("session/inputUpload/open", input, true),
        );
        if (result.transferId !== operationId || result.offset > input.bytes)
          throw new Error("原上传回执不符。");
        return result;
      } catch (cause) {
        if (knownBytes === undefined && connection.isNotSent?.(cause) === true)
          uploads.delete(operationId);
        throw cause;
      } finally {
        opening.delete(operationId);
      }
    },
    async uploadAppend(params) {
      const input = sessionQueueUploadAppendParamsSchema.parse(params);
      const bytes = uploads.get(input.transferId);
      if (bytes === undefined) throw new Error("请先用原上传ID查回原上传长度与偏移。");
      const result = sessionQueueUploadResponseSchema.parse(
        await call("session/inputUpload/append", input, true),
      );
      if (
        result.transferId !== input.transferId ||
        result.offset < input.offset + atob(input.dataB64).length ||
        result.offset > bytes
      )
        throw new Error("原上传分片未确认，请保留原操作ID。");
      return result;
    },
    async uploadClose(transferId) {
      const input = sessionQueueUploadCloseParamsSchema.parse({ transferId });
      sessionInputUnobserveResponseSchema.parse(
        await call("session/inputUpload/close", input, true),
      );
      uploads.delete(transferId);
    },
    async recoverUpload(params) {
      const input = sessionQueueUploadRecoveryParamsSchema.parse(params);
      current(true);
      let raw: unknown;
      try {
        raw = await call("session/inputRecovery/capabilities", {});
      } catch (error) {
        current(true);
        if (connection.getRpcError?.(error)?.code === -32601)
          throw new Error("当前 daemon 不支持原上传恢复；原稿保留。");
        throw error;
      }
      const capability = sessionQueueRecoveryCapabilitySchema.parse(raw);
      if (capability.instanceId !== input.instanceId)
        throw new Error("原上传不属于当前 daemon 实例；原稿保留。");
      const result = sessionQueueUploadRecoveryResponseSchema.parse(
        await call("session/inputUpload/recover", input, true),
      );
      if (
        result.instanceId !== input.instanceId ||
        result.bytes !== input.bytes ||
        result.sha256 !== input.sha256 ||
        JSON.stringify(result.target) !== JSON.stringify(input.target)
      )
        throw new Error("原上传恢复回执身份不符；原稿保留。");
      return result;
    },
  };
}
