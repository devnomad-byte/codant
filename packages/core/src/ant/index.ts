export {
  AGENTS_MD_FILENAME,
  AGENTS_OVERRIDE_FILENAME,
  assembleSystemMessage,
  budgetFor,
  discoverProjectDoc,
  estimateTokens,
  findProjectRoot,
  trimHistory,
} from "./context.js";
export type { ContextBudget, ProjectDoc, ProjectDocConfig } from "./context.js";
export { DEFAULT_PROJECT_DOC_CONFIG } from "./context.js";
export { ExecutionLease } from "./execution-lease.js";
export { LifecycleHookOwner } from "./lifecycle-hook-owner.js";
export type { LifecycleHookSource } from "./lifecycle-hook-owner.js";
export type { ExecutionActivity, ExecutionEffect } from "./execution-lease.js";
export { ToolReadOwner } from "./tool-read.js";
export { displayToolPath, normalizeToolPathArguments } from "./tool-path-encoding.js";
export { TaskHistoryEncodedPathRedactor } from "./task-history-encoded-path.js";
export {
  executeScoutTool,
  grep,
  glob,
  list_dir,
  read_file,
  scoutToolSpecs,
  SCOUT_TOOLS,
} from "./tools.js";
export type { ScoutTool, ToolContext, ToolResult } from "./tools.js";
export { compileToolGlob, compileToolRegex } from "./tool-pattern.js";
export { DEFAULT_SCOUT_LIMITS, ReadFileState, SCOUT_PROMPT, ScoutAnt } from "./scout.js";
export type { MemorySummaryProvider } from "./scout.js";
export {
  appendPersist,
  atomicRewrite,
  ensurePairing,
  envelope,
  estimateHistoryTokens,
  loadFromFile,
  toModelMessages,
} from "./history-manager.js";
export type { HistoryEnvelope, HistorySource } from "./history-manager.js";
export { envelopesOf } from "./history-manager.js";
export { recordOf } from "./history-record.js";
export { projectAuditMessage, projectPersistedMessage, confirmMcpAudit } from "./mcp-audit.js";
export { createHuntPublicationPlan } from "./hunt-publication-plan.js";
export type { HuntPublicationPlan, HuntPublicationData } from "./hunt-publication-plan.js";
export type { HuntPublicationTarget } from "./hunt-publication-target.js";
export type { HuntPublicationInstallation } from "./hunt-candidate-publication.js";
export { SessionHistoryWriter } from "./session-history-writer.js";
export { SessionHistoryPersistence } from "./session-history-persistence.js";
export { stageMailboxDelivery } from "./worker-message.js";
export { collaborationToolSpecs, executeCollaborationTool } from "./collaboration.js";
export type { CollaborationBridge, CollaborationCaller } from "./collaboration.js";
export type { MailboxObserver } from "./mailbox.js";
export type { AntMailProjection } from "../context/ant-mail-context.js";
export { antMessageSchema } from "../context/ant-mail-context.js";
export { workerRequestMinimum } from "./worker-task.js";
export type { TaskContextStore } from "./task-context.js";
export { taskContextSourceSchema, taskContextViewSchema } from "../context/task-context-schema.js";
export type { TaskContextSource, TaskContextView } from "../context/task-context-schema.js";
export { compactionAttemptSchema } from "../context/compaction-attempt-schema.js";
export type { CompactionAttempt } from "../context/compaction-attempt-schema.js";
export { snapshotSession } from "./compact-session.js";
export type { WorkerTaskObservation } from "./worker-types.js";
export { taskSearchSettlements, taskUnsentTool } from "./task-search-evidence.js";
export { RetainedContext } from "./retained-context.js";
export { BUILTIN_CASTES, canUseTool, getCasteConfig } from "./caste.js";
export type { CasteConfig, ForkMode, SpawnPolicy } from "./caste.js";
export { AntRegistry } from "./registry.js";
export type { AntHandle, AntStatus, RegistryChange } from "./registry.js";
export type { RetainedFact, RetainedKind } from "./retained-context.js";
export type { ReadFileEntry, ScoutLimits } from "./scout.js";
export { SessionManager } from "./session.js";
export { SessionResumeWorkspaceError } from "./session-resume-error.js";
export { getSessionModelTarget, SessionModelSelectionError } from "./session-model-selection.js";
export type {
  SessionModelChoice,
  SessionModelSelectionInput,
  SessionModelSelectionView,
} from "./session-model-selection.js";
export { SessionUnavailableError } from "./session-permission-modes.js";
export type {
  SessionGuidanceConsumer,
  SessionGuidanceCloseReason,
  SessionGuidanceStatus,
} from "./session-guidance.js";
export type {
  SessionGuidanceSource,
  SessionGuidanceAdoption,
  SessionHistoryCheckpoint,
} from "../context/session-guidance-schema.js";
export type {
  SessionActivity,
  SessionActivityIdentity,
  SessionActivityInterruption,
} from "./session-activity.js";
export type {
  SessionTaskReceipt,
  SessionSubmissionOptions,
  SessionSubmissionResult,
  SessionSubmissionInput,
  SessionSubmissionAdmissionControls,
  SessionInputSource,
} from "./session-submissions.js";
export { SessionInitializationFileExists } from "./session-submissions.js";
export { SessionHistoryReader } from "./session-history-reader.js";
export type { HistoryReadPage } from "./session-history-reader.js";
export type { HistoryZhipuSource, HistoryZhipuSourceField } from "./history-zhipu-source-filter.js";
export { readHistoryCatalog } from "./history-catalog.js";
export type {
  HistoryCatalogOptions,
  HistoryCatalogPage,
  SavedHistoryKind,
} from "./history-catalog.js";
export type {
  ScoutSession,
  SessionHeadlessCompletion,
  SessionHeadlessValidation,
  SessionHeadlessUnverifiedReason,
  SessionHeadlessOptions,
  SessionHeadlessResult,
} from "./session-types.js";
export { isDroppableEvent, TurnEmitter, CompactEmitter, planIdentityOf } from "./events.js";
export type { SessionEvent, SessionEventType, SessionEventUsage, TurnEventSink } from "./events.js";
export {
  clearedResultPlaceholder,
  COMPACT_MAX_ATTEMPTS,
  COMPACT_TAIL_KEEP_TOKENS,
  COMPACT_THRESHOLD_RATIO,
  contextPressure,
  isClearedResult,
  MICRO_CLEAR_MIN_CHARS,
  MICRO_KEEP_RECENT_ROUNDS,
  MICRO_MIN_SAVING_TOKENS,
  MICROCOMPACT_RATIO,
  pruneToolResult,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_LIMIT,
  TOOL_RESULT_TAIL,
} from "./context-budget.js";
export type { ContextPressure, PressureInput } from "./context-budget.js";
export {
  atomicWrite,
  checkFreshness,
  executeEditFile,
  executeWriteFile,
  findEditMatch,
} from "./edit-tools.js";
export type { EditMatchResult, WriteToolContext } from "./edit-tools.js";
export {
  checkPermission,
  constrainPermissionMode,
  DEFAULT_PERMISSION_MODE,
  MODE_PROMPTS,
  PERMISSION_MODES,
  WORKER_PROMPT,
  workerToolSpecs,
} from "./permission.js";
export type { PermissionCheck, PermissionMode } from "./permission.js";
export { WorkerAnt, checkBashCommandPolicy } from "./worker.js";
export type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  BashPolicyDeps,
} from "./worker.js";
export { executeBash, executeWebFetch, isSafeCommand } from "./exec-tools.js";
export type { BashToolOptions } from "./exec-tools.js";

