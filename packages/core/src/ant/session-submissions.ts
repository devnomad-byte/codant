import { createHash, randomUUID } from "node:crypto";

import { sessionSubmissionSchema } from "../bus/session-submission.js";
import { taskPermissionCeilingSchema } from "../bus/task-permission-ceiling.js";
import type { SessionSubmission } from "../bus/session-submission.js";
import type { TaskPublicView } from "../bus/views.js";
import { ConfigError } from "../model/types.js";
import {
  sessionFileReferencesSchema,
  sessionInitOperationSchema,
} from "../context/file-attachment-schema.js";
import { appendSessionHistory } from "./history-manager.js";
import { sessionsDir } from "./session-history.js";
import type { SessionEntry, SessionManagerDeps, SessionSendOptions } from "./session-types.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import type { SessionOperation, SessionOperations } from "./session-operations.js";
import type { SessionModeAdmission, SessionModeSnapshot } from "./session-operation-admission.js";
import type { ToolReadOwner } from "./tool-read.js";
import { captureWritableTargets, captureWriteRoot } from "./write-domain.js";
import type { WriteRoot } from "./write-domain.js";

export interface SessionTaskReceipt {
  readonly version: 1;
  readonly status: "accepted";
  readonly sessionId: string;
  readonly submissionId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly createdAt: number;
}
export type SessionSubmissionResult =
  | { status: "completed"; reply: string; receipt: SessionTaskReceipt }
  | { status: "alreadyAccepted"; receipt: SessionTaskReceipt }
  | { status: "pending"; sessionId: string; submissionId: string };
export interface SessionSubmissionOptions extends SessionSendOptions {
  submissionId: string;
  intent?: "message" | "parallel";
  onTaskAccepted?: (receipt: SessionTaskReceipt) => void;
}
export interface SessionSubmissionInput {
  text: string;
  options: SessionSubmissionOptions;
}
export interface SessionInputSource extends WriteRoot {
  readonly sessionId: string;
}
export interface SessionSubmissionAdmissionControls {
  paused?: boolean;
  beforeDispatch?: (submission: SessionSubmission, workspaceRoot: string) => Promise<void>;
  beforeTaskStart?: (receipt: SessionTaskReceipt) => Promise<void>;
  /** Called after the captured turn's physical completion; never wait on this node's own done. */
  afterSettled?: () => Promise<void>;
}
interface PendingSubmission {
  sessionId: string;
  submissionId: string;
  submission?: SessionSubmission;
  receipt?: SessionTaskReceipt;
  readonly modeAdmission?: SessionModeAdmission;
}
interface PreparedSubmission extends SessionSubmissionInput {
  entry: SessionEntry;
  submission: SessionSubmission;
}

export function sessionTaskReceipt(
  submission: SessionSubmission,
  task: TaskPublicView,
): SessionTaskReceipt {
  return {
    version: 1,
    status: "accepted",
    sessionId: submission.sessionId,
    submissionId: submission.submissionId,
    taskId: task.id,
    rootTaskId: task.rootTaskId,
    createdAt: task.createdAt,
  };
}

export class SessionTaskAlreadyAccepted extends ConfigError {
  constructor(readonly receipt: SessionTaskReceipt) {
    super("该提交已经受理，请查询原任务，不会重新执行。");
  }
}

export class SessionInitializationFileExists extends ConfigError {}

/** Freeze explicit file/host operation inputs before admission; ordinary legacy requests are unchanged. */
function snapshotFileInput(options: SessionSendOptions): SessionSendOptions {
  const hasFiles = Object.hasOwn(options, "files") || options.files !== undefined;
  const hasOperation = Object.hasOwn(options, "operation") || options.operation !== undefined;
  const hasCeiling =
    Object.hasOwn(options, "permissionCeiling") || options.permissionCeiling !== undefined;
  if (!hasFiles && !hasOperation && !hasCeiling && options.images === undefined) return options;
  const files = hasFiles ? sessionFileReferencesSchema.parse(options.files) : undefined;
  const operation = hasOperation ? sessionInitOperationSchema.parse(options.operation) : undefined;
  const permissionCeiling = hasCeiling
    ? taskPermissionCeilingSchema.parse(options.permissionCeiling)
    : undefined;
  return Object.freeze({
    ...options,
    ...(files === undefined ? {} : { files }),
    ...(operation === undefined ? {} : { operation }),
    ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
    ...(options.images === undefined
      ? {}
      : { images: Object.freeze(options.images.map((image) => Object.freeze({ ...image }))) }),
  });
}

