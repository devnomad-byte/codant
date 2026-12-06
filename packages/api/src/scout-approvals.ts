import { AsyncLocalStorage } from "node:async_hooks";
import type { ApprovalDecision, ApprovalRequest, PermissionMode } from "@codant/core/ant";
import { BusStorageError } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";
import type { CommandRuleStore } from "@codant/core/command-rules";
import { commandRuleRecordSchema, type CommandRuleRecord } from "@codant/core/command-rules/schema";
import {
  approvalNoticeSchema,
  type ApprovalNotice,
  type ApprovalClosedNotification,
} from "./approval-notice-protocol.js";
import {
  commandRuleNoticeSchema,
  commandRuleFrameFits,
  type CommandRuleNotice,
  type RememberCommandResponse,
} from "./command-rule-protocol.js";

/** 审批通知回调（由 connection 层注入——发通知给客户端）。 */
export type ApprovalNotifier = (request: ApprovalNotice) => void;
type ApprovalClosedNotifier = (notice: ApprovalClosedNotification) => void;

interface PendingApproval {
  ownerId: string;
  taskId: string | undefined;
  expiresAt: number;
  resolve: (decision: ApprovalDecision) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
  ready: boolean;
  abortRequested: boolean;
  commandRule: ApprovalRequest["commandRule"];
  durable: { taskId: string; identity: Parameters<PheromoneBus["requestApproval"]>[1] } | undefined;
  closedNotifier: ApprovalClosedNotifier | undefined;
  requestNotificationFinished: boolean;
  closedNotification: ApprovalClosedNotification | undefined;
}

export class ScoutApprovals {
  readonly #pendingApprovals = new Map<string, PendingApproval>();
  readonly #closingSessions = new Map<
    object,
    { closing: Promise<void>; currentTaskId: () => string | undefined }
  >();
  readonly #context = new AsyncLocalStorage<string>();
  readonly #nonInteractive = new AsyncLocalStorage<boolean>();
  readonly #owners = new Map<string, ApprovalNotifier>();
  readonly #closedNotifiers = new Map<string, ApprovalClosedNotifier>();
  readonly #ruleNotifiers = new Map<string, (notice: CommandRuleNotice) => void>();
  readonly #ruleConnections = new Map<string, () => boolean>();
  readonly #ruleObservers = new Set<(revision: number) => void>();
  #closed = false;
  #permissionMode: PermissionMode = "confirm";
  #storageFailure: BusStorageError | undefined;
  constructor(
    private readonly bus?: PheromoneBus,
    private readonly onFatal?: (error: Error) => void,
    private readonly observeRequest?: (request: ApprovalRequest) => void,
    readonly commandRules?: CommandRuleStore,
  ) {}