export type { InterruptUrgency } from "./interrupt.js";
export {
  interruptAnt,
  interruptMarker,
  broadcastInterrupt,
  INTERRUPTED_MARKER,
} from "./interrupt.js";
export type { InterruptContext } from "./interrupt.js";
export { memoryToolSpecsV2, executeMemoryToolV2 } from "./memory-tools.js";
export { reviewDiff, filterReviewForWorker } from "./soldier.js";
export {
  buildChangeDiff,
  diffLines,
  DIFF_MAX_LINES_PER_FILE,
  DIFF_MAX_TOTAL_CHARS,
} from "./review-diff.js";
export {
  DEFAULT_SCHEDULER_CONFIG,
  THRESHOLD_MAX,
  CIRCUIT_ALARM_THRESHOLD,
  ThresholdTable,
  circuitBreakerUntil,
  schedule,
  schedulerStatePath,
  stimulusOf,
  filesIntersect,
} from "./scheduler.js";
export type { AntKind, SchedulerConfig, ScheduleInput, ScheduleDecision } from "./scheduler.js";
export { delegateToolSpecs, executeDelegateTool } from "./delegate.js";
export type {
  DelegateBridge,
  DelegateContext,
  SubtaskHandle,
  SubtaskResult,
  RetrySubtaskInput,
  AbandonSubtaskInput,
  RetrySubtaskHandle,
  AbandonSubtaskHandle,
} from "./delegate.js";
export type { ReviewReport } from "./soldier.js";

