import { BusStorageError } from "../bus/command-draft.js";
import { taskPermissionCeilingSchema } from "../bus/task-permission-ceiling.js";
import type { PermissionMode } from "./permission.js";
import { constrainPermissionMode } from "./permission.js";
import { MemoryAntibodyBindingError } from "../memory/antibody-source.js";
import { ConfigError } from "../model/types.js";
import type { CapacityForegroundTicket } from "../model/capacity-admission.js";
import { beginSessionHistoryIdentity } from "./session-history-identity.js";
import { ExecutionLease } from "./execution-lease.js";
import { ExecArtifactVerification } from "./exec-artifact-check.js";
import { captureWriteRoot } from "./write-domain.js";
import type { WriteRoot } from "./write-domain.js";
import type {
  ScoutSession,
  SessionEntry,
  SessionHeadlessUnverifiedReason,
  SessionManagerDeps,
} from "./session-types.js";
import type { SessionModeSnapshot } from "./session-operation-admission.js";
import type { SessionCompaction } from "./session-compaction.js";
import { ImageFiles } from "./image-files.js";
import type { ToolReadOwner } from "./tool-read.js";
import { hasPendingSessionFileInput } from "./session-file-history.js";
import { recordSessionUserFiles } from "./session-user-file-input.js";
import type { SessionSubmission } from "../bus/session-submission.js";
import { SessionTaskAlreadyAccepted, sessionTaskReceipt } from "./session-submissions.js";
import type { SessionTaskReceipt } from "./session-submissions.js";
import { runSessionMessage } from "./session-message.js";
import type { SessionMessageInput } from "./session-message.js";
import { SessionGuidanceChannel } from "./session-guidance.js";
import { SessionGuidanceHistory, hasPendingSessionGuidance } from "./session-guidance-history.js";
import type { SessionGuidanceStatus } from "./session-guidance.js";
import type {
  SessionActivity,
  SessionActivityIdentity,
  SessionActivityInterruption,
} from "./session-activity.js";

const HEADLESS_UNVERIFIED_REASON = Object.freeze({
  unknown_effects: "至少一个动作的结果未确认，请先查看原任务，勿重发。",
  failed_effects: "至少一个动作失败。",
  approval_denied: "至少一个动作未获批准。",
  patch_rejected_before_dispatch: "至少一个补丁语法校验未通过，相关文件动作未派发。",
  unclassified_calls: "至少一个工具调用的影响未能确认。",
  workspace_drift: "部分工作区文件与本次写入归档不一致。当前文件已保留，请先查看原任务成果。",
  trusted_check_coverage_missing:
    "所选检查未覆盖本次任务的全部可归因文件成果，或本次未形成文件成果。",
  trusted_evidence_missing: "未取得与原任务和成果版本匹配的可信验收凭据。",
} satisfies Record<SessionHeadlessUnverifiedReason, string>);

interface OwnedTurn {
  entry: SessionEntry;
  readonly session: ScoutSession;
  kind: SessionActivity["kind"];
  /** Runtime-only execution restriction; never confers an input or TaskCard authorization. */
  readonly modeSnapshot?: SessionModeSnapshot;
  readonly executionMode?: PermissionMode;
  controller: AbortController;
  identity: { agentId: string; generation?: number };
  execution?: ExecutionLease;
  sourceRoot?: WriteRoot;
  returned: boolean;
  guidance?: SessionGuidanceChannel;
  onAbort: () => void;
  failure?: unknown;
  finalize?: () => void;
  foreground?: CapacityForegroundTicket;
  done: Promise<{ agentId: string; generation?: number }>;
  finish: (receipt: { agentId: string; generation?: number }) => void;
}

function withTurnFailure(
  primary: unknown,
  failure: unknown,
  additional: unknown,
  message: string,
): unknown {
  const seen = new Set<unknown>();
  const pending = [failure];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === additional)
      return primary instanceof BusStorageError && !(failure instanceof BusStorageError)
        ? new BusStorageError(new AggregateError([primary, failure], message, { cause: primary }))
        : failure;
    if (seen.has(current)) continue;
    seen.add(current);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
    if (current instanceof AggregateError) for (const error of current.errors) pending.push(error);
  }
  const combined = new AggregateError(
    [failure, additional],
    `${String(failure)}；${message}：${String(additional)}`,
    { cause: primary },
  );
  return primary instanceof BusStorageError ? new BusStorageError(combined) : combined;
}

