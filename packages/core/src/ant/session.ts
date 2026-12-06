import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";

import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import { readTurnInterruption } from "../context/turn-interruption.js";
import { hasAntMailData } from "../context/ant-mail-context.js";
import { normalizeLocalDriveLetter } from "../runtime-paths.js";
import { BusStorageError } from "../bus/command-draft.js";
import { taskPermissionCeilingSchema } from "../bus/task-permission-ceiling.js";
import { ToolReadOwner } from "./tool-read.js";
import { displayToolPath } from "./tool-path-encoding.js";
import { ImageFiles } from "./image-files.js";
import type { AntHandle } from "./registry.js";
import type { PermissionMode } from "./permission.js";
import { sessionsDir, sweepExpiredSessions } from "./session-history.js";
import { findSavedSessionFile, latestSavedSessionFile } from "./history-catalog.js";
import { SessionHistoryAccess } from "./session-history-access.js";
import { SessionFileSuggestionAccess } from "./session-file-suggestion-access.js";
import { summaryAsMessage } from "./compact-session.js";
import { appendSessionHistory, loadModelHistory, messageOfEnvelope } from "./history-manager.js";
import { appendClosingSessionHistory, appendSettledSessionHistory } from "./history-manager.js";
import type { RetainedContext } from "./retained-context.js";
import type { DelegateBridge } from "./delegate.js";
import type { CollaborationBridge } from "./collaboration.js";
import type { SkillsRuntimeConfig } from "../skills/index.js";
import type { McpManager } from "../mcp/index.js";
import { hookEngine } from "../hooks.js";

