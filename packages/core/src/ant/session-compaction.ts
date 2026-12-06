import { ConfigError } from "../model/types.js";
import { hookEngine } from "../hooks.js";
import type { HookEngine, HookPayload } from "../hooks.js";
import { hookExecutionFields } from "./worker-hook-payload.js";
import type { BoundModel, NeutralMessage } from "../model/types.js";
import { estimateMessage } from "../context/estimate.js";
import { runCompact, snapshotSession } from "./compact-session.js";
import { contextPressure, COMPACT_THRESHOLD_RATIO, MICROCOMPACT_RATIO } from "./context-budget.js";
import { microcompact } from "./microcompact.js";
import { CompactEmitter } from "./events.js";
import {
  appendSessionHistory,
  appendCompactionAttempt,
  envelopesOf,
  envelope,
  estimateHistoryTokens,
  messageOfEnvelope,
  toModelMessages,
} from "./history-manager.js";
import { buildPostCompactReminders, executeCompact } from "./compact-enhanced.js";
import { CompactionFileReadError } from "./worker.js";
import type { CompactBudget, CompactHook, CompactStrategy } from "./compact-enhanced.js";
import { sessionsDir } from "./session-history.js";
import type { SessionEntry, SessionManagerDeps } from "./session-types.js";
import { measureSessionContext } from "./session-context.js";
import { encodeCompactionTrace, projectCompactionTrace } from "../memory/compaction-trace.js";
import { saveModelView } from "./model-view.js";
import { readTurnInterruption } from "../context/turn-interruption.js";
import { ModelViewFiles } from "./model-view.js";
import { modelViewReferenceSchema } from "../context/model-view-schema.js";
import {
  confirmPendingCompaction,
  modelViewReferencePayload,
} from "./session-compaction-persistence.js";
import type { PendingCompaction } from "./session-compaction-persistence.js";
import { getSessionModelTarget } from "./session-model-selection.js";
import { resolveCasteAlias } from "./worker-role.js";
import { basename } from "node:path";
import { projectAuditMessage, projectPersistedMessage } from "./mcp-audit.js";
import {
  activePrivateToolMessages,
  assertNativeContinuationAvailable,
} from "../model/native-search.js";

/** A configured pre-command refusal must not become an automatic-compaction warning. */
class CompactCommandHookError extends Error {
  constructor(
    readonly event: "pre_compact" | "post_compact",
    cause: unknown,
  ) {
    super(`压缩命令钩子未确认：${String(cause)}`, { cause });
  }
}

