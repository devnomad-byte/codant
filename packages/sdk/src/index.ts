export {
  createModelSetupClient,
  ModelSetupClientError,
  assertModelSetupFrame,
} from "@codant/api/model-setup-client";
export type { ModelSetupClient, ModelSetupClientConnection } from "@codant/api/model-setup-client";
export * from "@codant/api/model-setup-protocol";
export {
  createSessionModelClient,
  SessionModelClientError,
} from "@codant/api/session-model-client";
export type {
  SessionModelClient,
  SessionModelClientConnection,
} from "@codant/api/session-model-client";
export * from "@codant/api/session-model-protocol";
export { observeSessionInputViews } from "@codant/api/session-input-view-client";
export type {
  SessionInputViewConnection,
  SessionInputViewObserver,
  SessionInputViewHandlers,
} from "@codant/api/session-input-view-client";
export * from "@codant/api/session-input-view-protocol";
export { createSandboxClient } from "@codant/api/sandbox-client";
export type { SandboxClient, SandboxClientConnection } from "@codant/api/sandbox-client";
export type {
  SandboxStatusParams,
  SandboxStatusResponse,
  SandboxResourcesParams,
  SandboxResourcesResponse,
  SandboxResource,
} from "@codant/api/sandbox-protocol";
export { createLogClient } from "@codant/api/log-client";
export type { LogClient, LogClientConnection } from "@codant/api/log-client";
export {
  logStatusParamsSchema,
  logStatusResponseSchema,
  logListParamsSchema,
  logListResponseSchema,
  logReadParamsSchema,
  logReadResponseSchema,
} from "@codant/api/log-protocol";
export type {
  LogStatusResponse,
  LogListParams,
  LogListResponse,
  LogReadParams,
  LogReadResponse,
} from "@codant/api/log-protocol";
export { createTaskHistoryClient } from "@codant/api/task-history-client";
export { createTaskChangeClient } from "@codant/api/task-change-client";
export type { TaskChangeClient, TaskChangeClientConnection } from "@codant/api/task-change-client";
export {
  taskChangeListParamsSchema,
  taskChangeReadParamsSchema,
  taskChangeListResponseSchema,
  taskChangeReadResponseSchema,
} from "@codant/api/task-change-protocol";
export type {
  TaskChangeListParams,
  TaskChangeReadParams,
  TaskChangeListResponse,
  TaskChangeReadResponse,
  TaskChangeEntry,
} from "@codant/api/task-change-protocol";
export {
  deriveWorkspaceDiffStats,
  summarizeWorkspaceDiffStats,
} from "@codant/api/workspace-diff-stats";
export type {
  WorkspaceDiffStats,
  WorkspaceDiffStatsSummary,
} from "@codant/api/workspace-diff-stats";
export type {
  TaskHistoryClient,
  TaskHistoryClientConnection,
} from "@codant/api/task-history-client";
export {
  taskCatalogParamsSchema,
  taskCatalogResponseSchema,
  taskHistoryParamsSchema,
  taskHistoryResponseSchema,
  taskHistorySourceParamsSchema,
  taskHistorySourceResponseSchema,
} from "@codant/api/task-history-protocol";
export type {
  TaskCatalogParams,
  TaskCatalogResponse,
  TaskHistoryParams,
  TaskHistoryResponse,
  TaskHistorySourceParams,
  TaskHistorySourceResponse,
  TaskHistoryBrowseParams,
  TaskHistoryBrowseResponse,
} from "@codant/api/task-history-protocol";
export {
  approvalNoticeSchema,
  approvalNoticeLegacySchema,
  approvalClosedNotificationSchema,
  approvalSubscribeParamsSchema,
  approvalSubscribeResponseSchema,
} from "@codant/api/approval-notice-protocol";
export type {
  ApprovalNotice,
  ApprovalClosedNotification,
} from "@codant/api/approval-notice-protocol";