  #failure(error: unknown): unknown {
    if (!(error instanceof BusStorageError) || this.#storageFailure)
      return this.#storageFailure ?? error;
    this.#storageFailure = error;
    this.#closed = true;
    this.#owners.clear();
    this.#closedNotifiers.clear();
    this.settlePendingApprovals();
    try {
      this.onFatal?.(error);
    } catch {
      /* Preserve the original storage failure. */
    }
    return error;
  }
  connect(
    ownerId: string,
    notifier: ApprovalNotifier,
    commandRuleNotifier?: (notice: CommandRuleNotice) => void,
    commandRulesEnabled: () => boolean = () => true,
    closedNotifier?: ApprovalClosedNotifier,
  ): void {
    if (this.#closed || this.#owners.has(ownerId)) throw new Error("Approval owner unavailable");
    this.#owners.set(ownerId, notifier);
    if (closedNotifier !== undefined) this.#closedNotifiers.set(ownerId, closedNotifier);
    if (commandRuleNotifier !== undefined) {
      this.#ruleNotifiers.set(ownerId, commandRuleNotifier);
      this.#ruleConnections.set(ownerId, commandRulesEnabled);
    }
  }

  observeCommandRules(observer: (revision: number) => void): () => void {
    this.#ruleObservers.add(observer);
    return () => this.#ruleObservers.delete(observer);
  }

  commandRulesChanged(revision: number): void {
    for (const observer of this.#ruleObservers) {
      try {
        observer(revision);
      } catch {
        /* Observation cannot undo a committed rule. */
      }
    }
  }

  run<T>(ownerId: string, operation: () => T): T {
    return this.#context.run(ownerId, operation);
  }
  runNonInteractive<T>(ownerId: string, operation: () => T): T {
    return this.#nonInteractive.run(true, () => this.run(ownerId, operation));
  }

  assertOwner(): void {
    if (this.#storageFailure !== undefined) throw this.#storageFailure;
    const ownerId = this.#context.getStore();
    if (this.#closed || ownerId === undefined || !this.#owners.has(ownerId))
      throw new Error("任务发起审批连接不可用，任务未受理；请重新连接后提交。");
  }

  /** Read-only queue control check; it cannot change the original approval or downgrade context. */
  assertInteractiveOwner(expectedOwnerId: string): void {
    this.assertOwner();
    if (this.#context.getStore() !== expectedOwnerId || this.#nonInteractive.getStore() === true)
      throw new Error("原交互审批连接不可用，未授予输入控制权。");
  }

  /** Captured only by the original interactive owner; later checks never enter another ALS. */
  captureInteractiveOwnerCheck(expectedOwnerId: string): () => void {
    this.assertInteractiveOwner(expectedOwnerId);
    const original = this.#owners.get(expectedOwnerId);
    return () => {
      if (this.#storageFailure !== undefined) throw this.#storageFailure;
      if (this.#closed || original === undefined || this.#owners.get(expectedOwnerId) !== original)
        throw new Error("原指导审批连接已失效，未采用保存的输入。");
    };
  }

  disconnect(ownerId: string): void {
    this.#owners.delete(ownerId);
    this.#closedNotifiers.delete(ownerId);
    this.#ruleNotifiers.delete(ownerId);
    this.#ruleConnections.delete(ownerId);
    for (const [id, pending] of this.#pendingApprovals) {
      if (pending.ownerId === ownerId) this.#settle(id, "abort");
    }
  }

  /** Original Session exit blocks only approvals from work still owned by that same Entry. */
  closeSessionApprovals(
    entry: object,
    closing: Promise<void>,
    currentTaskId: () => string | undefined,
  ): void {
    if (this.#closed) return;
    let original = this.#closingSessions.get(entry);
    if (original === undefined) {
      original = { closing, currentTaskId };
      this.#closingSessions.set(entry, original);
      void closing.then(
        () => {
          if (this.#closingSessions.get(entry)?.closing === closing)
            this.#closingSessions.delete(entry);
        },
        () => {
          // Retain the original failed closing Promise and its refusal gate.
        },
      );
    }
    const taskId = original.currentTaskId();
    if (taskId === undefined) return;
    for (const [id, pending] of this.#pendingApprovals) {
      if (pending.taskId === taskId) this.#settle(id, "abort");
    }
  }

  #settle(approvalId: string, decision: ApprovalDecision): boolean {
    const pending = this.#pendingApprovals.get(approvalId);
    if (pending === undefined) return false;
    if (!pending.ready && !this.#storageFailure) {
      if (decision === "abort") pending.abortRequested = true;
      return false;
    }
    this.#pendingApprovals.delete(approvalId);
    pending.cleanup();
    try {
      if (this.#storageFailure) throw this.#storageFailure;
      if (pending.durable && this.bus) {
        const { taskId, identity } = pending.durable;
        try {
          this.bus.decideApproval(taskId, { ...identity, decision });
        } catch (error) {
          if (!(error instanceof BusStorageError) && decision !== "abort")
            this.bus.decideApproval(taskId, { ...identity, decision: "abort" });
          throw error;
        }
      }
      if (this.#storageFailure) throw this.#storageFailure;
      pending.resolve(decision);
      pending.closedNotification = { approvalId, status: "settled", decision };
      this.#notifyClosed(pending);
      return true;
    } catch (error) {
      pending.reject(this.#failure(error));
      pending.closedNotification = { approvalId, status: "unconfirmed" };
      this.#notifyClosed(pending);
      return false;
    }
  }

  #notifyClosed(pending: PendingApproval): void {
    if (!pending.requestNotificationFinished || pending.closedNotification === undefined) return;
    const notice = pending.closedNotification;
    pending.closedNotification = undefined;
    try {
      pending.closedNotifier?.(notice);
    } catch {
      /* Observation cannot replace the original decision, failure or cleanup. */
    }
  }

  get permissionMode(): PermissionMode {
    return this.#permissionMode;
  }

  setPermissionMode(mode: string): void {
    if (mode === "plan" || mode === "confirm" || mode === "auto" || mode === "full") {
      this.#permissionMode = mode;
    }
  }

  /** 审批处理（WorkerAnt 的 approvalHandler）：发通知+挂起等待 respond。 */
  requestApproval = (request: ApprovalRequest): Promise<ApprovalDecision> => {
    if (this.#storageFailure) return Promise.reject(this.#storageFailure);
    const taskId = request.execution?.taskId ?? request.taskId;
    if (
      taskId !== undefined &&
      [...this.#closingSessions.values()].some((entry) => entry.currentTaskId() === taskId)
    )
      return Promise.resolve("abort");
    const signal = request.execution?.signal ?? request.signal;
    const ownerId = this.#context.getStore();
    const notifier = ownerId === undefined ? undefined : this.#owners.get(ownerId);
    if (
      this.#closed ||
      ownerId === undefined ||
      notifier === undefined ||
      signal?.aborted === true ||
      (request.execution !== undefined && this.bus === undefined) ||
      this.#pendingApprovals.has(request.approvalId)
    )
      return Promise.resolve("abort");
    if (
      this.#closed ||
      !this.#owners.has(ownerId) ||
      Boolean(signal?.aborted) ||
      this.#pendingApprovals.has(request.approvalId)
    )
      return Promise.resolve("abort");
    const execution = request.execution;
    const durable =
      execution === undefined
        ? undefined
        : {
            taskId: execution.taskId,
            identity: {
              actionId: execution.actionId,
              agentId: execution.agentId,
              generation: execution.generation,
              fingerprint: execution.fingerprint,
              approvalId: request.approvalId,
              ownerId,
            },
          };
    if (durable && execution?.grantId && this.bus) {
      try {
        this.bus.recordSessionGrant(durable.taskId, {
          ...durable.identity,
          grantId: execution.grantId,
        });
        return Promise.resolve(
          this.#owners.has(ownerId) && !signal?.aborted ? "approved_for_session" : "abort",
        );
      } catch (error) {
        return Promise.reject(this.#failure(error));
      }
    }
    return new Promise<ApprovalDecision>((resolve, reject) => {
      // 120s 超时自动 Abort
      const timer = setTimeout(() => this.#settle(request.approvalId, "abort"), 120_000);
      const abort = () => {
        this.#settle(request.approvalId, "abort");
      };
      const pending: PendingApproval = {
        ownerId,
        taskId,
        expiresAt: Date.now() + 120_000,
        resolve,
        reject,
        ready: false,
        abortRequested: false,
        durable,
        commandRule: undefined,
        closedNotifier: this.#closedNotifiers.get(ownerId),
        requestNotificationFinished: false,
        closedNotification: undefined,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        },
      };
      this.#pendingApprovals.set(request.approvalId, pending);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (durable && this.bus) this.bus.requestApproval(durable.taskId, durable.identity);
      } catch (error) {
        this.#pendingApprovals.delete(request.approvalId);
        pending.cleanup();
        reject(this.#failure(error));
        return;
      }
      pending.ready = true;
      if (pending.abortRequested || this.#closed || !this.#owners.has(ownerId) || signal?.aborted) {
        this.#settle(request.approvalId, "abort");
        return;
      }
      try {
        if (this.#nonInteractive.getStore() === true) this.#settle(request.approvalId, "denied");
        const notice = approvalNoticeSchema.parse({
          approvalId: request.approvalId,
          tool: request.tool,
          path: request.path,
          ...(request.preview === undefined ? {} : { preview: request.preview }),
          ...(execution === undefined
            ? {}
            : {
                executionIdentity: {
                  taskId: execution.taskId,
                  actionId: execution.actionId,
                  agentId: execution.agentId,
                  generation: execution.generation,
                },
              }),
        });
        try {
          notifier(notice);
        } finally {
          // A synchronous decision (including non-interactive denial) must follow its request.
          pending.requestNotificationFinished = true;
          this.#notifyClosed(pending);
        }
        const candidate = request.commandRule;
        const ruleNotifier = this.#ruleNotifiers.get(ownerId);
        if (
          candidate !== undefined &&
          ruleNotifier !== undefined &&
          this.commandRules !== undefined &&
          durable !== undefined &&
          this.#nonInteractive.getStore() !== true &&
          this.#ruleConnections.get(ownerId)?.() === true &&
          this.#pendingApprovals.get(request.approvalId) === pending
        ) {
          let notice: CommandRuleNotice;
          try {
            const identity = durable.identity;
            if (
              request.tool !== "bash" ||
              request.path !== candidate.scope.command ||
              candidate.taskId !== durable.taskId ||
              candidate.actionId !== identity.actionId ||
              candidate.agentId !== identity.agentId ||
              candidate.generation !== identity.generation ||
              candidate.fingerprint !== identity.fingerprint
            )
              throw new Error("原命令候选身份不一致");
            candidate.assertCurrent();
            this.commandRules.assertScope(candidate.scope);
            // Validate the full durable record before offering it. Max-width counters reserve
            // the exact store format; this value is never written or returned as a receipt.
            commandRuleRecordSchema.parse({
              version: 1,
              ruleId: candidate.candidateId,
              operationId: candidate.candidateId,
              revision: Number.MAX_SAFE_INTEGER,
              createdAt: Number.MAX_SAFE_INTEGER,
              scope: candidate.scope,
              source: {
                approvalId: request.approvalId,
                ownerId,
                taskId: candidate.taskId,
                actionId: candidate.actionId,
                agentId: candidate.agentId,
                generation: candidate.generation,
                fingerprint: candidate.fingerprint,
              },
            });
            notice = commandRuleNoticeSchema.parse({
              approvalId: request.approvalId,
              available: true,
              candidateId: candidate.candidateId,
              scope: candidate.scope,
            });
            if (
              !commandRuleFrameFits({
                jsonrpc: "2.0",
                method: "approval/commandRule",
                params: notice,
              })
            )
              throw new Error("完整命令候选超过帧预算");
            pending.commandRule = candidate;
          } catch {
            notice = {
              approvalId: request.approvalId,
              available: false,
              reason: "此命令的完整范围暂不能安全保存或超过管理消息上限；仍可选择原本次审批。",
            };
          }
          ruleNotifier(notice);
        }
        // Only the original owner observes an accepted request; observation cannot decide it.
        try {
          this.observeRequest?.(request);
        } catch {
          /* Preserve the original approval wait. */
        }
      } catch (error) {
        if (error instanceof BusStorageError) this.#failure(error);
        this.#settle(request.approvalId, "abort");
      }
    });
  };

  /** connection 层调用：client 发回决策。 */
  resolveApproval = (approvalId: string, decision: string, ownerId: string): boolean => {
    const resolver = this.#pendingApprovals.get(approvalId);
    if (resolver === undefined || resolver.ownerId !== ownerId || !this.#owners.has(ownerId))
      return false;
    if (Date.now() >= resolver.expiresAt) {
      this.#settle(approvalId, "abort");
      return false;
    }
    if (
      decision === "approved" ||
      decision === "approved_for_session" ||
      decision === "denied" ||
      decision === "abort"
    ) {
      return this.#settle(approvalId, decision);
    } else {
      return false;
    }
  };

  /** Only the original pending command may create a rule. No wire command/path is trusted. */
  rememberCommand(
    approvalId: string,
    candidateId: string,
    ownerId: string,
  ): RememberCommandResponse {
    this.assertInteractiveOwner(ownerId);
    const store = this.commandRules;
    if (store === undefined || this.#ruleConnections.get(ownerId)?.() !== true)
      throw new Error("当前连接未协商持久命令授权。");
    const previous = store.getOperation(candidateId);
    if (previous !== undefined) {
      if (
        !("scope" in previous) ||
        previous.source.ownerId !== ownerId ||
        previous.source.approvalId !== approvalId
      )
        throw new Error("原持久授权操作身份不匹配。");
      return { saved: true, rule: previous, approval: this.#savedApproval(previous) };
    }
    const pending = this.#pendingApprovals.get(approvalId);
    const candidate = pending?.commandRule;
    if (
      pending === undefined ||
      !pending.ready ||
      pending.ownerId !== ownerId ||
      candidate === undefined ||
      candidate.candidateId !== candidateId
    )
      throw new Error("原命令审批候选已失效，未保存规则。");
    if (Date.now() >= pending.expiresAt) {
      this.#settle(approvalId, "abort");
      throw new Error("原命令审批已过期，未保存规则。");
    }
    candidate.assertCurrent();
    const rule = store.grant({
      operationId: candidateId,
      scope: candidate.scope,
      source: {
        approvalId,
        ownerId,
        taskId: candidate.taskId,
        actionId: candidate.actionId,
        agentId: candidate.agentId,
        generation: candidate.generation,
        fingerprint: candidate.fingerprint,
      },
    });
    let approved = false;
    try {
      candidate.onSaved(rule);
      approved = this.#settle(approvalId, "approved");
    } catch {
      this.#settle(approvalId, "abort");
    }
    // Publish only after the original approval attempt; observers never run between commit and it.
    this.commandRulesChanged(rule.revision);
    return { saved: true, rule, approval: approved ? "approved" : this.#savedApproval(rule) };
  }

  #savedApproval(rule: CommandRuleRecord): RememberCommandResponse["approval"] {
    try {
      const control = this.bus?.executionControl(rule.source.taskId);
      const approval = control?.approval;
      if (approval?.approvalId === rule.source.approvalId)
        return approval.state === "decided" && approval.decision === "approved"
          ? "approved"
          : "notApproved";
      for (const fact of [control?.activeAction, control?.receipt]) {
        if (fact?.actionId === rule.source.actionId && fact.policySource?.ruleId === rule.ruleId)
          return "approved";
      }
    } catch {
      /* An unavailable bus cannot certify the original approval outcome. */
    }
    return "unknown";
  }

  /** Runtime shutdown settles all pending approvals; individual disconnects are scoped above. */
  settlePendingApprovals(): number {
    const pending = [...this.#pendingApprovals.keys()];
    for (const id of pending) this.#settle(id, "abort");
    return pending.length;
  }

  stop(): void {
    this.#closed = true;
    this.#owners.clear();
    this.#closedNotifiers.clear();
    this.#ruleNotifiers.clear();
    this.#ruleConnections.clear();
    this.#ruleObservers.clear();
    this.settlePendingApprovals();
    this.#closingSessions.clear();
    this.#context.disable();
    this.#nonInteractive.disable();
  }
}