import { SessionCompaction } from "./session-compaction.js";
import { SessionOperations } from "./session-operations.js";
import { SessionOperationAdmission } from "./session-operation-admission.js";
import type { SessionModeAdmission } from "./session-operation-admission.js";
import { SessionPermissionModes } from "./session-permission-modes.js";
import { SessionModelSelections } from "./session-model-selection.js";
import { validateSessionModelContext } from "./session-model-context.js";
import { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import { SessionActivityAccess } from "./session-activity-access.js";
import { SessionSubmissions } from "./session-submissions.js";
import { SessionHistoryPersistence } from "./session-history-persistence.js";
import {
  knownSessionHistoryIdentity,
  sessionHistoryCompleted,
} from "./session-history-identity.js";
import type { SessionHistoryWriter } from "./session-history-writer.js";
import { SessionResidency } from "./session-residency.js";
import { SessionStart } from "./session-start.js";
import { SessionResumeWorkspaceError } from "./session-resume-error.js";
import { SessionLifecycleHooks } from "./session-lifecycle-hooks.js";
import { SessionExit } from "./session-exit.js";
import { SessionHeadless } from "./session-headless.js";
import type {
  ChatAnt,
  ScoutSession,
  SessionEntry,
  SessionManagerDeps,
  SessionHeadlessOptions,
  SessionHeadlessResult,
  SessionSendOptions,
} from "./session-types.js";

interface ResumeSelectionScene {
  readonly entry: SessionEntry;
  readonly session: ScoutSession;
  readonly writer: SessionHistoryWriter;
  readonly lastActivity: number;
  readonly selectionActivityAt: number;
  readonly eligible: boolean;
  readonly time: number;
}

/** The callback remains server-internal; it is never a wire capability. */
export interface SessionResumeSelection {
  readonly session: ScoutSession;
  readonly selection: "live" | "cold";
  readonly assertCurrent: () => void;
  /** Live history excludes a potentially later terminal reply; it is not an audit receipt. */
  readonly previewHistory: () => readonly NeutralMessage[];
}

function resumePathKey(path: string): string {
  // Keep component case and dot segments. On Windows a directory can be case-sensitive.
  return sep === "\\"
    ? normalizeLocalDriveLetter(path.replaceAll("/", "\\")).replace(/\\+$/u, "")
    : path.replace(/\/+$/u, "");
}

function resumeLabel(value: string): string {
  return displayToolPath(value.length <= 512 ? value : value.slice(0, 512) + "…");
}

export class SessionManager {
  readonly supportsFileInput = true;
  readonly supportsInit = true;
  readonly supportsPermissionCeiling = true;
  readonly admitSubmission: SessionSubmissions["admit"];
  readonly inputSource: SessionSubmissions["source"];
  readonly activity: SessionActivityAccess["activity"];
  readonly guidanceRecoverySource: SessionActivityAccess["guidanceRecoverySource"];
  readonly interruptActivity: SessionActivityAccess["interruptActivity"];
  readonly guidanceStatus: SessionActivityAccess["guidanceStatus"];
  readonly prepareGuidance: SessionActivityAccess["prepareGuidance"];
  readonly applyGuidance: SessionActivityAccess["applyGuidance"];
  readonly reconcileGuidance: SessionActivityAccess["reconcileGuidance"];
  readonly sendSubmission: SessionSubmissions["submit"];
  readonly workspaceDiff: SessionFileSuggestionAccess["workspaceDiff"];
  readonly releaseWorkspaceDiff: SessionFileSuggestionAccess["releaseWorkspaceDiff"];
  readonly usageContext: SessionHistoryAccess["usageContext"];
  readonly fileSuggestions: SessionFileSuggestionAccess["query"];
  readonly releaseFileSuggestions: SessionFileSuggestionAccess["release"];
  readonly listSaved: SessionHistoryAccess["listSaved"];
  readonly historyCatalog: SessionHistoryAccess["historyCatalog"];
  readonly openHistory: SessionHistoryAccess["open"];
  readonly readHistory: SessionHistoryAccess["read"];
  readonly readHistoryImage: SessionHistoryAccess["readImage"];
  readonly closeHistory: SessionHistoryAccess["close"];
  readonly readPlan: SessionHistoryAccess["readPlan"];
  readonly readUsage: SessionHistoryAccess["readUsage"];
  readonly readTaskHistory: SessionHistoryAccess["readTaskHistory"];
  readonly getPermissionMode: SessionPermissionModes["get"];
  readonly status: SessionPermissionModes["status"];
  readonly permissionSnapshot: SessionPermissionModes["snapshot"];
  readonly observe: SessionPermissionModes["observe"];
  readonly setPermissionMode: SessionPermissionModes["set"];
  readonly permissionModeForTask: SessionPermissionModes["forTask"];
  readonly queryModelSelection: SessionModelSelections["query"];
  readonly selectModel: SessionModelSelections["select"];
  readonly readModelTarget: SessionModelSelections["target"];
  readonly readContextBreakdown: SessionCompaction["readContextBreakdown"];
  readonly snapshotHookDiagnostics: SessionLifecycleHooks["snapshot"];
  readonly observeHookDiagnostics: SessionLifecycleHooks["observe"];
  readonly approvalHookSource: SessionLifecycleHooks["approvalSource"];
  readonly settleResources: () => unknown[];
  readonly #fileSuggestions: SessionFileSuggestionAccess;
  readonly #operations: SessionOperations;
  readonly #admission: SessionOperationAdmission;
  readonly #history = new SessionHistoryPersistence();
  readonly #toolReads = new ToolReadOwner();
  readonly #imageFiles = new ImageFiles();
  readonly #turns: SessionTurnSupervisor;
  readonly #submissions: SessionSubmissions;
  readonly #residency: SessionResidency;
  readonly #starter: SessionStart;
  readonly #lifecycle: SessionLifecycleHooks;
  readonly #closer: SessionExit;
  readonly #headless: SessionHeadless;
  readonly #models: SessionModelSelections;
  #draining: Promise<void> | undefined;
  readonly #drainStopFailures: unknown[] = [];
  readonly #historyReaders: SessionHistoryAccess;
  readonly #exits = new Map<string, Promise<void>>();
  readonly #exitPreparations = new Map<string, Set<object>>();
  #selectionExitRevision: object = {};
  #storageFailure: BusStorageError | undefined;
  readonly #shutdown = new AbortController();
  readonly #ownedAnts = new Set<string>();
  readonly #pendingAnts = new Set<string>();
  #sessions = new Map<string, SessionEntry>();
  readonly #compaction: SessionCompaction;
  readonly #hooks: ReturnType<typeof hookEngine>;

  constructor(private readonly deps: SessionManagerDeps) {
    this.#collaborationBridge = deps.collaboration;
    this.#operations = new SessionOperations(
      this.#shutdown.signal,
      this.#handleStorageFailure,
      (sessionId) => this.#turns.completionFor(sessionId),
    );
    this.#admission = new SessionOperationAdmission(
      this.#operations,
      {
        signal: this.#shutdown.signal,
        entries: this.#sessions,
        exits: this.#exits,
        closed: (entry) => this.#residency.closed(entry),
        assertReady: (entry) => this.#lifecycle.assertReady(entry),
        recover: async (entry, assertCurrent) => {
          const session = entry.session,
            writer = entry.historyWriter;
          const assertOriginal = (): void => {
            assertCurrent();
            if (entry.session !== session || writer === undefined || entry.historyWriter !== writer)
              throw new ConfigError("原恢复会话或历史writer已变化，未确认其它来源。");
          };
          assertOriginal();
          await this.#models.recover(entry);
          assertOriginal();
          await appendClosingSessionHistory(
            session.historyDirectory ?? sessionsDir(),
            session.id,
            entry,
          );
          assertOriginal();
          if (this.#compaction.hasUnconfirmedRead(entry)) {
            await this.#compaction.confirmReadClosesFor(entry);
            assertOriginal();
          }
          const failures = this.#turns.settleReturned(entry);
          assertOriginal();
          if (failures.length > 0)
            throw new AggregateError(failures, "原恢复轮次物理收束未确认", { cause: failures[0] });
        },
      },
      deps.assertLegacySessionInput,
    );
    this.#historyReaders = new SessionHistoryAccess(this.#operations, this.#shutdown.signal, {
      views: this.#history.views,
      entries: this.#sessions,
      exits: this.#exits,
    });
    this.listSaved = this.#historyReaders.listSaved.bind(this.#historyReaders);
    this.historyCatalog = this.#historyReaders.historyCatalog.bind(this.#historyReaders);
    this.openHistory = this.#historyReaders.open.bind(this.#historyReaders);
    this.readHistory = this.#historyReaders.read.bind(this.#historyReaders);
    this.readHistoryImage = this.#historyReaders.readImage.bind(this.#historyReaders);
    this.closeHistory = this.#historyReaders.close.bind(this.#historyReaders);
    this.readPlan = this.#historyReaders.readPlan.bind(this.#historyReaders);
    this.readUsage = this.#historyReaders.readUsage.bind(this.#historyReaders);
    this.readTaskHistory = this.#historyReaders.readTaskHistory.bind(this.#historyReaders);
    this.usageContext = this.#historyReaders.usageContext.bind(this.#historyReaders);
    this.#fileSuggestions = new SessionFileSuggestionAccess(
      this.#operations,
      this.#toolReads,
      this.#shutdown.signal,
      (id) => this.#sessions.get(id),
      (entry) => this.#exits.has(entry.session.id) || this.#residency.closed(entry),
      deps.workspaceDiffDataDirectory,
      deps.gitMetadataPolicy,
      deps.sandbox,
    );
    this.workspaceDiff = this.#fileSuggestions.workspaceDiff.bind(this.#fileSuggestions);
    this.releaseWorkspaceDiff = this.#fileSuggestions.releaseWorkspaceDiff.bind(
      this.#fileSuggestions,
    );
    this.fileSuggestions = this.#fileSuggestions.query.bind(this.#fileSuggestions);
    this.releaseFileSuggestions = this.#fileSuggestions.release.bind(this.#fileSuggestions);
    this.#hooks = deps.hooks ?? hookEngine();
    this.#lifecycle = new SessionLifecycleHooks(
      deps,
      this.#hooks,
      this.#shutdown.signal,
      this.#sessions,
      this.#handleStorageFailure,
    );
    this.snapshotHookDiagnostics = this.#lifecycle.snapshot.bind(this.#lifecycle);
    this.observeHookDiagnostics = this.#lifecycle.observe.bind(this.#lifecycle);
    this.approvalHookSource = this.#lifecycle.approvalSource.bind(this.#lifecycle);
    this.#compaction = new SessionCompaction(
      deps,
      (sessionId) => this.#sessions.get(sessionId),
      this.#shutdown.signal,
      this.#rethrowStorageFailure,
      this.#history.views,
      this.#hooks,
      {
        readTarget: (id) => this.#models.target(id),
        current: (entry) => !this.#exits.has(entry.session.id),
      },
    );
    this.readContextBreakdown = (id) =>
      this.#operations.own(() => this.#compaction.readContextBreakdown(id));
    this.#turns = new SessionTurnSupervisor(
      deps,
      this.#shutdown.signal,
      this.#handleStorageFailure,
      (entry) =>
        appendSettledSessionHistory(
          entry.session.historyDirectory ?? sessionsDir(),
          entry.session.id,
          entry,
        ),
      (entry) => {
        this.#toolReads.assertSettled(entry.scout);
        this.#imageFiles.assertSettled(entry.scout);
        this.#lifecycle.assertReady(entry);
        if (
          this.#history.views.hasUnconfirmedCloseFor(entry.session.id) ||
          this.#compaction.hasUnconfirmedRead(entry)
        )
          throw new ConfigError("原会话资源尚未收束，请勿重发任务。");
      },
      (entry) => this.#operations.notify(entry.session.id),
      this.#compaction,
      this.#rethrowStorageFailure,
      this.#imageFiles,
      this.#toolReads,
    );
    const activities = new SessionActivityAccess(this.#sessions, this.#turns);
    this.settleResources = this.#turns.settleReturned.bind(this.#turns);
    this.activity = activities.activity.bind(activities);
    this.guidanceRecoverySource = activities.guidanceRecoverySource.bind(activities);
    this.interruptActivity = activities.interruptActivity.bind(activities);
    this.guidanceStatus = activities.guidanceStatus.bind(activities);
    this.prepareGuidance = activities.prepareGuidance.bind(activities);
    this.applyGuidance = activities.applyGuidance.bind(activities);
    this.reconcileGuidance = activities.reconcileGuidance.bind(activities);
    const permissionModes = new SessionPermissionModes({
      signal: this.#shutdown.signal,
      entries: this.#sessions,
      exits: this.#exits,
      bus: deps.bus,
      operations: this.#operations,
      turns: this.#turns,
    });
    this.getPermissionMode = permissionModes.get.bind(permissionModes);
    this.status = permissionModes.status.bind(permissionModes);
    this.permissionSnapshot = permissionModes.snapshot.bind(permissionModes);
    this.observe = permissionModes.observe.bind(permissionModes);
    this.setPermissionMode = permissionModes.set.bind(permissionModes);
    this.permissionModeForTask = permissionModes.forTask.bind(permissionModes);
    this.#models = new SessionModelSelections({
      signal: this.#shutdown.signal,
      entries: this.#sessions,
      exits: this.#exits,
      operations: this.#operations,
      admission: this.#admission,
      modelClient: deps.modelClient,
      assertSettled: (entry) => {
        this.#turns.assertReady(entry);
        this.#toolReads.assertSettled(entry.scout);
        this.#imageFiles.assertSettled(entry.scout);
        this.#lifecycle.assertReady(entry);
        if (
          this.#history.views.hasUnconfirmedCloseFor(entry.session.id) ||
          this.#compaction.hasUnconfirmedRead(entry)
        )
          throw new ConfigError("原会话资源尚未收束，未切换模型。");
      },
      validate: (entry, target, bound) =>
        deps.validateSessionModelTarget === undefined
          ? Promise.resolve(validateSessionModelContext(entry, bound, deps.network))
          : deps.validateSessionModelTarget(entry, target, bound),
    });
    this.queryModelSelection = this.#models.query.bind(this.#models);
    this.selectModel = this.#models.select.bind(this.#models);
    this.readModelTarget = this.#models.target.bind(this.#models);
    this.#submissions = new SessionSubmissions(
      deps,
      this.#shutdown.signal,
      (id) => this.#sessions.get(id),
      (entry) => this.#residency.closed(entry),
      (id, operation) => this.#admission.enqueue(id, operation),
      this.#turns,
      this.#toolReads,
      () => this.#history.views.confirmFailed(),
      (id, operation, options, managed, modeAdmission) =>
        this.#admission.admit(id, operation, options, managed, modeAdmission),
    );
    this.admitSubmission = this.#submissions.admit.bind(this.#submissions);
    this.inputSource = (id) => {
      this.#admission.assertReady(id);
      return this.#submissions.source(id);
    };
    this.sendSubmission = this.#submissions.submit.bind(this.#submissions);
    this.#residency = new SessionResidency(
      deps,
      this.#operations,
      (entry) => this.#sessions.get(entry.session.id) === entry,
      (entry) => this.#submissions.message(entry.session.id, "", {}, true),
      (entry) => !this.#turns.hasEntry(entry) && this.#lifecycle.idle(entry),
      (id, canClose) => this.exit(id, canClose),
      (entry) => {
        entry.historyWriter = this.#history.writer(
          entry.session.historyDirectory ?? sessionsDir(),
          entry.session.id,
          entry,
        );
        this.#sessions.set(entry.session.id, entry);
        if (entry.antId !== undefined) this.#pendingAnts.delete(entry.antId);
      },
    );
    this.#starter = new SessionStart(deps, {
      signal: this.#shutdown.signal,
      hooks: this.#hooks,
      lifecycle: this.#lifecycle,
      toolReads: this.#toolReads,
      imageFiles: this.#imageFiles,
      residency: this.#residency,
      ownedAnts: this.#ownedAnts,
      pendingAnts: this.#pendingAnts,
      onFatal: this.#handleStorageFailure,
      rethrowStorageFailure: this.#rethrowStorageFailure,
      getWorkerPermissionMode: (id) => permissionModes.forWorker(id),
      getDelegateBridge: () => this.#delegateBridge,
      getCollaborationBridge: () => this.#collaborationBridge,
      getSkillsConfig: () => this.#skillsConfig,
      getMcpManager: () => this.#mcpManager,
      getProxyEnv: () => this.#proxyEnv,
    });
    this.#closer = new SessionExit(deps, {
      signal: this.#shutdown.signal,
      entries: this.#sessions,
      fileSuggestions: this.#fileSuggestions,
      residency: this.#residency,
      turns: this.#turns,
      toolReads: this.#toolReads,
      imageFiles: this.#imageFiles,
      history: this.#history,
      compaction: this.#compaction,
      lifecycle: this.#lifecycle,
      ownedAnts: this.#ownedAnts,
      pendingAnts: this.#pendingAnts,
    });
    this.#headless = new SessionHeadless(
      deps,
      this.#operations,
      this.#shutdown.signal,
      this.#starter,
      this.#history,
      {
        hasEntry: (id) => this.#sessions.has(id),
        enqueue: (id, operation) =>
          this.#admission.restore(id, operation, () => {
            // Headless cold restore must never confirm or replace a resident execution owner.
            throw new ConfigError("原会话仍驻场，未替换其授权或执行owner。");
          }),
        restore: (dir, id, root, options) => this.#restore(dir, id, root, options.mode, options),
      },
    );
  }

  readonly #handleStorageFailure = (error: unknown): void => {
    if (!(error instanceof BusStorageError) || this.#storageFailure) return;
    this.#storageFailure = error;
    for (const action of [() => this.stop(), () => this.deps.onFatal?.(error)]) {
      try {
        action();
      } catch (failure) {
        try {
          process.stderr.write(`Session storage shutdown failed: ${String(failure)}\n`);
        } catch {
          // A broken diagnostic stream must not interrupt remaining cleanup.
        }
      }
    }
  };

  readonly #rethrowStorageFailure = (error: unknown): undefined => {
    if (error instanceof BusStorageError) {
      this.#handleStorageFailure(error);
      throw error;
    }
    return undefined;
  };

  stop(): void {
    if (this.#shutdown.signal.aborted) return;
    const owned = [...this.#ownedAnts];
    this.sealMailboxes();
    this.#lifecycle.stop();
    this.#shutdown.abort(new ConfigError("Session manager is stopped"));
    this.#turns.stop();
    this.#operations.stopPending();
    const errors = this.#closer.stopWorkers(owned);
    if (errors.length > 0) throw new AggregateError(errors, "Session shutdown failed");
  }

  /** Runtime seals receiver admission before reentrant tree-cancellation notifications. */
  sealMailboxes(): void {
    this.#residency.stop();
  }

  /** Wait only for already accepted business; descendants own physical confirmation separately. */
  drainBusiness(): Promise<void> {
    try {
      this.stop();
    } catch (error) {
      this.#drainStopFailures.push(error);
    }
    return this.#operations.drainBusiness();
  }

  drain(): Promise<void> {
    if (this.#draining) return this.#draining;
    const business = this.drainBusiness();
    const draining = (this.#draining = Promise.resolve().then(async () => {
      await business;
      for (const entry of this.#sessions.values()) await this.#models.recover(entry);
      const mailboxFailures = await this.#residency.saveAll();
      const historyFailures = mailboxFailures.length > 0 ? [] : await this.#history.drain();
      const readerFailures = await this.#historyReaders.drain();
      const readFailures = await this.#compaction.drain();
      const hookResults = await Promise.allSettled([this.#lifecycle.drain()]);
      const failures = [
        ...this.#drainStopFailures.splice(0),
        ...mailboxFailures,
        ...historyFailures,
        ...readerFailures,
        ...readFailures,
        ...hookResults.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
        ...(await this.#fileSuggestions.drain()),
        ...(await this.#toolReads.drain()),
        ...(await this.#imageFiles.drain()),
        ...(await this.#turns.recoverReturned()),
        ...(await this.#closer.drainWorkers()),
      ];
      if (failures.length > 0) throw new AggregateError(failures, "Session drain failed");
      this.#closer.releaseAll();
    }));
    void draining.then(undefined, () => {
      if (this.#draining === draining) this.#draining = undefined;
    });
    return draining;
  }

  start(workspaceRoot: string, initialMode?: PermissionMode): Promise<ScoutSession> {
    return this.#operations.own(() =>
      this.#starter.start(workspaceRoot, undefined, undefined, initialMode),
    );
  }

  startHeadless(workspaceRoot: string, options: SessionHeadlessOptions): Promise<ScoutSession> {
    return this.#headless.start(workspaceRoot, options);
  }

  recoverHeadlessHistory(historyDirectory: string): Promise<void> {
    return this.#headless.recover(historyDirectory);
  }

  resumeHeadless(
    sessionId: string,
    workspaceRoot: string,
    options: SessionHeadlessOptions,
  ): Promise<ScoutSession> {
    return this.#headless.resume(sessionId, workspaceRoot, options);
  }

  /** 恢复上次会话（codant resume）：读最近 JSONL→重建历史→沿用原 ID；带 id=定向恢复（DDD11）。
   * DDD19 §5.1：文件全量=审计事实源；模型视图=最近 compacted 记录起的尾部区段（无压缩点=全量）。 */
  resume(
    sessionId: string | undefined,
    workspaceRoot: string,
    coldMode?: PermissionMode,
  ): Promise<ScoutSession> {
    return this.#operations.own(() => this.#resume(sessionId, workspaceRoot, coldMode));
  }

  /** Explicit selection does not certify the original active turn or its history. */
  resumeSelection(
    sessionId: string | undefined,
    workspaceRoot: string,
    coldMode?: PermissionMode,
  ): Promise<SessionResumeSelection> {
    return this.#operations.own(() => this.#resumeSelection(sessionId, workspaceRoot, coldMode));
  }

  #selectionSnapshot(dir: string): {
    readonly scenes: ReadonlyMap<string, ResumeSelectionScene>;
    readonly assertCurrent: (newEntry?: SessionEntry) => void;
  } {
    const accepted = this.#submissions.selectionSnapshot();
    const exitRevision = this.#selectionExitRevision;
    const scenes = new Map<string, ResumeSelectionScene>();
    const eligible = (entry: SessionEntry): boolean =>
      entry.session.executionOrigin !== "exec" &&
      entry.session.ephemeral !== true &&
      (accepted.inputs.has(entry) ||
        entry.session.history.some(
          (message) => message.role === "user" && !hasAntMailData(message),
        ));
    for (const [id, entry] of this.#sessions) {
      const session = entry.session,
        writer = entry.historyWriter,
        selectionActivityAt = entry.selectionActivityAt ?? session.lastActivity;
      if (
        session.id !== id ||
        writer === undefined ||
        !Number.isFinite(session.lastActivity) ||
        !Number.isFinite(selectionActivityAt) ||
        !this.#history.ownsWriter(session.historyDirectory ?? dir, id, entry, writer)
      )
        throw new ConfigError("活动会话的原身份或历史 owner 未确认，未选择会话。");
      if (this.#exits.has(id) || this.#exitPreparations.has(id) || this.#residency.closed(entry))
        throw new ConfigError("原会话正在退出或已封口，未选择其它现场。");
      scenes.set(id, {
        entry,
        session,
        writer,
        lastActivity: session.lastActivity,
        selectionActivityAt,
        eligible: eligible(entry),
        time: Math.max(selectionActivityAt, accepted.inputs.get(entry) ?? 0),
      });
    }
    for (const entry of accepted.inputs.keys())
      if (this.#sessions.get(entry.session.id) !== entry)
        throw new ConfigError("原受理输入的会话 owner 已变化，未选择会话。");
    const assertCurrent = (newEntry?: SessionEntry): void => {
      this.#shutdown.signal.throwIfAborted();
      if (this.#selectionExitRevision !== exitRevision)
        throw new ConfigError("原会话退出状态已变化，未选择旧现场。");
      const currentInputs = this.#submissions.selectionSnapshot();
      if (
        currentInputs.revision !== accepted.revision ||
        currentInputs.inputs.size !== accepted.inputs.size ||
        [...accepted.inputs].some(([entry, time]) => currentInputs.inputs.get(entry) !== time)
      )
        throw new ConfigError("原受理输入集合已变化，未选择旧现场。");
      if (
        this.#sessions.size !== scenes.size + (newEntry === undefined ? 0 : 1) ||
        (newEntry !== undefined &&
          (scenes.has(newEntry.session.id) || this.#sessions.get(newEntry.session.id) !== newEntry))
      )
        throw new ConfigError("活动会话集合已变化，未选择旧现场。");
      for (const [id, scene] of scenes) {
        if (
          this.#sessions.get(id) !== scene.entry ||
          scene.entry.session !== scene.session ||
          scene.entry.historyWriter !== scene.writer ||
          scene.session.lastActivity !== scene.lastActivity ||
          (scene.entry.selectionActivityAt ?? scene.session.lastActivity) !==
            scene.selectionActivityAt ||
          eligible(scene.entry) !== scene.eligible ||
          this.#exits.has(id) ||
          this.#exitPreparations.has(id) ||
          this.#residency.closed(scene.entry) ||
          !this.#history.ownsWriter(
            scene.session.historyDirectory ?? dir,
            id,
            scene.entry,
            scene.writer,
          )
        )
          throw new ConfigError("活动会话现场或排序依据已变化，未选择旧现场。");
      }
    };
    assertCurrent();
    return { scenes, assertCurrent };
  }

  #selectionPreview(entry: SessionEntry): readonly NeutralMessage[] {
    const history = entry.session.history;
    const activity = this.#turns.activity(entry);
    if (activity === undefined) return [...history];
    if (activity.phase === "unavailable")
      throw new ConfigError("原活动轮次身份未确认，未生成现场预览。");
    if (
      activity.identity !== undefined &&
      sessionHistoryCompleted(entry, activity.identity.taskId, activity.identity.generation)
    )
      return [...history];
    const persisted = entry.persistedMessages;
    if (!Number.isSafeInteger(persisted) || persisted < 0 || persisted > history.length)
      throw new ConfigError("原历史游标未确认，未生成现场预览。");
    return history.filter((message, index) => {
      if (message.role !== "assistant") return true;
      if (index >= persisted) return false;
      // Mailbox handling can persist the current answer before the terminal event.
      const owner = knownSessionHistoryIdentity(message);
      return !(
        activity.identity !== undefined &&
        owner?.taskId === activity.identity.taskId &&
        owner.generation === activity.identity.generation
      );
    });
  }

  async #resumeSelection(
    sessionId: string | undefined,
    workspaceRoot: string,
    coldMode?: PermissionMode,
  ): Promise<SessionResumeSelection> {
    this.#shutdown.signal.throwIfAborted();
    if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot))
      throw new ConfigError("恢复工作目录必须由调用客户端提供绝对路径。");
    const dir = sessionsDir();
    const snapshot = this.#selectionSnapshot(dir);
    const live = async (scene: ResumeSelectionScene): Promise<SessionResumeSelection> => {
      if (!scene.eligible) throw new ConfigError("原会话不属于可选择的普通活动现场。");
      await this.#restoreRoot(workspaceRoot, scene.entry, snapshot.assertCurrent);
      snapshot.assertCurrent();
      return {
        session: scene.session,
        selection: "live",
        assertCurrent: snapshot.assertCurrent,
        previewHistory: () => this.#selectionPreview(scene.entry),
      };
    };
    const cold = async (id: string): Promise<SessionResumeSelection> => {
      snapshot.assertCurrent();
      if (
        this.#sessions.has(id) ||
        this.#exitPreparations.has(id) ||
        this.#operations.hasQueued(id) ||
        this.#turns.completionFor(id) !== undefined
      )
        throw new ConfigError("原历史会话正在使用或结算，未恢复其它 owner。");
      this.#history.assertColdSelectionSource(dir, id);
      const session = await this.#admission.restore(id, async () => {
        snapshot.assertCurrent();
        if (this.#sessions.has(id)) throw new ConfigError("原历史会话已驻场，未替换原 owner。");
        this.#history.assertColdSelectionSource(dir, id);
        await this.#history.writer(dir, id).recover();
        snapshot.assertCurrent();
        const file = await findSavedSessionFile(
          dir,
          id,
          this.#shutdown.signal,
          this.#history.views,
        );
        snapshot.assertCurrent();
        if (file === undefined) throw new ConfigError(`会话不存在：${id}`);
        return this.#restore(
          dir,
          id,
          workspaceRoot,
          coldMode ?? "confirm",
          undefined,
          file.mtimeMs,
        );
      });
      const entry = this.#sessions.get(id);
      if (entry === undefined || entry.session !== session || entry.historyWriter === undefined)
        throw new ConfigError("冷恢复现场身份未确认，未选择会话。");
      const writer = entry.historyWriter;
      const assertCurrent = (): void => {
        snapshot.assertCurrent(entry);
        if (
          this.#sessions.get(id) !== entry ||
          entry.session !== session ||
          entry.historyWriter !== writer ||
          this.#exits.has(id) ||
          this.#exitPreparations.has(id) ||
          this.#residency.closed(entry) ||
          !this.#history.ownsWriter(dir, id, entry, writer)
        )
          throw new ConfigError("冷恢复现场或历史 owner 已变化，未选择会话。");
      };
      assertCurrent();
      return {
        session,
        selection: "cold",
        assertCurrent,
        previewHistory: () => [...session.history],
      };
    };

    if (sessionId !== undefined) {
      const scene = snapshot.scenes.get(sessionId);
      return scene === undefined ? cold(sessionId) : live(scene);
    }

    await this.#history.recoverPending(dir, this.#shutdown.signal, false, {
      assertCurrent: snapshot.assertCurrent,
      resident: (id, entry, writer) => {
        const scene = snapshot.scenes.get(id);
        return (
          scene?.entry === entry &&
          scene.writer === writer &&
          this.#history.ownsWriter(dir, id, entry, writer)
        );
      },
      busy: (id) =>
        this.#exitPreparations.has(id) ||
        this.#operations.hasQueued(id) ||
        this.#turns.completionFor(id) !== undefined,
      recover: async (id, writer) => {
        snapshot.assertCurrent();
        if (
          this.#sessions.has(id) ||
          this.#exitPreparations.has(id) ||
          this.#operations.hasQueued(id) ||
          this.#turns.completionFor(id) !== undefined
        )
          throw new ConfigError("原历史恢复 owner 正在使用，未恢复其它来源。");
        this.#history.assertColdSelectionSource(dir, id);
        const assertWriter = (): void => {
          snapshot.assertCurrent();
          if (this.#sessions.has(id) || this.#history.writer(dir, id) !== writer)
            throw new ConfigError("原历史恢复 owner 已变化，未恢复其它来源。");
        };
        const node = this.#operations.admit(
          id,
          async () => {
            assertWriter();
            await writer.recover();
            assertWriter();
          },
          { beforeStart: assertWriter, afterSettled: () => undefined },
        );
        try {
          await node.result;
        } finally {
          await node.done;
        }
      },
    });
    snapshot.assertCurrent();
    const excluded = new Set(
      [...snapshot.scenes].filter(([, scene]) => !scene.eligible).map(([id]) => id),
    );
    const latest = await latestSavedSessionFile(
      dir,
      this.#shutdown.signal,
      this.#history.views,
      excluded,
    );
    snapshot.assertCurrent();
    const confirmHistoryWinner = async (newEntry?: SessionEntry): Promise<void> => {
      const observed = await latestSavedSessionFile(
        dir,
        this.#shutdown.signal,
        this.#history.views,
        excluded,
      );
      snapshot.assertCurrent(newEntry);
      if (
        (latest === undefined) !== (observed === undefined) ||
        (latest !== undefined &&
          observed !== undefined &&
          (latest.id !== observed.id ||
            latest.dev !== observed.dev ||
            latest.ino !== observed.ino ||
            latest.size !== observed.size ||
            latest.mtimeMs !== observed.mtimeMs))
      )
        throw new ConfigError("最新历史来源或排序已变化，未选择旧现场。");
    };
    let selected:
      | { readonly id: string; readonly time: number; readonly scene?: ResumeSelectionScene }
      | undefined;
    const consider = (candidate: {
      id: string;
      time: number;
      scene?: ResumeSelectionScene;
    }): void => {
      if (
        selected === undefined ||
        candidate.time > selected.time ||
        (candidate.time === selected.time && candidate.id > selected.id)
      )
        selected = candidate;
    };
    for (const [id, scene] of snapshot.scenes)
      if (scene.eligible) consider({ id, time: scene.time, scene });
    if (latest !== undefined) {
      const scene = snapshot.scenes.get(latest.id);
      consider({
        id: latest.id,
        time: scene === undefined ? latest.mtimeMs : Math.max(latest.mtimeMs, scene.time),
        ...(scene === undefined ? {} : { scene }),
      });
    }
    if (selected === undefined) throw new ConfigError("尚无可恢复的普通会话。");
    const result =
      selected.scene === undefined ? await cold(selected.id) : await live(selected.scene);
    const added = result.selection === "cold" ? this.#sessions.get(result.session.id) : undefined;
    if (result.selection === "cold" && added === undefined)
      throw new ConfigError("冷恢复现场已变化，未选择旧现场。");
    await confirmHistoryWinner(added);
    result.assertCurrent();
    return result;
  }

  async #resume(
    sessionId: string | undefined,
    workspaceRoot: string,
    coldMode?: PermissionMode,
  ): Promise<ScoutSession> {
    this.#shutdown.signal.throwIfAborted();
    if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot)) {
      throw new ConfigError("恢复工作目录必须由调用客户端提供绝对路径。");
    }
    const dir = sessionsDir();
    const beforeRecovery = (entry: SessionEntry, assertCurrent: () => void) =>
      this.#restoreRoot(workspaceRoot, entry, assertCurrent);
    if (sessionId !== undefined) {
      // ID已知时从目录准备起受同ID队尾保护，exit不能空态早退。
      return this.#admission.restore(
        sessionId,
        async () => {
          if (this.#sessions.has(sessionId))
            return this.#restore(dir, sessionId, workspaceRoot, coldMode);
          await this.#history.writer(dir, sessionId).recover();
          const file = await findSavedSessionFile(
            dir,
            sessionId,
            this.#shutdown.signal,
            this.#history.views,
          );
          this.#shutdown.signal.throwIfAborted();
          if (file === undefined) throw new ConfigError(`会话不存在：${sessionId}`);
          return this.#restore(dir, sessionId, workspaceRoot, coldMode);
        },
        beforeRecovery,
      );
    }
    await this.#history.recoverPending(dir, this.#shutdown.signal);
    const latest = await latestSavedSessionFile(dir, this.#shutdown.signal, this.#history.views);
    this.#shutdown.signal.throwIfAborted();
    if (latest === undefined) throw new ConfigError("尚无保存的历史会话，没有可恢复的消息。");
    return this.#admission.restore(
      latest.id,
      () => this.#restore(dir, latest.id, workspaceRoot, coldMode),
      beforeRecovery,
    );
  }

  async #restoreRoot(
    workspaceRoot: string,
    active: SessionEntry | undefined,
    assertCurrent: () => void,
  ): Promise<string> {
    const session = active?.session,
      writer = active?.historyWriter;
    const assertOriginal = (): void => {
      this.#shutdown.signal.throwIfAborted();
      assertCurrent();
      if (
        active !== undefined &&
        (this.#sessions.get(active.session.id) !== active ||
          active.session !== session ||
          active.historyWriter !== writer)
      )
        throw new ConfigError("活动会话工作目录或现场归属不符，未恢复或迁移。");
    };
    assertOriginal();
    let canonical: string;
    try {
      canonical = await realpath(workspaceRoot);
      assertOriginal();
      const info = await stat(canonical);
      assertOriginal();
      if (!info.isDirectory()) throw new ConfigError(`恢复工作目录不是目录：${workspaceRoot}`);
    } catch (error) {
      assertOriginal();
      if (error instanceof ConfigError) throw error;
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "未知错误";
      throw new ConfigError(`恢复工作目录读取失败（${code}）：${workspaceRoot}`, { cause: error });
    }
    if (active !== undefined) {
      const ownedRoot = await realpath(active.session.workspaceRoot);
      assertOriginal();
      if (ownedRoot !== canonical)
        throw new ConfigError("活动会话工作目录或现场归属不符，未恢复或迁移。");
    }
    return canonical;
  }

  async #restore(
    dir: string,
    restoredId: string,
    workspaceRoot: string,
    coldMode?: PermissionMode,
    headless?: SessionHeadlessOptions,
    restoredActivityAt?: number,
  ): Promise<ScoutSession> {
    const active = this.#sessions.get(restoredId);
    const canonical = await this.#restoreRoot(workspaceRoot, active, () =>
      this.#admission.assertReady(restoredId),
    );
    if (active !== undefined) {
      this.#turns.assertReady(active);
      await this.#history.views.confirmFailed();
      this.#shutdown.signal.throwIfAborted();
      await this.#history.writer(dir, restoredId, active).recover();
      await this.#models.recover(active);
      this.#shutdown.signal.throwIfAborted();
      await appendSessionHistory(dir, restoredId, active, this.#shutdown.signal);
      this.#shutdown.signal.throwIfAborted();
      if (this.#sessions.get(restoredId) !== active)
        throw new ConfigError("活动会话归属已变化，恢复确认未完成。");
      await this.#compaction.finishPendingPost(active);
      this.#shutdown.signal.throwIfAborted();
      active.session.lastActivity = Date.now();
      return active.session;
    }
    await this.#history.views.confirmFailed();
    this.#shutdown.signal.throwIfAborted();
    await this.#history.writer(dir, restoredId).recover();
    const {
      items: envelopes,
      persistentView,
      legacyCompactCount,
      confirmedCompactCount,
      adoptions,
      hostContext,
      invalidHostContext,
      legacyExecutionOrigin,
      modelSelection,
    } = await loadModelHistory(
      dir,
      restoredId,
      this.#history.views,
      this.#history.writer(dir, restoredId),
    );
    this.#shutdown.signal.throwIfAborted();
    if (headless !== undefined) {
      if (hostContext === undefined) {
        if (legacyExecutionOrigin !== "exec")
          throw new ConfigError("原执行来源或宿主context未确认，历史保留，未补造来源。");
        // The original legacy cwd remains unknown; canonical is only this new restore scene.
      } else {
        if (hostContext.executionOrigin !== "exec")
          throw new ConfigError("原执行会话来源不符，未恢复为非交互执行。");
        const originalRoot = await realpath(hostContext.workspaceRoot);
        this.#shutdown.signal.throwIfAborted();
        if (originalRoot !== canonical)
          throw new ConfigError("原执行会话工作目录不匹配，未迁移或复用旧授权。");
      }
    } else if (invalidHostContext) {
      throw new SessionResumeWorkspaceError(
        "会话 " +
          resumeLabel(restoredId) +
          " 的原工作目录记录损坏或版本不受支持。可在 /sessions 查看原历史；如需在当前项目继续，请开新会话。",
      );
    } else if (hostContext !== undefined) {
      // The saved path is text evidence only. Resolve just the directory chosen by the caller.
      const expected = resumePathKey(hostContext.resumeWorkspaceRoot ?? hostContext.workspaceRoot);
      if (expected !== resumePathKey(canonical))
        throw new SessionResumeWorkspaceError(
          "会话 " +
            resumeLabel(restoredId) +
            " 的原工作目录是 " +
            resumeLabel(hostContext.workspaceRoot) +
            "。请在原项目中打开 Codant，再从 /sessions 选择该会话。项目已移动时可查看原历史、在新项目开新会话。",
        );
    }
    if (envelopes.length === 0)
      throw new ConfigError(`会话 ${restoredId} 没有可恢复的消息（会话为空）。`);
    // Restore real records only; request-view supplies temporary unknown results.
    // 尾扫最近压缩点：之前的行保留在文件里（审计），不进模型视图
    let viewStart = -1;
    for (let i = persistentView ? -1 : envelopes.length - 1; i >= 0; i -= 1) {
      if (envelopes[i]?.source === "compaction-summary") {
        viewStart = i;
        break;
      }
    }
    const view = viewStart === -1 ? envelopes : envelopes.slice(viewStart);
    if (
      !view.some((item) => !["system", "retained-injection", "model-repair"].includes(item.source))
    )
      throw new ConfigError(`会话 ${restoredId} 没有可恢复的真实消息。`);
    const session = await this.#starter.start(
      canonical,
      restoredId,
      headless,
      coldMode,
      restoredActivityAt,
    );
    this.#shutdown.signal.throwIfAborted();
    for (const item of view) {
      if (item.source === "system" && readTurnInterruption(item.message) === undefined) continue;
      const summarySource =
        typeof item.message.content === "string"
          ? item.message.content
          : item.message.content
              .filter((part) => part.type === "text")
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");
      session.history.push(
        messageOfEnvelope(
          item,
          !persistentView && item.source === "compaction-summary"
            ? summaryAsMessage(summarySource)
            : item.message,
        ),
      );
    }
    const entry = this.#sessions.get(session.id);
    if (entry !== undefined) {
      if (modelSelection !== undefined) entry.modelSelection = modelSelection;
      entry.persistedMessages = session.history.length;
      if (headless === undefined && hostContext !== undefined) entry.persistedContext = true;
      entry.legacyCompactCount = legacyCompactCount;
      if (confirmedCompactCount !== undefined) entry.confirmedCompactCount = confirmedCompactCount;
      entry.pendingCompactionAudits = adoptions;
      this.#compaction.projectAudit(entry);
      if (coldMode !== undefined) this.setPermissionMode(session.id, coldMode);
    }
    return session;
  }

  /** DDD10 空闲自退：已接受的会话操作数，包含执行中与排队中的工作。 */
  get activeTurns(): number {
    return this.#operations.active;
  }

  get hasActiveWork(): boolean {
    return (
      this.activeTurns > 0 ||
      this.#turns.hasActiveWork ||
      this.#lifecycle.hasActiveWork ||
      this.#toolReads.hasActiveWork ||
      this.#imageFiles.hasActiveWork ||
      this.#history.hasActiveWork ||
      this.#historyReaders.hasActiveWork ||
      this.#fileSuggestions.hasActiveWork ||
      this.#compaction.hasActiveWork ||
      this.#pendingAnts.size > 0
    );
  }

  get workspaceDiffSupported(): boolean {
    return this.#fileSuggestions.workspaceDiffSupported;
  }

  get(sessionId: string): { session: ScoutSession; scout: ChatAnt } | undefined {
    return this.#sessions.get(sessionId);
  }

  headlessResultOf(sessionId: string): SessionHeadlessResult | undefined {
    return this.#sessions.get(sessionId)?.headlessResult;
  }

  /** DDD21 C：委派桥注入（daemon 构造后调用；会话工蚁获得 spawn_ant/wait_ants）。 */
  setDelegateBridge(bridge: DelegateBridge): void {
    this.#delegateBridge = bridge;
  }

  setCollaborationBridge(bridge: CollaborationBridge): void {
    this.#collaborationBridge = bridge;
  }

  /** DDD22 B：技能配置注入（daemon 构造后调用；未调=技能禁用）。 */
  setSkillsConfig(config: SkillsRuntimeConfig): void {
    this.#skillsConfig = Object.freeze({
      ...config,
      disabled: Object.freeze([...config.disabled]),
    });
  }

  /** DDD23 C：MCP 管理器注入（daemon 构造后调用；未调=无 mcp__ 工具）。 */
  setMcpManager(manager: McpManager): void {
    this.#mcpManager = manager;
  }

  /** DDD27 B：代理环境变量注入（worker 沙箱 env 合并）。 */
  setProxyEnv(proxyEnv: Readonly<Record<string, string>>): void {
    this.#proxyEnv = proxyEnv;
  }

  /** DDD19 C 组：会话级授权证据库（审批包装写入；测试/诊断只读入口）。 */
  retainedContextOf(sessionId: string): RetainedContext | undefined {
    return this.#sessions.get(sessionId)?.retainedContext;
  }

  /** A terminal card is not proof that this turn's actual IO has settled. */
  captureTask(taskId: string): ReturnType<SessionTurnSupervisor["captureTask"]> {
    return this.#turns.captureTask(taskId);
  }

  interruptTask(
    taskId: string,
    reason: string,
  ): Promise<{ agentId: string; generation?: number }> | undefined {
    return this.#turns.interruptTask(taskId, reason);
  }

  /** Request acceptance is not proof that an in-flight model or delegated child has stopped. */
  async interrupt(sessionId: string): Promise<{ ok: boolean; status?: string; reason?: string }> {
    const entry = this.#sessions.get(sessionId);
    if (entry === undefined) return { ok: false, reason: "会话不存在" };
    return this.#turns.interrupt(entry);
  }

  /** 第三道闸 /refresh：清空已读状态。 */
  refresh(sessionId: string): Promise<boolean> {
    return this.#submissions.refresh(sessionId);
  }

  send(sessionId: string, text: string, options: SessionSendOptions = {}): Promise<string> {
    return this.#submissions.send(sessionId, text, options);
  }

  /** DDD21 C：委派桥（daemon 注入；未注入=会话工蚁不可拆解）。 */
  #delegateBridge: DelegateBridge | undefined;
  #collaborationBridge: CollaborationBridge | undefined;
  /** DDD22 B：技能配置（daemon 注入；未注入=禁用）。 */
  #skillsConfig: SkillsRuntimeConfig | undefined;
  /** DDD23 C：MCP 管理器（daemon 注入）。 */
  #mcpManager: McpManager | undefined;
  /** DDD27 B：代理环境变量（daemon 注入）。 */
  #proxyEnv: Readonly<Record<string, string>> | undefined;

  compact(
    sessionId: string,
    instructions?: string,
    options: { manual?: boolean; permissionCeiling?: PermissionMode } = {},
  ): Promise<{ compacted: boolean; warning?: string }> {
    if (Object.hasOwn(options, "permissionCeiling") || options.permissionCeiling !== undefined)
      options = Object.freeze({
        ...options,
        permissionCeiling: taskPermissionCeilingSchema.parse(options.permissionCeiling),
      });
    const entry = this.#sessions.get(sessionId);
    if (entry === undefined) return Promise.reject(new ConfigError(`会话不存在：${sessionId}`));
    const modeAdmission: SessionModeAdmission | undefined =
      entry.session.executionOrigin === "exec" ? undefined : { entry };
    try {
      return this.#admission.admit(
        sessionId,
        async () => {
          if (this.#sessions.get(sessionId) !== entry)
            throw new ConfigError("原压缩会话归属已变化，未创建任务。");
          this.#turns.assertReady(entry);
          this.#toolReads.assertSettled(entry.scout);
          this.#imageFiles.assertSettled(entry.scout);
          let result: { compacted: boolean; warning?: string } | undefined;
          try {
            await this.#turns.run(
              entry,
              async () => {
                result = await this.#compaction.compact(sessionId, instructions, options);
                return result.compacted ? "上下文压缩已采用" : (result.warning ?? "未压缩");
              },
              "compact",
              undefined,
              undefined,
              options.permissionCeiling,
              undefined,
              modeAdmission?.original,
            );
          } catch (error) {
            if (!result?.compacted) throw error;
            result.warning = [result.warning, `压缩已采用，执行收尾未确认：${String(error)}`]
              .filter(Boolean)
              .join("；");
          }
          if (result === undefined) throw new ConfigError("压缩操作未返回确认结果");
          return result;
        },
        {},
        false,
        modeAdmission,
      ).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** DDD13：轮前自动治理（microcompact→必要时 compact）。返回治理说明（无动作=undefined）。 */
  autoManageBeforeTurn(sessionId: string, contextWindow: number): Promise<string | undefined> {
    return this.#compaction.autoManageBeforeTurn(sessionId, contextWindow);
  }

  /** DDD13 C1：上下文构成（/context 可视化数据源；全为估算，只出数字不出内容）。 */
  contextBreakdown(sessionId: string): ReturnType<SessionCompaction["contextBreakdown"]> {
    return this.#compaction.contextBreakdown(sessionId);
  }

  /** Only selection observes this reversible pre-exit intent while the host revokes desktop access. */
  prepareSelectionExit(sessionId: string): () => void {
    this.#shutdown.signal.throwIfAborted();
    const token = {};
    const pending = this.#exitPreparations.get(sessionId) ?? new Set<object>();
    pending.add(token);
    this.#exitPreparations.set(sessionId, pending);
    this.#selectionExitRevision = {};
    return () => {
      if (!pending.delete(token)) return;
      if (pending.size === 0 && this.#exitPreparations.get(sessionId) === pending)
        this.#exitPreparations.delete(sessionId);
      this.#selectionExitRevision = {};
    };
  }

  exit(sessionId: string, canClose?: () => boolean): Promise<void> {
    if (this.#shutdown.signal.aborted)
      return this.#sessions.has(sessionId)
        ? Promise.reject(new ConfigError("会话停止已受理，原资源释放尚未确认。"))
        : Promise.resolve();
    this.#selectionExitRevision = {};
    const existing = this.#exits.get(sessionId);
    if (existing !== undefined) return existing;
    if (!this.#sessions.has(sessionId) && !this.#operations.hasQueued(sessionId))
      return Promise.resolve();
    const entry = this.#sessions.get(sessionId);
    if (canClose === undefined && entry !== undefined) this.#residency.seal(entry);
    let accept!: (result: Promise<void>) => void;
    let reject!: (error: unknown) => void;
    const exiting = new Promise<void>((resolve, fail) => {
      accept = resolve;
      reject = fail;
    });
    this.#exits.set(sessionId, exiting);
    this.#operations.notify(sessionId);
    const clear = (): void => {
      if (this.#exits.get(sessionId) === exiting) {
        this.#exits.delete(sessionId);
        this.#selectionExitRevision = {};
        this.#operations.notify(sessionId);
      }
    };
    void exiting.then(clear, clear);
    try {
      accept(
        (entry === undefined || canClose !== undefined
          ? Promise.resolve()
          : this.#models.recover(entry)
        ).then(() => this.#closer.enqueue(this.#operations, sessionId, canClose)),
      );
    } catch (error) {
      reject(error);
    }
    return exiting;
  }

  list(): {
    id: string;
    taskId?: string;
    workspaceRoot: string;
    idleMs: number;
    messageCount: number;
  }[] {
    return [...this.#sessions.values()].map((entry) => ({
      id: entry.session.id,
      ...(entry.session.taskId !== undefined ? { taskId: entry.session.taskId } : {}),
      workspaceRoot: entry.session.workspaceRoot,
      idleMs: Date.now() - entry.session.lastActivity,
      messageCount: entry.session.history.filter((m) => m.role === "user").length,
    }));
  }

  reapIdleAnt(ant: AntHandle, canReap: () => boolean): Promise<boolean> {
    const entry = [...this.#sessions.values()].find((value) => value.antId === ant.id);
    if (
      entry === undefined ||
      this.#operations.hasQueued(entry.session.id) ||
      this.#turns.hasEntry(entry) ||
      this.#exits.has(entry.session.id) ||
      this.deps.isSessionAttached?.(entry.session.id) === true ||
      !canReap()
    )
      return Promise.resolve(false);
    return this.exit(
      entry.session.id,
      () =>
        this.#sessions.get(entry.session.id) === entry &&
        this.deps.isSessionAttached?.(entry.session.id) !== true &&
        canReap(),
    ).then(() => !this.#sessions.has(entry.session.id));
  }

  sweepExpired(maxAgeDays = 30): Promise<number> {
    return this.#operations.own(() => sweepExpiredSessions(maxAgeDays));
  }
}

export { join };