export { createSkillClient } from "@codant/api/skill-client";
export { createNetworkClient, NetworkClientError } from "@codant/api/network-client";
export type { NetworkClient, NetworkClientConnection } from "@codant/api/network-client";
export type {
  NetworkStatusParams,
  NetworkStatusResponse,
  NetworkStatusResult,
  NetworkStatusMetadata,
} from "@codant/api/network-protocol";
export type { SkillClient, SkillClientConnection } from "@codant/api/skill-client";
export { createMcpClient, McpClientError, McpRpcError } from "@codant/api/mcp-client";
export type { McpClient, McpClientConnection } from "@codant/api/mcp-client";
export type {
  McpServerSummary,
  McpToolSummary,
  McpListResponse,
  McpToolsResponse,
  McpOperationResponse,
  McpReloadResponse,
  McpViewIdentity,
} from "@codant/api/mcp-protocol";
export type {
  SkillCatalogRecord,
  SkillCatalogItem,
  SkillsCatalogParams,
  SkillsCatalogResponse,
  SkillsSetParams,
  SkillsSetResponse,
} from "@codant/api/skills-protocol";
export { createExecClient, ExecClientError } from "@codant/api/exec-client";
export type { ExecClient, ExecTransport } from "@codant/api/exec-client";
export type {
  ExecRequestInput,
  ExecRequest,
  ExecResult,
  ExecMode,
  ExecImage,
  ExecEvent,
} from "@codant/api/exec-protocol";
export {
  createSessionImageClient,
  SessionImageClientError,
} from "@codant/api/session-image-client";
export type { SessionImageClient, SessionImageConnection } from "@codant/api/session-image-client";
export type { InputImage } from "@codant/api/image-input-protocol";
export type {
  SessionSendV6Params,
  SessionSendV6Response,
  SessionTaskAcceptedNotification,
} from "@codant/api/protocol";

export { createHuntClient, HuntClientError } from "@codant/api/hunt-client";
export type { HuntClient, HuntClientConnection } from "@codant/api/hunt-client";
export { HUNT_PROTOCOL_VERSION, huntSubmitParamsSchema } from "@codant/api/hunt-protocol";
export type { HuntSubmitParams } from "@codant/api/hunt-protocol";
export { createHuntArtifactClient } from "@codant/api/hunt-artifact-client";
export type { HuntArtifactClient, HuntArtifactConnection } from "@codant/api/hunt-artifact-client";
export type {
  TaskArtifactListParams,
  TaskArtifactListResponse,
  TaskArtifactReadParams,
  TaskArtifactReadResponse,
} from "@codant/api/hunt-artifact-protocol";

export { DAILY_PROTOCOL_VERSION } from "@codant/api/daily-protocol";
export { initializeV13ResponseSchema } from "@codant/api/protocol";
export { negotiateSessionProtocol } from "@codant/api/session-handshake";
export {
  createSessionQueueClient,
  SessionQueueClientError,
} from "@codant/api/session-queue-client";
export type {
  SessionQueueClient,
  SessionQueueClientConnection,
} from "@codant/api/session-queue-client";
export { createSessionQueueBodyClient } from "@codant/api/session-queue-body-client";
export type { SessionQueueBodyClient } from "@codant/api/session-queue-body-client";
export type {
  QueuedInputBody,
  QueuedInputSnapshot,
  QueueUploadTarget,
  SavedQueueInput,
  SavedQueuePage,
  SessionQueueCommand,
} from "@codant/api/session-queue-protocol";

export { sessionSendV13ParamsSchema } from "@codant/api/daily-input-protocol";
export type {
  AttachmentFileVersion,
  FileAttachmentFact,
  SessionFileReference,
  SessionInitOperation,
  SessionSendV13Params,
} from "@codant/api/daily-input-protocol";

export { planIdentitySchema, sessionEventV13NotificationSchema } from "@codant/api/protocol";
export type { PlanIdentityWire, SessionEventWire } from "@codant/api/protocol";

export { createFileSuggestionClient } from "@codant/api/file-suggestion-client";
export type {
  FileSuggestionClient,
  FileSuggestionConnection,
} from "@codant/api/file-suggestion-client";
export type {
  SessionFileSuggestionsParams,
  SessionFileSuggestionsResponse,
} from "@codant/api/file-suggestion-protocol";

export { createPlanClient } from "@codant/api/plan-client";
export type { PlanClient, PlanClientConnection } from "@codant/api/plan-client";
export { taskPlanParamsSchema, taskPlanResponseSchema } from "@codant/api/task-plan-protocol";
export type { TaskPlanParams, TaskPlanResponse } from "@codant/api/task-plan-protocol";
export {
  sessionPlanParamsSchema,
  sessionPlanResponseSchema,
} from "@codant/api/session-plan-protocol";
export type { SessionPlanParams, SessionPlanResponse } from "@codant/api/session-plan-protocol";
export {
  taskObserveParamsSchema,
  taskObserveResponseSchema,
  taskUnobserveResponseSchema,
  taskEventNotificationSchema,
} from "@codant/api/task-observe-protocol";
export type {
  TaskObserveParams,
  TaskObserveResponse,
  TaskEventNotification,
} from "@codant/api/task-observe-protocol";

export { createUsageClient } from "@codant/api/usage-client";
export type { UsageClient, UsageClientConnection } from "@codant/api/usage-client";
export {
  sessionUsageParamsSchema,
  sessionUsageResponseSchema,
} from "@codant/api/session-usage-protocol";
export type {
  SessionUsageParams,
  SessionUsageResponse,
  SessionUsageCursor,
  SessionUsageContext,
} from "@codant/api/session-usage-protocol";