/** UUID deduplication retains the original FIFO owner; it never creates another request queue. */
export class SessionSubmissions {
  readonly #pending = new Map<string, PendingSubmission>();
  /** Original accepted user input nodes, including those not yet dispatched. */
  readonly #selectionInputs = new Map<
    SessionEntry,
    Map<object, { readonly state: string; readonly acceptedAt: number }>
  >();
  #selectionRevision: object = {};

  selectionSnapshot(): { revision: object; inputs: ReadonlyMap<SessionEntry, number> } {
    const inputs = new Map<SessionEntry, number>();
    for (const [entry, owners] of this.#selectionInputs) {
      for (const owner of owners.values()) {
        if (owner.state === "settled" || owner.state === "withdrawn") continue;
        inputs.set(entry, Math.max(inputs.get(entry) ?? 0, owner.acceptedAt));
      }
    }
    return { revision: this.#selectionRevision, inputs };
  }

  #trackSelectionInput<T>(entry: SessionEntry, node: SessionOperation<T>): void {
    const owners = this.#selectionInputs.get(entry) ?? new Map();
    this.#selectionInputs.set(entry, owners);
    const acceptedAt = Date.now();
    // Genuine accepted input, including queued work, supersedes a cold history's old timestamp.
    entry.selectionActivityAt = acceptedAt;
    owners.set(node, {
      get state() {
        return node.state;
      },
      acceptedAt,
    });
    this.#selectionRevision = {};
    void node.done.then(() => {
      if (!owners.delete(node)) return;
      if (owners.size === 0 && this.#selectionInputs.get(entry) === owners)
        this.#selectionInputs.delete(entry);
      this.#selectionRevision = {};
    });
  }

  constructor(
    private readonly deps: Pick<SessionManagerDeps, "bus" | "assertParallelSubmission" | "getMode">,
    private readonly shutdown: AbortSignal,
    private readonly getEntry: (id: string) => SessionEntry | undefined,
    private readonly receiverClosed: (entry: SessionEntry) => boolean,
    private readonly enqueue: <T>(id: string, operation: () => Promise<T>) => Promise<T>,
    private readonly turns: SessionTurnSupervisor,
    private readonly toolReads: ToolReadOwner,
    private readonly confirmHistory: () => Promise<void>,
    private readonly admitOperation: <T>(
      sessionId: string,
      operation: () => T | Promise<T>,
      options: Parameters<SessionOperations["admit"]>[2],
      managed: boolean,
      modeAdmission?: SessionModeAdmission,
    ) => SessionOperation<T>,
  ) {}

  #ready(sessionId: string, original?: SessionEntry): SessionEntry {
    this.shutdown.throwIfAborted();
    const entry = this.getEntry(sessionId);
    if (entry === undefined || (original !== undefined && original !== entry))
      throw new ConfigError(`会话不存在或原归属已变化：${sessionId}`);
    if (this.receiverClosed(entry)) throw new ConfigError("会话接收者已封口，未开始另一轮");
    return entry;
  }