export class SessionCompaction {
  #compactFailures = new Map<string, number>();
  readonly #failedReads = new Map<CompactionFileReadError, SessionEntry>();
  readonly #readClosures = new Map<
    CompactionFileReadError,
    Promise<CompactionFileReadError | undefined>
  >();
  #readDraining: Promise<CompactionFileReadError[]> | undefined;

  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly getEntry: (sessionId: string) => SessionEntry | undefined,
    private readonly signal: AbortSignal,
    private readonly rethrowStorageFailure: (error: unknown) => undefined,
    private readonly views: ModelViewFiles = new ModelViewFiles(),
    private readonly hooks: HookEngine = deps.hooks ?? hookEngine(),
    private readonly contextReader?: {
      readTarget(sessionId: string): Promise<{ target: { contextWindow: number } }>;
      current(entry: SessionEntry): boolean;
    },
  ) {}

  clear(): void {
    this.#compactFailures.clear();
  }

  get hasActiveWork(): boolean {
    return this.#failedReads.size > 0;
  }

  hasUnconfirmedRead(entry: SessionEntry): boolean {
    return [...this.#failedReads.values()].includes(entry);
  }

  /** Confirm only original failed closes; stopping or clearing entries cannot drop the owners. */
  drain(): Promise<CompactionFileReadError[]> {
    if (this.#readDraining) return this.#readDraining;
    const draining = (this.#readDraining = Promise.resolve().then(() => this.#drainReadCloses()));
    const settled = (): void => {
      if (this.#readDraining === draining) this.#readDraining = undefined;
    };
    void draining.then(settled, settled);
    return draining;
  }

  /** A returned turn can confirm its own original closes without awaiting another session. */
  async confirmReadClosesFor(entry: SessionEntry): Promise<void> {
    this.#assertReadCloses(await this.#drainReadCloses(entry));
  }

  async #drainReadCloses(entry?: SessionEntry): Promise<CompactionFileReadError[]> {
    const failures: CompactionFileReadError[] = [];
    // Iterate live so a global drain includes owners registered while another close is awaited.
    for (const [original, owner] of this.#failedReads) {
      if (entry !== undefined && owner !== entry) continue;
      const failure = await this.#confirmReadClose(original);
      if (failure !== undefined) failures.push(failure);
    }
    return failures;
  }

  #confirmReadClose(
    original: CompactionFileReadError,
  ): Promise<CompactionFileReadError | undefined> {
    const pending = this.#readClosures.get(original);
    if (pending !== undefined) return pending;
    const confirmClose = original.failure.confirmClose;
    if (confirmClose === undefined) return Promise.resolve(original);
    const closing = Promise.resolve()
      .then(() => confirmClose.call(original.failure))
      .then(
        () => {
          this.#failedReads.delete(original);
          return undefined;
        },
        (error: unknown) =>
          new CompactionFileReadError({
            ...original.failure,
            cause: new AggregateError(
              [original.failure.cause, error],
              `原近期文件关闭仍未确认：${String(original.failure.cause)}；${String(error)}`,
              { cause: original.failure.cause },
            ),
          }),
      )
      .finally(() => {
        this.#readClosures.delete(original);
      });
    this.#readClosures.set(original, closing);
    return closing;
  }

  #assertReadCloses(failures: CompactionFileReadError[]): void {
    const first = failures[0];
    if (first !== undefined)
      throw new CompactionFileReadError({
        ...first.failure,
        cause: new AggregateError(
          failures,
          `近期文件原关闭仍未确认，未继续压缩或模型调用：${failures.map(String).join("；")}`,
          { cause: first.failure.cause },
        ),
      });
  }

  async #confirmReadCloses(): Promise<void> {
    do {
      this.#assertReadCloses(await this.drain());
      // A coalesced drain may settle just before another session transfers its original owner.
    } while (this.#failedReads.size > 0);
  }

  #compactHooks(entry: SessionEntry): readonly CompactHook[] {
    return [
      {
        onPreCompact: (input) =>
          this.#emitCompactHook(entry, "pre_compact", {
            trigger: input.trigger,
            compact_phase: "pre",
            message_count: input.messageCount,
            token_estimate: input.tokenEstimate,
          }),
        onPostCompact: (input) =>
          this.#emitCompactHook(entry, "post_compact", {
            trigger: input.trigger,
            compact_phase: "post",
            summary_tokens: input.summaryTokens,
            original_tokens: input.originalTokens,
            compacted_tokens: input.compactedTokens,
            duration_ms: input.durationMs,
            model_used: input.modelUsed.slice(0, 256),
          }),
      },
      ...(this.deps.compactionHooks ?? []),
    ];
  }

  async #emitCompactHook(
    entry: SessionEntry,
    event: "pre_compact" | "post_compact",
    metadata: Pick<
      HookPayload,
      | "trigger"
      | "compact_phase"
      | "message_count"
      | "token_estimate"
      | "summary_tokens"
      | "original_tokens"
      | "compacted_tokens"
      | "duration_ms"
      | "model_used"
    >,
  ): Promise<void> {
    if (this.hooks.matching(event, metadata.trigger).length === 0) return;
    try {
      const execution = entry.execution,
        generation = entry.session.generation,
        scout = entry.scout;
      if (execution === undefined || generation === undefined)
        throw new ConfigError("压缩钩子缺少当前有效执行归属，命令未启动");
      const assertCurrent = (): void => {
        if (
          this.getEntry(entry.session.id) !== entry ||
          entry.scout !== scout ||
          entry.execution !== execution ||
          entry.session.generation !== generation
        )
          throw new ConfigError("压缩钩子缺少当前有效执行归属，命令未启动");
        execution.assertCurrent();
        this.signal.throwIfAborted();
      };
      assertCurrent();
      const execute = scout.executeCompactionHook;
      if (execute === undefined)
        throw new ConfigError("当前会话没有受权压缩钩子执行器，命令未启动");
      await this.hooks.emit(
        event,
        {
          ...metadata,
          ...hookExecutionFields(this.deps.bus, execution.taskId, scout.id, generation),
          hook_event_name: event,
          session_id: entry.session.id,
          cwd: entry.session.workspaceRoot,
          at: Date.now(),
        },
        (config, payload, options) =>
          execute.call(scout, execution, generation, config, payload, options, assertCurrent),
      );
      assertCurrent();
    } catch (error) {
      this.rethrowStorageFailure(error);
      throw new CompactCommandHookError(event, error);
    }
  }

  #count(entry: SessionEntry): number {
    if (entry.confirmedCompactCount !== undefined) return entry.confirmedCompactCount;
    const known = entry.legacyCompactCount ?? 0;
    try {
      return Math.max(known, this.deps.compactionAudit?.count(entry.session.id) ?? 0);
    } catch (error) {
      entry.compactionAuditWarning = `旧压缩审计计数读取未确认：${String(error)}`;
      return known;
    }
  }

  /** The raw adopted reference remains authoritative even if its SQL projection is unavailable. */
  projectAudit(entry: SessionEntry): string | undefined {
    const audit = this.deps.compactionAudit;
    if (audit === undefined) {
      delete entry.pendingCompactionAudits;
      delete entry.compactionAuditWarning;
      return undefined;
    }
    try {
      while (entry.pendingCompactionAudits?.length) {
        const reference = entry.pendingCompactionAudits[0];
        if (reference === undefined) break;
        audit.adopt(reference);
        entry.pendingCompactionAudits.shift();
      }
      delete entry.compactionAuditWarning;
    } catch (error) {
      entry.compactionAuditWarning = `压缩已采用，审计投影尚未确认：${String(error)}`;
    }
    return entry.compactionAuditWarning;
  }

  /** Live explicit confirmation completes an undelivered post; drain/cold projection never do. */
  async finishPendingPost(entry: SessionEntry): Promise<string | undefined> {
    this.signal.throwIfAborted();
    if (this.getEntry(entry.session.id) !== entry)
      throw new ConfigError("压缩后置现场归属已变化，未派发");
    const pending = entry.pendingCompaction;
    if (pending?.applied !== true)
      return (
        [this.projectAudit(entry), entry.compactionPostWarning].filter(Boolean).join("；") ||
        undefined
      );
    const result = await this.#finishAdoption(entry, pending);
    if (!this.signal.aborted && this.getEntry(entry.session.id) === entry) {
      const checkpoint = pending.reference.adoption.checkpoint;
      const notice = new CompactEmitter(
        entry.session.id,
        this.deps.createSink?.(entry.session.id),
      ).emit("compact/completed", {
        reason: checkpoint.trigger === "user-requested" ? "manual" : "auto",
        beforeMessages: checkpoint.originalMessages,
        keptMessages: checkpoint.compactedMessages,
        summaryPreview: pending.summary.slice(0, 80).replace(/\n/gu, " "),
        durationMs: checkpoint.durationMs,
        ...(result.warning !== undefined ? { error: result.warning } : {}),
      });
      if (entry.compactionPostWarning !== undefined && notice !== undefined)
        entry.compactionPostNotice = notice;
    }
    return result.warning;
  }

  async #finishAdoption(
    entry: SessionEntry,
    pending: PendingCompaction,
    project = true,
  ): Promise<{ compacted: true; warning?: string }> {
    const warnings = [project ? this.projectAudit(entry) : entry.compactionAuditWarning];
    if (pending.omittedRetainedEvidence !== undefined) {
      warnings.push(
        `当前模型视图省略了 ${pending.omittedRetainedEvidence} 条较早的宿主证据。原历史和已保存的视图仍可查阅。`,
      );
    }
    if (
      !pending.postDispatched &&
      entry.execution === undefined &&
      this.hooks.matching("post_compact", pending.reference.adoption.checkpoint.trigger).length > 0
    ) {
      entry.compactionPostWarning = "压缩已采用，配置后置待当前执行上下文确认";
      return {
        compacted: true,
        warning: [...warnings, entry.compactionPostWarning].filter(Boolean).join("；"),
      };
    }
    if (!pending.postDispatched) {
      pending.postDispatched = true; // An unknown callback outcome must never be repeated implicitly.
      delete entry.compactionPostWarning;
      try {
        entry.execution?.assertCurrent();
        this.signal.throwIfAborted();
        const checkpoint = pending.reference.adoption.checkpoint;
        for (const hook of this.#compactHooks(entry)) {
          entry.execution?.assertCurrent();
          this.signal.throwIfAborted();
          await hook.onPostCompact({
            sessionId: entry.session.id,
            trigger: checkpoint.trigger,
            summaryTokens: checkpoint.summaryTokens,
            originalTokens: checkpoint.originalTokens,
            compactedTokens: checkpoint.compactedTokens,
            durationMs: checkpoint.durationMs,
            modelUsed: checkpoint.modelUsed,
          });
          entry.execution?.assertCurrent();
          this.signal.throwIfAborted();
        }
        if (entry.session.ephemeral !== true)
          await this.deps.onCompacted?.(
            pending.summary,
            entry.session.workspaceRoot,
            pending.sourcePath,
          );
        entry.execution?.assertCurrent();
        this.signal.throwIfAborted();
        delete entry.compactionPostNotice;
      } catch (error) {
        try {
          this.rethrowStorageFailure(error);
        } catch {
          // Fatal shutdown still happens; it cannot revoke the confirmed adoption fact.
        }
        entry.compactionPostWarning = `压缩已采用，后置阶段未确认：${String(error)}`;
      }
    }
    warnings.push(entry.compactionPostWarning);
    if (entry.pendingCompaction === pending) delete entry.pendingCompaction;
    if (this.getEntry(entry.session.id) === entry) this.#compactFailures.set(entry.session.id, 0);
    const warning = warnings.filter((value) => value !== undefined).join("；");
    return { compacted: true, ...(warning.length ? { warning } : {}) };
  }

  /** DDD13 C1：上下文构成（/context 可视化数据源；全为估算，只出数字不出内容）。 */
  contextBreakdown(sessionId: string): ReturnType<typeof measureSessionContext> | undefined {
    const entry = this.getEntry(sessionId);
    if (entry === undefined) return undefined;
    const lastUsage = entry.session.lastUsage;
    const contextWindow = entry.session.contextWindow ?? lastUsage?.contextWindow ?? 128_000;
    return measureSessionContext(entry, contextWindow, this.#count(entry));
  }

  /** Read the effective destination without binding it or manufacturing a usage sample. */
  async readContextBreakdown(
    sessionId: string,
  ): Promise<ReturnType<typeof measureSessionContext> | undefined> {
    const entry = this.getEntry(sessionId);
    if (entry === undefined) return undefined;
    const session = entry.session,
      selection = entry.modelSelection;
    const assertCurrent = (): void => {
      this.signal.throwIfAborted();
      if (
        this.getEntry(sessionId) !== entry ||
        entry.session !== session ||
        entry.modelSelection !== selection ||
        this.contextReader?.current(entry) === false
      )
        throw new ConfigError("原会话或模型选择已变化，请刷新上下文。");
    };
    assertCurrent();
    let contextWindow = session.boundModel?.contextWindow;
    if (contextWindow === undefined) {
      if (this.contextReader === undefined)
        throw new ConfigError("当前模型上下文窗口读取尚不可用。");
      contextWindow = (await this.contextReader.readTarget(sessionId)).target.contextWindow;
      assertCurrent();
    }
    return measureSessionContext(entry, contextWindow, this.#count(entry));
  }

  /** Already owned by the caller's turn; never re-enter the SessionManager queue. */
  async autoManageBeforeTurn(
    sessionId: string,
    contextWindow: number,
  ): Promise<string | undefined> {
    return (await this.manageBeforeModelStep(sessionId, contextWindow)).note;
  }

  async manageBeforeModelStep(
    sessionId: string,
    contextWindow: number,
    allowCompact = true,
    budget?: CompactBudget,
    boundModel?: BoundModel,
  ): Promise<{ note?: string; compactAttempted: boolean }> {
    await this.#confirmReadCloses();
    const entry = this.getEntry(sessionId);
    if (entry === undefined) return { compactAttempted: false };
    entry.scout.readResources?.assertSettled(entry.scout);
    entry.scout.imageFiles?.assertSettled(entry.scout);
    await confirmPendingCompaction(entry);
    const auditWarning = await this.finishPendingPost(entry);
    if (activePrivateToolMessages(entry.session.history).length > 0)
      return {
        ...(auditWarning !== undefined ? { note: auditWarning } : {}),
        compactAttempted: false,
      };
    const measure = () =>
      contextPressure({
        ...(entry.session.lastUsage !== undefined ? { lastUsage: entry.session.lastUsage } : {}),
        lastUsageMessageCount: entry.session.lastUsageMessageCount,
        messages: entry.session.history,
        contextWindow,
        estimator: (message) => estimateMessage(message as NeutralMessage),
      });
    let pressure = measure();
    if (pressure.ratio < MICROCOMPACT_RATIO)
      return {
        ...(auditWarning !== undefined ? { note: auditWarning } : {}),
        compactAttempted: false,
      };
    let note: string | undefined = auditWarning;
    const micro = microcompact(entry.session.history, pressure.ratio);
    if (micro !== undefined) {
      entry.session.history = micro.history;
      entry.session.lastUsageMessageCount = -1;
      pressure = measure();
      new CompactEmitter(sessionId, this.deps.createSink?.(sessionId)).emit(
        "microcompact/completed",
        {
          reason: "auto",
          clearedRounds: micro.clearedResults,
          savedTokensEst: micro.savedEstimateTokens,
        },
      );
      note = `已清理 ${micro.clearedResults} 条旧工具输出（约省 ${micro.savedEstimateTokens} token）`;
    }
    if (pressure.ratio < COMPACT_THRESHOLD_RATIO || !allowCompact)
      return { ...(note !== undefined ? { note } : {}), compactAttempted: false };
    const result = await this.compact(sessionId, undefined, {
      ...(boundModel === undefined ? {} : { boundModel }),
      budget: budget ?? {
        historyBudget: Math.floor(
          (contextWindow - Math.min(4096, Math.floor(contextWindow / 8)) - 64) * 0.25,
        ),
      },
    }).catch((error: unknown) => {
      this.rethrowStorageFailure(error);
      if (error instanceof CompactCommandHookError && error.event === "pre_compact") throw error;
      if (error instanceof CompactionFileReadError) throw error;
      if (
        entry.pendingHistory !== undefined ||
        entry.pendingCompaction?.applied === false ||
        this.views.hasUnconfirmedClose
      )
        throw error;
      const reason = error instanceof Error ? error.message : String(error);
      return { compacted: false, warning: `自动压缩未完成：${reason.slice(0, 300)}` };
    });
    const compactNote = result.compacted
      ? `已自动压缩上下文${result.warning !== undefined ? `（${result.warning}）` : ""}`
      : result.warning;
    const combined = [note, compactNote].filter((part) => part !== undefined).join("；");
    return { ...(combined.length > 0 ? { note: combined } : {}), compactAttempted: true };
  }

  /**
   * DDD13 compact：arc 快照 → LLM 五段摘要 → 重建（摘要+保留尾部）→ 持久化。
   * 断路器：连续 3 次失败禁用自动压缩（手动仍可）；再满检测返回警告。
   */
  async compact(
    sessionId: string,
    instructions?: string,
    options: { manual?: boolean; budget?: CompactBudget; boundModel?: BoundModel } = {},
  ): Promise<{ compacted: boolean; warning?: string }> {
    this.signal.throwIfAborted();
    const entry = this.getEntry(sessionId);
    if (entry === undefined) throw new ConfigError(`会话不存在：${sessionId}`);
    const modelTarget = getSessionModelTarget(entry);
    entry.scout.readResources?.assertSettled(entry.scout);
    entry.scout.imageFiles?.assertSettled(entry.scout);
    await this.#confirmReadCloses();
    await this.views.confirmFailed();
    this.signal.throwIfAborted();
    const previous = entry.pendingCompaction;
    if (previous !== undefined) {
      await confirmPendingCompaction(entry);
      return this.#finishAdoption(entry, previous);
    }
    const execution = entry.execution;
    const assertCurrent = (): void => {
      execution?.assertCurrent();
      this.signal.throwIfAborted();
    };
    assertCurrent();
    if (entry.session.history.length === 0)
      return { compacted: false, warning: "尚无可压缩的历史" };
    const failures = this.#compactFailures.get(sessionId) ?? 0;
    if (!options.manual && failures >= 3) {
      return { compacted: false, warning: "自动压缩已禁用（连续失败 3 次）；可 /new 开新会话" };
    }
    assertCurrent();
    const window =
      options.boundModel?.contextWindow ??
      (await this.readContextBreakdown(sessionId))?.contextWindow;
    assertCurrent();
    if (window === undefined || !Number.isFinite(window) || window <= 0)
      throw new ConfigError("当前模型上下文窗口无效，未压缩。");
    // DDD17 §5.3：压缩事件（started→completed/failed）——与 turn 事件同
    // sink（SessionEventRouter 出口）；未注入 createSink 的路径零事件。
    const emitter = new CompactEmitter(sessionId, this.deps.createSink?.(sessionId));
    const reason: "auto" | "manual" = options.manual === true ? "manual" : "auto";
    const startedAt = Date.now();
    const beforeMessages = entry.session.history.length;
    const pressureBefore = contextPressure({
      lastUsageMessageCount: entry.session.lastUsageMessageCount,
      messages: entry.session.history,
      contextWindow: window,
      estimator: (message) => estimateMessage(message as NeutralMessage),
    });
    emitter.emit("compact/started", {
      reason,
      beforeMessages,
      beforeTokens: Math.round(pressureBefore.ratio * window),
      contextWindow: window,
    });
    let accepted: PendingCompaction | undefined;
    try {
      assertNativeContinuationAvailable(entry.session.history.map(projectPersistedMessage));
      // DDD19 B 组：内核换 executeCompact（DDD14 增强件上岗）——
      // 策略=包装 runCompact（保留 arc 快照+超窗收缩重试），executor 补
      // retained 重注入+当前请求尾保+hooks；审计落库（checkpoint/trace）。
      const dir = entry.session.historyDirectory ?? sessionsDir();
      if (
        !Number.isInteger(entry.persistedMessages) ||
        entry.persistedMessages < 0 ||
        entry.persistedMessages > entry.session.history.length
      )
        throw new Error("原始历史追加位置无效，未压缩或提取记忆");
      await appendSessionHistory(dir, sessionId, entry, execution?.signal ?? this.signal);
      assertCurrent();
      if (entry.persistedMessages !== entry.session.history.length)
        throw new Error("原始历史尚未完整追加，未压缩或提取记忆");
      const oldHistory = [...entry.session.history];
      // arc 快照统一在此做（零摘要重置路径不走策略，也要有压缩前审计副本）
      assertCurrent();
      const sourcePath = await snapshotSession(dir, sessionId, this.views);
      assertCurrent();
      let modelUsed = "unknown";
      const strategy: CompactStrategy = {
        name: "local-llm",
        compact: async (envelopes, strategyInstructions) => {
          assertCurrent();
          if (this.deps.budgetOwner !== undefined && execution === undefined)
            throw new ConfigError("压缩缺少原任务身份，未发送请求");
          const budgetScope =
            execution === undefined
              ? undefined
              : this.deps.budgetOwner?.scope(execution.taskId, "compact");
          const boundModel = options.boundModel ?? entry.session.boundModel;
          const modelAlias =
            boundModel === undefined && modelTarget === undefined
              ? await resolveCasteAlias(entry.session.workspaceRoot, "worker")
              : undefined;
          assertCurrent();
          const outcome = await runCompact(
            {
              modelClient: this.deps.modelClient,
              capacityContext: {
                sessionId,
                ...(execution === undefined
                  ? {}
                  : {
                      taskId: execution.taskId,
                      rootTaskId: this.deps.bus.taskGet(execution.taskId).task.rootTaskId,
                    }),
              },
              ...(boundModel === undefined ? {} : { boundModel }),
              ...(modelTarget === undefined ? {} : { modelTarget }),
              ...(modelAlias === undefined ? {} : { modelAlias }),
              ...(budgetScope === undefined ? {} : { budgetScope }),
              snapshot: async () => undefined, // arc 已在上方统一做，防双份
              signal: execution?.signal ?? this.signal,
              assertCurrent,
              onAttempt: (fact) => appendCompactionAttempt(dir, entry, fact),
            },
            toModelMessages(envelopes).map(projectAuditMessage),
            strategyInstructions,
          );
          assertCurrent();
          modelUsed = outcome.modelUsed;
          return { summary: outcome.summary };
        },
      };
      const outcome = await executeCompact(
        {
          strategy,
          retainedContext: entry.retainedContext,
          hooks: this.#compactHooks(entry),
          assertCurrent,
        },
        {
          sessionId,
          history: envelopesOf(oldHistory),
          trigger: options.manual === true ? "user-requested" : "context-limit",
          phase: "pre-turn",
          ...(options.budget === undefined ? {} : { historyBudget: options.budget.historyBudget }),
          ...(instructions !== undefined ? { instructions } : {}),
        },
      );
      assertCurrent();
      if (entry.scout.readFileState.recent().length > 0) {
        const generation = entry.session.generation;
        const read = entry.scout.readCompactionFiles;
        if (execution === undefined || generation === undefined || read === undefined)
          throw new ConfigError("近期文件提醒缺少当前受权读取所有者，未采用压缩");
        const files = await read.call(entry.scout, execution, generation, sessionId);
        assertCurrent();
        outcome.newHistory.push(
          ...buildPostCompactReminders(
            files.files,
            files.contents,
            files.unavailable,
            options.budget === undefined
              ? undefined
              : Math.max(
                  0,
                  options.budget.historyBudget -
                    (outcome.compactedTokens - outcome.protectedUserTokens),
                ),
          ).map((message) => envelope(message, "system")),
        );
        outcome.compactedTokens = estimateHistoryTokens(outcome.newHistory);
      }
      assertCurrent();
      // Persist and adopt the same safe replacement; keep original envelopes and audit intact.
      outcome.newHistory = outcome.newHistory.map((item) => {
        const message = projectPersistedMessage(item.message);
        messageOfEnvelope(item, message);
        return message === item.message ? item : { ...item, message };
      });
      assertNativeContinuationAvailable(outcome.newHistory.map((item) => item.message));
      outcome.compactedTokens = estimateHistoryTokens(outcome.newHistory);
      if (options.budget !== undefined) {
        if (
          outcome.compactedTokens - outcome.protectedUserTokens > options.budget.historyBudget ||
          outcome.compactedTokens >= outcome.originalTokens
        )
          throw new ConfigError("文件提醒后压缩超预算或未缩减，原视图保留");
        options.budget.assertCompactedView?.(
          outcome.newHistory.map((item) => messageOfEnvelope(item)),
          outcome.newHistory
            .filter(
              (item) =>
                item.source === "compaction-summary" ||
                item.source === "retained-injection" ||
                readTurnInterruption(item.message) !== undefined,
            )
            .map((item) => messageOfEnvelope(item)),
        );
        assertCurrent();
      }
      const saved = await saveModelView(
        dir,
        sessionId,
        sourcePath,
        oldHistory,
        outcome.newHistory,
        this.views,
      );
      assertCurrent();
      const messages = outcome.newHistory.map((item) => messageOfEnvelope(item));
      const inputTrace = projectCompactionTrace(oldHistory);
      const replacementTrace = projectCompactionTrace(messages);
      const sourceSnapshot = basename(sourcePath);
      const reference = modelViewReferenceSchema.parse({
        ...saved,
        version: 2,
        adoption: {
          acceptedAt: Date.now(),
          confirmedCount: this.#count(entry) + 1,
          sourceSnapshot,
          checkpoint: {
            trigger: options.manual === true ? "user-requested" : "context-limit",
            originalTokens: outcome.originalTokens,
            originalMessages: beforeMessages,
            compactedTokens: outcome.compactedTokens,
            compactedMessages: messages.length,
            summaryTokens: outcome.summaryTokens,
            durationMs: Math.max(0, Date.now() - startedAt),
            modelUsed,
          },
          trace: {
            input: encodeCompactionTrace(inputTrace.preview, {
              sourceSnapshot,
              view: inputTrace.info,
            }),
            replacement: encodeCompactionTrace(replacementTrace.preview, {
              sourceSnapshot,
              view: replacementTrace.info,
            }),
          },
        },
      });
      const writer = entry.historyWriter;
      if (reference.version !== 2 || writer === undefined)
        throw new ConfigError("压缩采用引用或owner缺失");
      assertCurrent();
      accepted = entry.pendingCompaction = {
        owner: entry,
        writer,
        dir,
        reference,
        payload: modelViewReferencePayload(reference),
        sourceHistory: entry.session.history,
        sourceEnd: beforeMessages,
        envelopes: outcome.newHistory,
        messages,
        summary: outcome.summary,
        sourcePath,
        ...(outcome.omittedRetainedEvidence === undefined
          ? {}
          : { omittedRetainedEvidence: outcome.omittedRetainedEvidence }),
        applied: false,
        postDispatched: false,
      };
      await confirmPendingCompaction(entry);
      const finalized = await this.#finishAdoption(entry, accepted);
      // 再满检测（防循环：只警告不二压）
      const pressure = contextPressure({
        lastUsageMessageCount: entry.session.lastUsageMessageCount,
        messages: entry.session.history,
        contextWindow: window,
        estimator: (message) => estimateMessage(message as NeutralMessage),
      });
      const warning = [
        finalized.warning,
        pressure.ratio >= COMPACT_THRESHOLD_RATIO
          ? "压缩后仍接近上限，建议 /new 开新会话"
          : undefined,
      ]
        .filter((value) => value !== undefined)
        .join("；");
      const eventWarning =
        accepted.omittedRetainedEvidence === undefined ? entry.compactionPostWarning : warning;
      const notice = emitter.emit("compact/completed", {
        reason,
        beforeMessages,
        keptMessages: entry.session.history.length,
        summaryPreview: outcome.summary.slice(0, 80).replace(/\n/gu, " "),
        durationMs: Date.now() - startedAt,
        pressureAfter: Math.round(pressure.ratio * 100) / 100,
        ...(eventWarning === undefined ? {} : { error: eventWarning }),
      });
      if (entry.compactionPostWarning !== undefined && notice !== undefined)
        entry.compactionPostNotice = notice;
      return {
        compacted: true,
        ...(warning.length ? { warning } : {}),
      };
    } catch (error) {
      if (accepted?.applied) {
        const finalized = await this.#finishAdoption(entry, accepted, false);
        return {
          compacted: true,
          warning: [finalized.warning, `压缩已采用，后置阶段未确认：${String(error)}`]
            .filter((value) => value !== undefined)
            .join("；"),
        };
      }
      this.rethrowStorageFailure(error);
      if (accepted !== undefined) throw error;
      if (
        error instanceof CompactionFileReadError &&
        error.failure.confirmClose !== undefined &&
        ![...this.#failedReads.keys()].some(
          (owned) => owned.failure.confirmClose === error.failure.confirmClose,
        )
      )
        this.#failedReads.set(error, entry);
      const stopBeforeAdoption =
        error instanceof CompactionFileReadError ||
        (error instanceof CompactCommandHookError && error.event === "pre_compact");
      try {
        // The original pre-hook result already explains isolation; keep its typed cause.
        if (!stopBeforeAdoption) assertCurrent();
      } catch (current) {
        if (current === error) throw error;
        throw new AggregateError(
          [current, error],
          `压缩执行已失效：${String(current)}；原压缩阶段失败：${String(error)}`,
          { cause: current },
        );
      }
      const consecutiveFailures = stopBeforeAdoption ? failures : failures + 1;
      this.#compactFailures.set(sessionId, consecutiveFailures);
      emitter.emit("compact/failed", {
        reason,
        error: error instanceof Error ? error.message : String(error),
        consecutiveFailures,
        circuitOpen: consecutiveFailures >= 3,
      });
      throw error;
    }
  }
}