export { createWorkspaceDiffClient } from "@codant/api/workspace-diff-client";
export type {
  WorkspaceDiffClient,
  WorkspaceDiffClientConnection,
} from "@codant/api/workspace-diff-client";
export {
  sessionWorkspaceDiffParamsSchema,
  sessionWorkspaceDiffResponseSchema,
} from "@codant/api/workspace-diff-protocol";
export type {
  SessionWorkspaceDiffParams,
  SessionWorkspaceDiffResponse,
} from "@codant/api/workspace-diff-protocol";
export { WorkspaceDiffDecoder } from "@codant/api/workspace-diff-decoder";
export type { WorkspaceDiffDecodedRecord } from "@codant/api/workspace-diff-decoder";

export { createModelStatusClient } from "@codant/api/model-status-client";
export { modelTestParamsSchema, modelTestResponseSchema } from "@codant/api/protocol";
export type { ModelTestParams, ModelTestResponse } from "@codant/api/protocol";
export type { ModelStatusClient, ModelStatusConnection } from "@codant/api/model-status-client";
export {
  modelListDetailedResponseSchema,
  modelListPageParamsSchema,
  modelListPageResponseSchema,
  modelListResponseSchema,
} from "@codant/api/model-list-protocol";
export type {
  ModelListResponse,
  ModelListItem,
  ModelListPageParams,
  ModelListPageResponse,
} from "@codant/api/model-list-protocol";
export { createModelDiscoveryClient } from "@codant/api/model-discovery-client";
export type {
  ModelDiscoveryClient,
  ModelDiscoveryConnection,
} from "@codant/api/model-discovery-client";
export {
  modelDiscoverParamsSchema,
  modelDiscoverResponseSchema,
} from "@codant/api/model-discovery-protocol";
export type {
  ModelDiscoverParams,
  ModelDiscoverResponse,
} from "@codant/api/model-discovery-protocol";
export {
  initializeModelDiscoveryParamsSchema,
  initializeModelDiscoveryResponseSchema,
} from "@codant/api/protocol";

export { hookDiagnosticNotificationSchema } from "@codant/api/hook-diagnostic-protocol";
export type { HookDiagnosticNotification } from "@codant/api/hook-diagnostic-protocol";

export { ModelCapacityClient } from "@codant/api/model-capacity-client";
export type {
  ModelCapacityConnection,
  ModelCapacityState,
} from "@codant/api/model-capacity-client";
export {
  modelCapacityParamsSchema,
  modelCapacityResponseSchema,
  modelCapacityChangedSchema,
  modelCapacityProbeParamsSchema,
  modelCapacityProbeStatusParamsSchema,
  modelCapacityProbeResponseSchema,
} from "@codant/api/model-capacity-protocol";
export type {
  ModelCapacityActivity,
  ModelCapacityParams,
  ModelCapacityResponse,
  ModelCapacityGroup,
  ModelCapacityRequest,
  ModelCapacityProbeParams,
  ModelCapacityProbeReceipt,
  ModelCapacityProbeResponse,
} from "@codant/api/model-capacity-protocol";
export { readSessionHistoryPage } from "@codant/api/history-attachment-client";
export {
  sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponseSchema,
} from "@codant/api/history-attachment-protocol";
export type {
  SessionHistoryBrowseResponse,
  SessionHistoryAttachmentReadParams,
  SessionHistoryAttachmentReadResponse,
} from "@codant/api/history-attachment-protocol";

export { createMemoryUsageClient } from "@codant/api/memory-usage-client";
export type { MemoryUsageClient, MemoryUsageConnection } from "@codant/api/memory-usage-client";
export {
  memoryUsageParamsSchema,
  memoryUsageResponseSchema,
} from "@codant/api/memory-usage-protocol";
export type {
  MemoryUsageParams,
  MemoryUsageResponse,
  MemoryUsageEntry,
} from "@codant/api/memory-usage-protocol";
export {
  initializeMemoryUsageParamsSchema,
  initializeMemoryUsageResponseSchema,
} from "@codant/api/protocol";

export { createDesktopClient } from "@codant/api/desktop-client";
export { createCommandRuleClient } from "@codant/api/command-rule-client";
export type { CommandRuleClient, CommandRuleConnection } from "@codant/api/command-rule-client";
export * from "@codant/api/command-rule-protocol";
export type { DesktopClient, DesktopConnection } from "@codant/api/desktop-client";
export * from "@codant/api/desktop-protocol";
export {
  initializeDesktopParamsSchema,
  initializeDesktopResponseSchema,
  initializeCommandRulesParamsSchema,
  initializeCommandRulesResponseSchema,
} from "@codant/api/protocol";