/** A turn's physical completion is independent of registry presence and queued later turns. */
export class SessionTurnSupervisor {
  readonly guidanceHistory: SessionGuidanceHistory;
  readonly #turns = new Map<string, OwnedTurn>();
  #failure: BusStorageError | undefined;

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | "bus"
      | "modelClient"
      | "budgetOwner"
      | "registry"
      | "onMemoryTaskStarted"
      | "onTaskCancel"
      | "writeScope"
      | "createSink"
      | "beforeTaskComplete"
      | "beforeHeadlessComplete"
      | "onTaskFailure"
      | "assertTaskResources"
      | "assertParallelSubmission"
      | "getMode"
      | "createGuidanceConsumer"
      | "drainGuidanceResources"
    >,
    private readonly shutdown: AbortSignal,
    private readonly onFatal: (error: BusStorageError) => void,
    private readonly settleHistory: (entry: SessionEntry) => Promise<void>,
    private readonly assertResources: (entry: SessionEntry) => void,
    private readonly onChanged: (entry: SessionEntry) => void,
    private readonly compaction: SessionCompaction,
    private readonly rethrowStorageFailure: (error: unknown) => undefined,
    private readonly imageFiles: ImageFiles = new ImageFiles(),
    private readonly toolReads?: ToolReadOwner,
  ) {
    this.guidanceHistory = new SessionGuidanceHistory((source) => {
      const turn = this.#turns.get(source.activity.taskId);
      if (
        turn === undefined ||
        this.toolReads === undefined ||
        turn.entry.session.id !== source.activity.sessionId ||
        turn.identity.agentId !== source.activity.agentId ||
        turn.identity.generation !== source.activity.generation ||
        turn.execution === undefined ||
        turn.guidance?.status().guidanceOpen !== true
      )
        throw new ConfigError("指导缺原开放Task、执行或附件owner");
      this.#assertSource(source.activity.taskId, turn);
      turn.guidance.assertConsuming();
      const captured = this.captureTask(source.activity.taskId);
      if (captured === undefined) throw new ConfigError("原指导Task已退场");
      return {
        entry: turn.entry,
        context: {
          turn: captured,
          execution: turn.execution,
          readOwner: this.toolReads,
          scope: turn.entry.scout,
        },
      };
    }, imageFiles);
  }

  #storage(error: unknown): void {
    if (!(error instanceof BusStorageError) || this.#failure) return;
    this.#failure = error;
    this.onFatal(error);
  }

  get hasActiveWork(): boolean {
    return this.#turns.size > 0;
  }

  hasEntry(entry: SessionEntry | undefined): boolean {
    return [...this.#turns.values()].some((turn) => turn.entry === entry);
  }

  /** The exact physical turn owner supplies this limit until descendants and IO settle. */
  executionMode(taskId: string, entry: SessionEntry): PermissionMode | undefined {
    const turn = this.#turns.get(taskId);
    if (turn === undefined || turn.entry !== entry || turn.session !== entry.session)
      throw new ConfigError("原任务执行模式 owner 未确认，不能继承其它现场权限。");
    if (turn.kind !== "mailbox" && entry.session.executionOrigin !== "exec") {
      if (
        turn.executionMode === undefined ||
        turn.modeSnapshot?.entry !== entry ||
        turn.modeSnapshot.session !== entry.session
      )
        throw new ConfigError("原普通任务执行模式快照未确认。");
    }
    return turn.executionMode;
  }

  completionFor(sessionId: string): Promise<unknown> | undefined {
    return [...this.#turns.values()].find((turn) => turn.entry.session.id === sessionId)?.done;
  }

  activity(entry: SessionEntry): SessionActivity | undefined {
    const found = [...this.#turns].find(([, turn]) => turn.entry === entry);
    if (found === undefined) return undefined;
    const [taskId, turn] = found;
    const generation = turn.identity.generation;
    const same =
      entry.turnController === turn.controller &&
      entry.session.taskId === taskId &&
      entry.scout.id === turn.identity.agentId &&
      entry.session.generation === generation &&
      entry.execution === turn.execution;
    const ready = same && generation !== undefined && turn.execution !== undefined;
    return Object.freeze({
      sessionId: entry.session.id,
      kind: turn.kind,
      origin: entry.session.executionOrigin === "exec" ? "exec" : "session",
      phase: !same
        ? "unavailable"
        : turn.returned
          ? "settling"
          : turn.controller.signal.aborted
            ? "stopping"
            : ready
              ? "running"
              : "preparing",
      ...(ready
        ? {
            identity: Object.freeze({
              sessionId: entry.session.id,
              taskId,
              agentId: turn.identity.agentId,
              generation,
            }),
          }
        : {}),
    });
  }

  guidanceStatus(entry: SessionEntry): SessionGuidanceStatus {
    const activity = this.activity(entry);
    if (activity?.phase !== "running" || activity.identity === undefined)
      return { guidanceOpen: false, reason: "当前没有可指导的运行中任务" };
    return (
      this.#turns.get(activity.identity.taskId)?.guidance?.status() ?? {
        guidanceOpen: false,
        reason: "原任务未装配指导消费者或不支持指导",
      }
    );
  }

  #guidance(entry: SessionEntry, execution: ExecutionLease): SessionGuidanceChannel | undefined {
    const create = this.deps.createGuidanceConsumer;
    if (create === undefined || entry.scout.supportsGuidance !== true) return undefined;
    const turn = this.#turns.get(execution.taskId);
    if (turn?.entry !== entry || turn.execution !== execution || turn.guidance !== undefined)
      throw new ConfigError("指导消费者缺原任务唯一 owner");
    if (turn.kind !== "message" || entry.session.executionOrigin === "exec") return undefined;
    this.#assertSource(execution.taskId, turn);
    const identity = Object.freeze({
      sessionId: entry.session.id,
      taskId: execution.taskId,
      agentId: turn.identity.agentId,
      generation: turn.identity.generation as number,
    });
    return (turn.guidance = new SessionGuidanceChannel(
      create(identity),
      () => this.#assertSource(identity.taskId, turn),
      () => this.onChanged(entry),
    ));
  }

  interruptExpected(
    entry: SessionEntry,
    expected: SessionActivityIdentity,
  ): SessionActivityInterruption {
    const activity = this.activity(entry);
    const identity = activity?.identity;
    if (
      activity?.phase !== "running" ||
      identity === undefined ||
      identity.sessionId !== expected.sessionId ||
      identity.taskId !== expected.taskId ||
      identity.agentId !== expected.agentId ||
      identity.generation !== expected.generation
    )
      throw new ConfigError("目标轮次已变化或不可中断，请查询原输入；未中断其它轮次。");
    const turn = this.#turns.get(identity.taskId);
    if (turn?.execution === undefined) throw new ConfigError("目标轮次没有有效执行所有者。");
    turn.execution.assertFor(this.deps.bus, identity.taskId, identity.agentId, identity.generation);
    const done = this.interruptTask(identity.taskId, "用户定向中断会话轮次");
    if (done !== turn.done) throw new ConfigError("原轮次中断未确认，请查询原任务。");
    this.deps.onTaskCancel?.(identity.taskId, "用户定向中断会话轮次");
    return Object.freeze({ identity, done });
  }

  assertReady(entry: SessionEntry): void {
    if (this.hasEntry(entry)) throw new ConfigError("原会话轮次尚未收束，请勿重发任务。");
  }

  stop(): void {
    for (const turn of this.#turns.values()) turn.controller.abort(this.shutdown.reason);
  }

  captureTask(taskId: string):
    | (Readonly<Pick<OwnedTurn, "controller" | "done" | "identity" | "returned">> & {
        readonly execution: ExecutionLease | undefined;
        readonly workspaceRoot: string;
        readonly sourceExecutionRoot: string | undefined;
        readonly sourceKind: "session" | "exec";
        readonly assertSourceCurrent: () => void;
      })
    | undefined {
    const turn = this.#turns.get(taskId);
    return turn === undefined
      ? undefined
      : {
          controller: turn.controller,
          done: turn.done,
          identity: { ...turn.identity },
          execution: turn.execution,
          returned: turn.returned,
          workspaceRoot: turn.entry.session.workspaceRoot,
          sourceExecutionRoot: turn.sourceRoot?.path,
          sourceKind: turn.entry.session.executionOrigin === "exec" ? "exec" : "session",
          assertSourceCurrent: () => this.#assertSource(taskId, turn),
        };
  }

  /** Only the original live turn and actual Session entry can supply an ordinary parent's cwd. */
  #assertSource(taskId: string, turn: OwnedTurn): void {
    const execution = turn.execution,
      identity = turn.identity,
      entry = turn.entry,
      root = turn.sourceRoot;
    if (
      this.#turns.get(taskId) !== turn ||
      turn.returned ||
      execution === undefined ||
      root === undefined ||
      identity.generation === undefined ||
      entry.execution !== execution ||
      entry.turnController !== turn.controller ||
      entry.session.taskId !== taskId ||
      entry.session.generation !== identity.generation ||
      entry.scout.id !== identity.agentId
    )
      throw new ConfigError("原会话父执行现场已变化，不能捕获子任务来源");
    execution.assertFor(this.deps.bus, taskId, identity.agentId, identity.generation);
    const current = captureWriteRoot(entry.session.workspaceRoot);
    if (current.path !== root.path || current.key !== root.key || current.entity !== root.entity)
      throw new ConfigError("原会话父工作目录真实实体已变化");
  }

  interrupt(entry: SessionEntry): { ok: boolean; status?: string; reason?: string } {
    this.shutdown.throwIfAborted();
    const controller = entry.turnController;
    if (controller === undefined) return { ok: false, reason: "当前没有进行中的轮次" };
    if (entry.session.taskId !== undefined) {
      if (this.interruptTask(entry.session.taskId, "用户中断会话轮次") === undefined)
        return { ok: false, reason: "当前轮次没有执行所有者" };
      this.deps.onTaskCancel?.(entry.session.taskId, "用户中断会话轮次");
    } else controller.abort();
    return { ok: true, status: "interrupted" };
  }

  settleReturned(entry?: SessionEntry): unknown[] {
    const failures: unknown[] = [];
    for (const [taskId, turn] of [...this.#turns]) {
      if (!turn.returned || (entry !== undefined && turn.entry !== entry)) continue;
      try {
        this.#settle(taskId, turn);
      } catch (error) {
        this.#storage(error);
        failures.push(error);
      }
    }
    return failures;
  }

  async #retryCompactionClose(taskId: string, turn: OwnedTurn): Promise<void> {
    try {
      await this.compaction.confirmReadClosesFor(turn.entry);
      if (!this.#failure && !this.shutdown.aborted) this.#settle(taskId, turn);
    } catch (error) {
      // Keep the original failure and physical owner for explicit recovery or shutdown.
      const primary = turn.failure ?? error;
      turn.failure = withTurnFailure(primary, primary, error, "原近期文件关闭重试未确认");
      this.#storage(error);
    }
  }

  /** Explicit drain after original history/read/image resources have been revisited. */
  async recoverReturned(): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const [taskId, turn] of [...this.#turns]) {
      if (!turn.returned) continue;
      try {
        await turn.guidance?.retryClose();
        this.#settle(taskId, turn);
      } catch (error) {
        this.#storage(error);
        failures.push(error);
      }
    }
    await this.deps.drainGuidanceResources?.();
    return failures;
  }

  #checkResources(taskId: string, turn: OwnedTurn): void {
    if (hasPendingSessionGuidance(turn.entry))
      throw new ConfigError("原指导历史采用或资源仍未确认");
    turn.guidance?.assertSettled();
    const entry = turn.entry;
    if (
      hasPendingSessionFileInput(entry) ||
      entry.pendingHistory !== undefined ||
      entry.historyWriter?.hasUnconfirmedWork ||
      (entry.pendingCompaction !== undefined && !entry.pendingCompaction.applied)
    )
      throw new ConfigError("原会话保存尚未确认，物理资源未收束。");
    this.assertResources(turn.entry);
    const control = this.deps.bus.executionSnapshot(taskId).execution;
    const { agentId, generation } = turn.identity;
    if (
      generation !== undefined &&
      ((control?.activeAction?.agentId === agentId &&
        control.activeAction.generation === generation) ||
        (control?.receipt?.outcome === "unknown" &&
          control.receipt.agentId === agentId &&
          control.receipt.generation === generation))
    )
      throw new ConfigError("原会话执行动作尚未确认，物理资源未收束。");
    if (this.deps.assertTaskResources !== undefined) this.deps.assertTaskResources(taskId);
    else if (this.deps.bus.state(taskId).tasks.length > 1)
      throw new ConfigError("后代物理监督未装配，不能确认会话父资源收束。");
  }

  #settle(taskId: string, turn: OwnedTurn): void {
    if (!turn.returned || this.#turns.get(taskId) !== turn) return;
    this.#checkResources(taskId, turn);
    const finalize = turn.finalize;
    delete turn.finalize;
    finalize?.();
    turn.execution?.close();
    this.deps.budgetOwner?.unload(taskId);
    const entry = turn.entry;
    if (entry.turnController === turn.controller) {
      if (
        !this.shutdown.aborted &&
        entry.antId !== undefined &&
        this.deps.registry?.get(entry.antId)?.abortController === turn.controller
      ) {
        this.deps.registry.setStatus(
          entry.antId,
          turn.controller.signal.aborted
            ? "interrupted"
            : turn.failure !== undefined
              ? "failed"
              : "completed",
        );
        if (this.deps.registry.get(entry.antId)?.abortController === turn.controller)
          this.deps.registry.setDetail(entry.antId, "空闲");
      }
      this.deps.writeScope?.release(taskId);
      delete entry.execution;
      delete entry.turnController;
      delete entry.session.taskId;
      delete entry.session.submissionId;
      delete entry.session.generation;
    }
    turn.foreground?.release();
    this.#turns.delete(taskId);
    turn.controller.signal.removeEventListener("abort", turn.onAbort);
    turn.finish({ ...turn.identity });
    this.onChanged(entry);
  }

  interruptTask(taskId: string, reason: string): OwnedTurn["done"] | undefined {
    const turn = this.#turns.get(taskId);
    if (!turn) return undefined;
    try {
      this.deps.bus.requestCancel(taskId, reason);
    } catch (error) {
      this.#storage(error);
      throw error;
    }
    turn.controller.abort(new Error(reason));
    return turn.done;
  }

  async message(...args: SessionMessageInput): Promise<string> {
    return runSessionMessage(
      {
        deps: this.deps,
        compaction: this.compaction,
        shutdown: this.shutdown,
        imageFiles: this.imageFiles,
        toolReads: this.toolReads,
        captureTask: (taskId) => this.captureTask(taskId),
        executionMode: (entry, execution) =>
          constrainPermissionMode(
            entry.permissionMode,
            this.executionMode(execution.taskId, entry),
          ),
        guidance: (entry, execution) => this.#guidance(entry, execution),
        recordUserFiles: (entry, user, directory, context) =>
          recordSessionUserFiles(entry, user, directory, context).then(
            (result) => result.userRecordId,
          ),
        rethrowStorageFailure: this.rethrowStorageFailure,
      },
      ...args,
    );
  }

  async run(
    entry: SessionEntry,
    operation: (execution: ExecutionLease) => Promise<string>,
    kind: "message" | "compact" | "mailbox" = "message",
    submission?: SessionSubmission,
    onAccepted?: (receipt: SessionTaskReceipt) => void,
    requestedCeiling?: PermissionMode,
    beforeTaskStart?: (receipt: SessionTaskReceipt) => Promise<void>,
    modeSnapshot?: SessionModeSnapshot,
  ): Promise<string> {
    const permissionCeiling =
      kind === "mailbox"
        ? "plan"
        : requestedCeiling === undefined
          ? undefined
          : taskPermissionCeilingSchema.parse(requestedCeiling);
    if (
      kind !== "mailbox" &&
      entry.session.executionOrigin !== "exec" &&
      (modeSnapshot?.entry !== entry || modeSnapshot.session !== entry.session)
    )
      throw new ConfigError("普通会话任务缺原受理模式快照，未创建任务。");
    this.assertReady(entry);
    const agentId = entry.scout.id;
    if (entry.antId !== undefined) this.deps.registry?.resetAbort(entry.antId);
    const controller =
      (entry.antId !== undefined
        ? this.deps.registry?.get(entry.antId)?.abortController
        : undefined) ?? new AbortController();
    entry.turnController = controller;
    const signal = AbortSignal.any([controller.signal, this.shutdown]);
    let taskId: string | undefined,
      generation: number | undefined,
      execution: ExecutionLease | undefined,
      owned: OwnedTurn | undefined,
      foreground: CapacityForegroundTicket | undefined;
    let operationStarted = false;
    let closeHistoryIdentity: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (kind !== "mailbox") foreground = this.deps.modelClient.beginForeground();
      if (submission?.kind === "parallel") {
        if (this.deps.assertParallelSubmission === undefined)
          throw new ConfigError("宿主未装配并行提交门，未受理并行任务。");
        this.deps.assertParallelSubmission();
      }
      const input = {
        title: `会话 ${entry.session.id} 的${kind === "compact" ? "上下文压缩" : "轮次"}`,
        acceptance:
          kind === "compact"
            ? "确认原上下文压缩采用及后置结果"
            : kind === "mailbox"
              ? "处理已受理协作数据并保存回答；协作消息不构成用户授权"
              : "完成本轮回答并保存会话历史",
        ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
      };
      const accepted =
        submission === undefined
          ? { task: this.deps.bus.submit(input), created: true }
          : this.deps.bus.acceptSessionSubmission({ ...input, sessionSubmission: submission });
      if (!accepted.created && submission !== undefined)
        throw new SessionTaskAlreadyAccepted(sessionTaskReceipt(submission, accepted.task));
      taskId = accepted.task.id;
      foreground?.attach(taskId);
      entry.rootTaskIds.add(taskId);
      if (this.#turns.has(taskId)) throw new Error(`Turn '${taskId}' already has an owner`);
      let finish!: OwnedTurn["finish"];
      const done = new Promise<{ agentId: string; generation?: number }>((resolve) => {
        finish = resolve;
      });
      owned = {
        entry,
        session: entry.session,
        kind,
        ...(modeSnapshot === undefined
          ? {}
          : {
              modeSnapshot,
              executionMode: constrainPermissionMode(
                constrainPermissionMode(modeSnapshot.mode, entry.permissionMode),
                permissionCeiling,
              ),
            }),
        controller,
        done,
        finish,
        identity: { agentId },
        returned: false,
        ...(foreground === undefined ? {} : { foreground }),
        onAbort: () => {
          owned?.guidance?.seal("cancelled");
          this.onChanged(entry);
        },
      };
      this.#turns.set(taskId, owned);
      foreground = undefined;
      entry.session.taskId = taskId;
      if (submission === undefined) delete entry.session.submissionId;
      else entry.session.submissionId = submission.submissionId;
      if (entry.session.executionOrigin === "exec") delete entry.headlessResult;
      controller.signal.addEventListener("abort", owned.onAbort, { once: true });
      this.onChanged(entry);
      if (submission !== undefined) {
        try {
          onAccepted?.(sessionTaskReceipt(submission, accepted.task));
        } catch {
          /* A receipt observer cannot cancel this committed, original owner. */
        }
      }
      signal.throwIfAborted();
      this.deps.budgetOwner?.initialize(taskId);
      signal.throwIfAborted();
      generation = this.deps.bus.claim(taskId, agentId).generation;
      owned.identity.generation = generation;
      entry.session.generation = generation;
      signal.throwIfAborted();
      execution = new ExecutionLease({
        bus: this.deps.bus,
        taskId,
        agentId,
        generation,
        signal,
        onFatal: (error) => this.#storage(error),
      });
      entry.execution = execution;
      owned.execution = execution;
      execution.signal.addEventListener("abort", () => this.onChanged(entry), { once: true });
      closeHistoryIdentity = beginSessionHistoryIdentity(entry, execution);
      owned.sourceRoot = captureWriteRoot(entry.session.workspaceRoot);
      this.onChanged(entry);
      if (submission !== undefined && beforeTaskStart !== undefined) {
        execution.assertCurrent();
        await beforeTaskStart(sessionTaskReceipt(submission, accepted.task));
        execution.assertCurrent();
        this.#assertSource(taskId, owned);
      }
      try {
        if (entry.session.ephemeral !== true)
          await this.deps.onMemoryTaskStarted?.(
            taskId,
            entry.session.workspaceRoot,
            entry.session.id,
          );
      } catch (error) {
        if (error instanceof BusStorageError || error instanceof MemoryAntibodyBindingError)
          throw error;
        execution.assertCurrent();
        this.deps.bus.appendEvidence(
          taskId,
          ("抗体触发未持久确认：" + String(error)).slice(0, 1000),
        );
      }
      execution.assertCurrent();
      const planned = entry.session.artifactChecks;
      if (planned !== undefined) {
        if (submission?.submissionId !== planned.submissionId)
          throw new ConfigError("exec 检查计划不属于本次提交。");
        planned.assertCurrent(entry.session.workspaceRoot);
      }
      operationStarted = true;
      const reply = await operation(execution);
      let artifactProof: ExecArtifactVerification | undefined;
      if (entry.session.executionOrigin === "exec") {
        const captured = entry.headlessResult;
        const originalCapture =
          captured !== undefined &&
          captured.taskId === taskId &&
          captured.agentId === agentId &&
          captured.generation === generation &&
          captured.reply === reply;
        entry.headlessResult = {
          taskId,
          agentId,
          generation,
          reply,
          answerCompleted: originalCapture && captured.answerCompleted,
          ...(originalCapture && captured.reviewInput !== undefined
            ? { reviewInput: captured.reviewInput }
            : {}),
          taskValidation: "unverified",
        };
      }
      execution.assertCurrent();
      await this.deps.beforeTaskComplete?.(taskId, execution);
      if (entry.session.executionOrigin === "exec") {
        const original = entry.headlessResult;
        if (original === undefined || !original.answerCompleted)
          throw new ConfigError("回答未完整结束，原内容已保留，未形成已完成非交互结果。");
        if (this.deps.beforeHeadlessComplete === undefined)
          throw new ConfigError("非交互宿主结果门未装配，回答已保留，未提交成功。");
        const originalTaskId = taskId;
        const originalTurn = owned;
        const facts = await this.deps.beforeHeadlessComplete({
          entry,
          scout: entry.scout,
          execution,
          task: this.deps.bus.taskGet(taskId).task,
          result: { reply },
          assertWorkspaceCurrent: () => {
            this.#assertSource(originalTaskId, originalTurn);
            if (originalTurn.sourceRoot?.entity === undefined)
              throw new ConfigError("无法确认原工作区根实体，成果版本未核对。");
          },
        });
        execution.assertFor(this.deps.bus, taskId, agentId, generation);
        if (
          entry.headlessResult !== original ||
          entry.execution !== execution ||
          this.#turns.get(taskId) !== owned
        )
          throw new ConfigError("原非交互结果owner已变化，未确认其它结果。");
        if (
          typeof facts.answerCompleted !== "boolean" ||
          !["not_applicable", "unverified", "verified"].includes(facts.taskValidation)
        )
          throw new ConfigError("非交互宿主验证回执无效，回答已保留。");
        const current = this.deps.bus.taskGet(taskId);
        const verified =
          current.task.acceptanceMet &&
          current.lease?.agentId === agentId &&
          current.lease.generation === generation;
        if (planned !== undefined && facts.artifactProof instanceof ExecArtifactVerification)
          artifactProof = facts.artifactProof;
        const taskValidation =
          planned !== undefined
            ? facts.taskValidation === "verified" && artifactProof !== undefined
              ? "verified"
              : "unverified"
            : facts.taskValidation === "verified" && !verified
              ? "unverified"
              : facts.taskValidation;
        entry.headlessResult = {
          ...original,
          answerCompleted: facts.answerCompleted,
          taskValidation: "unverified",
        };
        if (!facts.answerCompleted || taskValidation === "unverified") {
          const details =
            facts.taskValidation === "unverified" && Array.isArray(facts.unverifiedReasons)
              ? [...new Set<SessionHeadlessUnverifiedReason>(facts.unverifiedReasons)]
                  .filter((reason) => Object.hasOwn(HEADLESS_UNVERIFIED_REASON, reason))
                  .map((reason) => HEADLESS_UNVERIFIED_REASON[reason])
                  .join("")
              : "";
          throw new ConfigError(`必要验收未确认：原回答与成果保留，未提交任务成功。${details}`);
        }
        if (artifactProof === undefined)
          entry.headlessResult = { ...entry.headlessResult, taskValidation };
      }
      this.#checkResources(taskId, owned);
      execution.assertCurrent();
      if (artifactProof !== undefined && planned !== undefined)
        ExecArtifactVerification.assertFor(artifactProof, execution, planned);
      this.deps.bus.complete(
        taskId,
        agentId,
        generation,
        artifactProof?.evidence ?? reply.slice(0, 4000),
      );
      if (artifactProof !== undefined && entry.headlessResult !== undefined)
        entry.headlessResult = { ...entry.headlessResult, taskValidation: "verified" };
      return reply;
    } catch (error) {
      this.#storage(error);
      const primary = this.#failure ?? execution?.failure ?? error;
      this.#storage(primary);
      let failure = withTurnFailure(primary, primary, error, "轮次原错误");
      if (signal.aborted) failure = withTurnFailure(primary, failure, signal.reason, "轮次已中断");
      if (operationStarted) {
        try {
          await this.settleHistory(entry);
        } catch (storage) {
          failure = withTurnFailure(primary, failure, storage, "已有会话历史保存未确认");
        }
      }
      if (taskId !== undefined && !this.#failure) {
        try {
          this.deps.bus.appendEvidence(
            taskId,
            JSON.stringify({
              source: "session-turn-failure",
              agentId,
              ...(generation !== undefined ? { generation } : {}),
              error: String(failure),
            }),
          );
        } catch (recordFailure) {
          this.#storage(recordFailure);
          failure = withTurnFailure(
            this.#failure ?? primary,
            failure,
            recordFailure,
            "原失败记录未确认",
          );
        }
      }
      if (
        !this.#failure &&
        taskId !== undefined &&
        execution !== undefined &&
        !execution.signal.aborted
      ) {
        try {
          await this.deps.onTaskFailure?.(taskId, execution);
        } catch (tail) {
          this.#storage(tail);
          failure = withTurnFailure(
            this.#failure ?? primary,
            failure,
            tail,
            "原会话后代关闭未确认",
          );
        }
      }
      if (owned !== undefined) owned.failure = failure;
      if (this.#failure) throw withTurnFailure(primary, failure, this.#failure, "轮次存储失败");
      const finalize = (): void => {
        if (this.#failure || taskId === undefined) return;
        try {
          // A subtree read may notify observers; read final authority afterward.
          const leaf = this.deps.bus.state(taskId).tasks.length === 1;
          const current = this.deps.bus.executionSnapshot(taskId);
          const owns =
            generation === undefined
              ? current.status === "pending" && current.lease === undefined
              : current.lease?.agentId === agentId && current.lease.generation === generation;
          const control = current.execution;
          if (owns && control?.activeAction === undefined && control?.blocked === undefined) {
            if (signal.aborted || control?.cancel !== undefined || generation === undefined) {
              // Only the original tree finisher can guard every descendant's authority.
              if (leaf) this.deps.bus.cancel(taskId, "会话轮次已中断");
            } else {
              execution?.assertCurrent();
              this.deps.bus.fail(taskId, agentId, generation, String(failure));
            }
          }
        } catch (terminalFailure) {
          this.#storage(terminalFailure);
          if (this.#failure)
            throw withTurnFailure(primary, failure, this.#failure, "轮次终态保存失败");
        }
      };
      if (owned !== undefined) owned.finalize = finalize;
      else finalize();
      throw failure;
    } finally {
      foreground?.release();
      closeHistoryIdentity?.();
      if (taskId !== undefined && owned !== undefined) {
        owned.returned = true;
        this.onChanged(entry);
        try {
          await owned.guidance?.close(signal.aborted ? "cancelled" : "failed");
          this.#settle(taskId, owned);
        } catch (error) {
          this.#storage(error);
          if (!this.#failure && !this.shutdown.aborted && this.compaction.hasUnconfirmedRead(entry))
            void this.#retryCompactionClose(taskId, owned);
          throw withTurnFailure(
            this.#failure ?? owned.failure ?? error,
            owned.failure ?? error,
            error,
            "原轮次物理收束未确认",
          );
        }
      } else {
        execution?.close();
        if (entry.turnController === controller) {
          delete entry.execution;
          delete entry.turnController;
          delete entry.session.taskId;
          delete entry.session.submissionId;
          delete entry.session.generation;
        }
      }
    }
  }
}