  #current(sessionId: string, original: SessionEntry): void {
    this.shutdown.throwIfAborted();
    if (this.getEntry(sessionId) !== original)
      throw new ConfigError(`会话不存在或原归属已变化：${sessionId}`);
  }

  #initializationAdmission(
    entry: SessionEntry,
    options: SessionSendOptions,
    snapshot?: SessionModeSnapshot,
  ): void {
    if (options.operation === undefined) return;
    if (
      this.deps.getMode?.() === "plan" ||
      entry.permissionMode === "plan" ||
      snapshot?.mode === "plan" ||
      options.permissionCeiling === "plan" ||
      entry.session.executionOrigin === "exec"
    )
      throw new ConfigError("/init 需要普通会话且当前处于可执行模式，未受理。");
    const target = captureWritableTargets(captureWriteRoot(entry.session.workspaceRoot), [
      "AGENTS.md",
    ])[0];
    if (target === undefined || !target.missing) {
      const message = "当前项目 AGENTS.md 已存在，初始化未受理，未覆盖。";
      if (target === undefined) throw new ConfigError(message);
      throw new SessionInitializationFileExists(message);
    }
  }

  /** Root identity evidence only; the caller must independently authorize the original session. */
  source(sessionId: string): SessionInputSource {
    const entry = this.#ready(sessionId);
    return Object.freeze({ sessionId, ...captureWriteRoot(entry.session.workspaceRoot) });
  }

  async send(sessionId: string, text: string, options: SessionSendOptions): Promise<string> {
    options = snapshotFileInput(options);
    if (
      options.files !== undefined ||
      options.operation !== undefined ||
      options.permissionCeiling !== undefined
    )
      return this.submit(sessionId, text, { ...options, submissionId: randomUUID() }).then(
        (result) => {
          if (result.status === "completed") return result.reply;
          throw new ConfigError("原用户提交已受理但回答未确认，请查询原会话任务，勿重发。");
        },
      );
    const entry = this.#ready(sessionId);
    const modeAdmission: SessionModeAdmission | undefined =
      entry.session.executionOrigin === "exec" ? undefined : { entry };
    // A synchronous observer may inspect the selection while admission is being registered.
    this.#selectionRevision = {};
    const node = this.admitOperation(
      sessionId,
      () =>
        this.#message(
          entry,
          sessionId,
          text,
          options,
          false,
          undefined,
          undefined,
          undefined,
          modeAdmission?.original,
        ),
      {},
      false,
      modeAdmission,
    );
    if (modeAdmission !== undefined) this.#trackSelectionInput(entry, node);
    return node.result;
  }

  refresh(sessionId: string): Promise<boolean> {
    return this.enqueue(sessionId, async () => {
      const entry = this.getEntry(sessionId);
      if (entry === undefined) return false;
      this.turns.assertReady(entry);
      entry.scout.readFileState.clear();
      entry.session.history.push({
        role: "system",
        content: "（用户要求重新侦查：此前读取的文件状态已失效，请重新读取需要的文件。）",
      });
      return true;
    });
  }

  #prepare(sessionId: string, text: string, options: SessionSubmissionOptions): PreparedSubmission {
    options = Object.freeze({ ...options, ...snapshotFileInput(options) });
    const entry = this.#ready(sessionId);
    const submission = Object.freeze(
      sessionSubmissionSchema.parse({
        version: 1,
        submissionId: options.submissionId,
        sessionId,
        kind: options.intent ?? "message",
        requestFingerprint: createHash("sha256")
          .update(
            JSON.stringify([
              sessionId,
              entry.session.workspaceRoot,
              options.intent ?? "message",
              text,
              (options.images ?? []).map((image) => [
                image.mime,
                image.dataB64,
                image.detail ?? "auto",
              ]),
              ...(options.files === undefined ? [] : [{ version: 1, files: options.files }]),
              ...(options.operation === undefined
                ? []
                : [{ version: 1, operation: options.operation }]),
              ...(options.permissionCeiling === undefined
                ? []
                : [{ version: 1, permissionCeiling: options.permissionCeiling }]),
            ]),
          )
          .digest("hex"),
      }),
    );
    return { entry, text, options, submission };
  }

  #existing(
    prepared: PreparedSubmission,
    original?: PendingSubmission,
  ): SessionSubmissionResult | undefined {
    const { submission } = prepared;
    const accepted = this.deps.bus.findSessionSubmission(submission);
    if (accepted !== undefined)
      return { status: "alreadyAccepted", receipt: sessionTaskReceipt(submission, accepted) };
    const pending = this.#pending.get(submission.submissionId);
    if (pending !== undefined && pending !== original) {
      if (
        pending.submission === undefined ||
        pending.submission.sessionId !== submission.sessionId ||
        pending.submission.kind !== submission.kind ||
        pending.submission.requestFingerprint !== submission.requestFingerprint
      )
        throw new ConfigError("提交 UUID 已用于不同排队请求；请查询原提交，勿重发。");
      return pending.receipt === undefined
        ? {
            status: "pending",
            sessionId: submission.sessionId,
            submissionId: submission.submissionId,
          }
        : { status: "alreadyAccepted", receipt: pending.receipt };
    }
    return undefined;
  }

  #validate(prepared: PreparedSubmission): void {
    const { entry, submission, options } = prepared;
    if (options.operation !== undefined && submission.kind !== "message")
      throw new ConfigError("/init 只走原普通 draft 提交，未受理并行初始化。");
    this.#initializationAdmission(entry, options);
    if (submission.kind === "parallel") {
      if (this.deps.assertParallelSubmission === undefined)
        throw new ConfigError("宿主未装配并行提交门，未受理并行任务。");
      this.deps.assertParallelSubmission();
    }
  }

  async submit(
    sessionId: string,
    text: string,
    options: SessionSubmissionOptions,
  ): Promise<SessionSubmissionResult> {
    const prepared = this.#prepare(sessionId, text, options);
    const existing = this.#existing(prepared);
    if (existing !== undefined) return existing;
    this.#validate(prepared);
    const owner: PendingSubmission = {
      sessionId,
      submissionId: prepared.submission.submissionId,
      submission: prepared.submission,
      ...(prepared.entry.session.executionOrigin === "exec"
        ? {}
        : { modeAdmission: { entry: prepared.entry } }),
    };
    this.#pending.set(owner.submissionId, owner);
    return this.#node(owner, () => Promise.resolve(prepared), {}, false).result;
  }

  /** One original FIFO node; reserve identity before loading any durable body. */
  admit(
    sessionId: string,
    submissionId: string,
    prepare: () => Promise<SessionSubmissionInput>,
    controls: SessionSubmissionAdmissionControls = {},
  ): SessionOperation<SessionSubmissionResult> {
    const entry = this.#ready(sessionId);
    sessionSubmissionSchema.shape.submissionId.parse(submissionId);
    if (this.#pending.has(submissionId))
      throw new ConfigError("原提交 UUID 已由待发输入持有，请查询原输入，未创建另一节点。");
    const owner: PendingSubmission = {
      sessionId,
      submissionId,
      ...(entry.session.executionOrigin === "exec" ? {} : { modeAdmission: { entry } }),
    };
    this.#pending.set(submissionId, owner);
    return this.#node(
      owner,
      async () => {
        this.#ready(sessionId, entry);
        const input = await prepare();
        this.#ready(sessionId, entry);
        if (input.options.submissionId !== submissionId)
          throw new ConfigError("原准备输入的提交 UUID 不符，未受理任务。");
        return this.#prepare(sessionId, input.text, input.options);
      },
      controls,
      true,
    );
  }

  #node(
    owner: PendingSubmission,
    prepare: (() => Promise<PreparedSubmission>) | undefined,
    controls: SessionSubmissionAdmissionControls,
    managed: boolean,
  ): SessionOperation<SessionSubmissionResult> {
    const { paused, beforeDispatch, beforeTaskStart, afterSettled } = controls;
    let factory: (() => Promise<PreparedSubmission>) | undefined = prepare;
    prepare = undefined;
    let prepared: PreparedSubmission | undefined;
    let physicalDone: Promise<unknown> | undefined;
    let created = false;
    const clear = (): void => {
      factory = undefined;
      prepared = undefined;
      if (this.#pending.get(owner.submissionId) === owner) this.#pending.delete(owner.submissionId);
    };
    try {
      this.#selectionRevision = {};
      const node = this.admitOperation(
        owner.sessionId,
        async () => {
          try {
            if (factory === undefined) throw new ConfigError("原准备输入已释放，未创建任务。");
            let pending: Promise<PreparedSubmission> | undefined = factory();
            factory = undefined;
            prepared = await pending;
            pending = undefined;
            this.#ready(owner.sessionId, prepared.entry);
            const existing = this.#existing(prepared, owner);
            if (existing !== undefined) return existing;
            this.#validate(prepared);
            owner.submission = prepared.submission;
            await beforeDispatch?.(prepared.submission, prepared.entry.session.workspaceRoot);
            this.#ready(owner.sessionId, prepared.entry);
            const reply = await this.message(
              owner.sessionId,
              prepared.text,
              prepared.options,
              false,
              prepared.submission,
              (receipt) => {
                owner.receipt = receipt;
                created = true;
                physicalDone = this.turns.captureTask(receipt.taskId)?.done;
                // Observers remain non-blocking; the awaited host barrier is separate.
                try {
                  prepared?.options.onTaskAccepted?.(receipt);
                } catch {
                  /* Original receipt remains queryable. */
                }
              },
              async (receipt) => {
                if (
                  !created ||
                  physicalDone === undefined ||
                  owner.receipt?.taskId !== receipt.taskId
                )
                  throw new ConfigError("原已受理任务的物理 owner 未确认，未派模型。");
                await beforeTaskStart?.(receipt);
              },
              owner.modeAdmission?.original,
            );
            if (owner.receipt === undefined)
              throw new Error("Original task acceptance was not registered");
            return { status: "completed" as const, reply, receipt: owner.receipt };
          } catch (error) {
            if (error instanceof SessionTaskAlreadyAccepted)
              return { status: "alreadyAccepted" as const, receipt: error.receipt };
            throw error;
          } finally {
            clear();
          }
        },
        {
          ...(paused === undefined ? {} : { paused }),
          afterSettled: async () => {
            // beforeStart can fail before business enters its finally; release UUID before host repair.
            clear();
            if (created && physicalDone === undefined)
              throw new ConfigError("原已受理任务的物理 owner 未确认，后续输入保持阻塞。");
            await physicalDone;
            await afterSettled?.();
          },
        },
        managed,
        owner.modeAdmission,
      );
      if (owner.modeAdmission !== undefined)
        this.#trackSelectionInput(owner.modeAdmission.entry, node);
      void node.result.then(clear, clear);
      return node;
    } catch (error) {
      clear();
      throw error;
    }
  }

  async message(
    sessionId: string,
    text: string,
    options: SessionSendOptions,
    mailboxOnly = false,
    submission?: SessionSubmission,
    onAccepted?: (receipt: SessionTaskReceipt) => void,
    beforeTaskStart?: (receipt: SessionTaskReceipt) => Promise<void>,
    modeSnapshot?: SessionModeSnapshot,
  ): Promise<string> {
    return this.#message(
      this.#ready(sessionId),
      sessionId,
      text,
      options,
      mailboxOnly,
      submission,
      onAccepted,
      beforeTaskStart,
      modeSnapshot,
    );
  }

  async #message(
    entry: SessionEntry,
    sessionId: string,
    text: string,
    options: SessionSendOptions,
    mailboxOnly = false,
    submission?: SessionSubmission,
    onAccepted?: (receipt: SessionTaskReceipt) => void,
    beforeTaskStart?: (receipt: SessionTaskReceipt) => Promise<void>,
    modeSnapshot?: SessionModeSnapshot,
  ): Promise<string> {
    options = snapshotFileInput(options);
    if (
      (options.files !== undefined ||
        options.operation !== undefined ||
        options.permissionCeiling !== undefined) &&
      (mailboxOnly || submission === undefined)
    )
      throw new ConfigError("文件引用、初始化或权限上限须属于原用户提交，未受理协作或无身份输入。");
    this.#current(sessionId, entry);
    if (
      !mailboxOnly &&
      entry.session.executionOrigin !== "exec" &&
      (modeSnapshot?.entry !== entry || modeSnapshot.session !== entry.session)
    )
      throw new ConfigError("普通会话任务缺原受理模式快照，未开始执行。");
    this.#initializationAdmission(entry, options, modeSnapshot);
    this.turns.assertReady(entry);
    this.toolReads.assertSettled(entry.scout);
    await this.confirmHistory();
    this.#current(sessionId, entry);
    await appendSessionHistory(
      entry.session.historyDirectory ?? sessionsDir(),
      sessionId,
      entry,
      this.shutdown,
    );
    this.#current(sessionId, entry);
    this.#initializationAdmission(entry, options, modeSnapshot);
    try {
      return await this.turns.run(
        entry,
        (execution) =>
          this.turns.message(
            sessionId,
            text,
            options,
            entry,
            execution,
            mailboxOnly,
            submission?.kind === "parallel" ? submission : undefined,
            submission,
          ),
        mailboxOnly ? "mailbox" : "message",
        submission,
        onAccepted,
        options.permissionCeiling,
        beforeTaskStart,
        modeSnapshot,
      );
    } finally {
      text = "";
      options = {};
    }
  }
}