export { QueenAnt } from "./queen.js";
export { Mailbox, MAX_MESSAGE_BYTES } from "./mailbox.js";
export type { AntMessage } from "./mailbox.js";
export { ClipboardImages, ClipboardImageFailure, readClipboardImage } from "./image-clipboard.js";
export { ImageFiles, ImageFileFailure } from "./image-files.js";
export { imageCommandPath, readWorkspaceImage } from "./image-file-input.js";
// DDD29：真实并行围猎（worktree 隔离+写端互斥）
export { WriteScopeRegistry, normalizeClaimPath } from "./write-scope.js";
export type { ScopeConflict } from "./write-scope.js";
export { captureWriteRoot, createWriteDomain, refreshWriteDomain } from "./write-domain.js";
export type { WriteDomain } from "./write-domain.js";
export {
  cleanupOrphanWorktrees,
  cleanupWorktree,
  mergeBack,
  prepareWorktree,
  worktreeRoot,
} from "./worktree.js";
export type { HuntWorktree, MergeBackResult } from "./worktree.js";
export { HuntArtifact } from "./hunt-artifact.js";
export type {
  HuntArtifactIdentity,
  HuntArtifactProvenance,
  HuntArtifactData,
} from "./hunt-artifact.js";
export { HuntGit } from "./hunt-git.js";
export { HuntGitInputs } from "./hunt-git-inputs.js";
export { HuntGitInventory } from "./hunt-git-inventory.js";
export { HuntSnapshot } from "./hunt-snapshot.js";
export type { HuntGitObjectRead } from "./hunt-snapshot-objects.js";
export type { HuntGitSource } from "./hunt-git.js";
// DDD30：高频小件
export { parsePlanArgs, renderPlan, UPDATE_PLAN_SPEC } from "./plan.js";
export type { PlanItem, PlanState, PlanStepStatus } from "./plan.js";
export { readPlanConfirmation, planOwnerKey } from "../context/plan-confirmation.js";
export type { PlanConfirmation, PlanOwner } from "../context/plan-confirmation.js";
export { readPlanHistory } from "./plan-history.js";
export type { PlanHistoryResult } from "./plan-history.js";
export { TaskHistoryReader } from "./task-history-reader.js";
export {
  taskHistoryKindSchema,
  taskHistoryReadResultSchema,
  taskHistoryReadInputSchema,
  taskHistoryFragmentSchema,
} from "../context/task-history-schema.js";
export type {
  TaskHistoryReadInput,
  TaskHistoryReadResult,
  TaskHistoryFragment,
} from "../context/task-history-schema.js";
export { readCompactionHistory } from "./compaction-history.js";
export type { CompactionUsageHistory, CompactionTicketMatch } from "./compaction-history.js";
export { workspaceDiff } from "./git-tools.js";
export type { WorkspaceDiffResult } from "./git-tools.js";
export type { HuntExecutionRoot } from "./hunt-execution-types.js";
export type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
export { HuntPreparationAction } from "./hunt-preparation-action.js";

export { HuntMergeCandidateProducer } from "./hunt-merge-candidate.js";
export type {
  HuntMergeCandidate,
  HuntCandidateData,
  HuntCandidateCheckRoot,
} from "./hunt-merge-candidate.js";
export type { HuntRetainedTree, HuntTreeEntry } from "./hunt-snapshot-retained.js";
export type { HuntMergeNode } from "./hunt-filesystem-three-way.js";

export { HuntChecks } from "./hunt-checks.js";
export { HuntCheckerHost, huntCheckerManifestSchema } from "./hunt-checker-host.js";
export { HuntCheckerHostSource, HuntCheckerHostRegistration } from "./hunt-checker-source.js";
export type { HuntChecksDeps, HuntValidationCertificate } from "./hunt-checks.js";
export type {
  FrozenHuntCheck,
  FrozenHuntCheckPlan,
  HuntCheckerRuntime,
} from "./hunt-check-plan.js";
export type { HuntCheckReceipt } from "./hunt-check-execution.js";

export { HuntRetainedArtifactLoader } from "./hunt-retained-artifact-loader.js";
export type {
  HuntColdArtifactInput,
  HuntColdFile,
  HuntColdOrigin,
  HuntColdSelection,
  HuntColdSelectionSource,
  HuntColdTree,
  HuntColdTreeEntry,
  HuntColdVersion,
} from "./hunt-cold-types.js";
export type { HuntPredecessorSeed } from "./hunt-predecessor.js";
export { TaskChangeStore } from "./task-change-store.js";
export type { TaskWriteReview } from "./task-change-query.js";
export { observeExecWrites } from "./exec-write-observation.js";
export {
  ExecArtifactPlan,
  ExecArtifactSelectionError,
  ExecArtifactVerification,
} from "./exec-artifact-check.js";
export { HuntCheckFiles } from "./hunt-check-files.js";
export type { PreparedTaskChange, PrepareTaskChange, ChangeContent } from "./task-change-store.js";
export { changeBytes } from "./task-change-files.js";
export {
  taskChangeListResultSchema,
  taskChangeReadResultSchema,
  taskChangeRowSchema,
  taskChangeIdentitySchema,
  taskChangeDeliverySchema,
  taskChangeProvenanceSchema,
  taskChangeStatsSchema,
} from "../context/task-change-schema.js";
export type {
  TaskChangeIdentity,
  TaskChangeDelivery,
  TaskChangeProvenance,
  TaskChangeContent,
  TaskChangeRow,
  TaskChangeStats,
  TaskChangeListInput,
  TaskChangeListResult,
  TaskChangeReadInput,
  TaskChangeReadResult,
} from "../context/task-change-schema.js";

export { HistorySource as LogicalHistorySource, historyLogicalInfo } from "./history-source.js";
export type { HistorySourceFiles } from "./history-source.js";
