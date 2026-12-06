import {
  sessionOutputEnableParamsSchema,
  sessionOutputEnableResponseSchema,
  sessionOutputReadParamsSchema,
  sessionOutputReadResponseSchema,
  sessionOutputReadyNotificationSchema,
} from "./session-output-protocol.js";
import {
  desktopTargetsParamsSchema,
  desktopTargetsResponseSchema,
  desktopGrantParamsSchema,
  desktopAccessStatusSchema,
  desktopStatusParamsSchema,
  desktopStatusResponseSchema,
  desktopRevokeParamsSchema,
} from "./desktop-protocol.js";
import {
  sessionCatalogParamsSchema,
  sessionCatalogResponseSchema,
  sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryReadParamsSchema,
  sessionHistoryReadResponseSchema,
  sessionHistoryCloseParamsSchema,
  sessionHistoryCloseResponseSchema,
} from "./session-history-protocol.js";
export {
  sessionCatalogParamsSchema,
  sessionCatalogResponseSchema,
  sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryReadParamsSchema,
  sessionHistoryReadResponseSchema,
  sessionHistoryCloseParamsSchema,
  sessionHistoryCloseResponseSchema,
} from "./session-history-protocol.js";
export type {
  SessionCatalogParams,
  SessionCatalogResponse,
  SessionHistoryOpenResponse,
  SessionHistoryReadResponse,
  SessionHistoryCloseResponse,
} from "./session-history-protocol.js";
import { sandboxSchemas } from "./sandbox-protocol.js";
import {
  initializeSessionModelParamsSchema,
  initializeSessionModelResponseSchema,
  initializeModelSetupParamsSchema,
  initializeModelSetupResponseSchema,
  initializeSearchStatusParamsSchema,
  initializeSearchStatusResponseSchema,
  initializeSearchStatusExecParamsSchema,
  initializeSearchStatusExecResponseSchema,
} from "./protocol-initialization.js";
export {
  initializeSessionModelParamsSchema,
  initializeSessionModelResponseSchema,
  initializeModelSetupParamsSchema,
  initializeModelSetupResponseSchema,
  initializeSearchStatusParamsSchema,
  initializeSearchStatusResponseSchema,
  initializeSearchStatusExecParamsSchema,
  initializeSearchStatusExecResponseSchema,
} from "./protocol-initialization.js";
import { logSchemas } from "./log-protocol.js";
import {
  approvalClosedNotificationSchema,
  approvalSubscribeParamsSchema,
  approvalSubscribeResponseSchema,
} from "./approval-notice-protocol.js";
import { z } from "zod";
import {
  sessionHistoryImageParamsSchema,
  sessionHistoryImageResponseSchema,
} from "./history-attachment-protocol.js";
import { modelListParamsSchema, modelListResponseSchema } from "./model-list-protocol.js";
export {
  modelListParamsSchema,
  modelListItemSchema,
  modelListResponseSchema,
} from "./model-list-protocol.js";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";
import { actionProtocolSchemas, featureProtocolSchemas } from "./feature-protocol-registry.js";
import {
  planIdentitySchema,
  sessionEventNotificationSchema,
  sessionEventV13NotificationSchema,
} from "./session-event-protocol.js";
export {
  GIT_CONTEXT_UNAVAILABLE_SUMMARY,
  sessionEventTypeSchema,
  sessionEventNotificationSchema,
  sessionEventV13NotificationSchema,
  planIdentitySchema,
} from "./session-event-protocol.js";
export type { PlanIdentityWire, SessionEventWire } from "./session-event-protocol.js";
export {
  sessionFileSuggestionsParamsSchema,
  sessionFileSuggestionsResponseSchema,
} from "./file-suggestion-protocol.js";
export type {
  SessionFileSuggestionsParams,
  SessionFileSuggestionsResponse,
} from "./file-suggestion-protocol.js";
export { sessionSendV13ParamsSchema } from "./daily-input-protocol.js";
export type {
  AttachmentFileVersion,
  FileAttachmentFact,
  SessionFileReference,
  SessionInitOperation,
  SessionSendV13Params,
} from "./daily-input-protocol.js";
export {
  HUNT_PROTOCOL_VERSION,
  HUNT_PLAN_CAPABILITY,
  huntSubmitParamsSchema,
  huntPlanCapabilitySchema,
} from "./hunt-protocol.js";
export type { HuntSubmitParams } from "./hunt-protocol.js";
import { IMAGE_COUNT, inputImageSchema } from "./image-input-protocol.js";
import {
  skillsListParamsSchema,
  skillsListResponseSchema,
  skillsToggleParamsSchema,
  skillsToggleResponseSchema,
} from "./skills-protocol.js";
export {
  skillsListParamsSchema,
  skillsListResponseSchema,
  skillsToggleParamsSchema,
  skillsToggleResponseSchema,
} from "./skills-protocol.js";
import {
  sessionTaskAcceptedNotificationSchema,
  sessionSendV6ParamsSchema,
  sessionSendV6ResponseSchema,
} from "./submission-protocol.js";
export {
  sessionTaskAcceptedNotificationSchema,
  sessionSendV6ParamsSchema,
  sessionSendV6ResponseSchema,
} from "./submission-protocol.js";
export type {
  SessionTaskAcceptedNotification,
  SessionSendV6Params,
  SessionSendV6Response,
} from "./submission-protocol.js";
import {
  schedulerStatusParamsSchema,
  schedulerStatusResponseSchema,
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";
export {
  schedulerStatusParamsSchema,
  schedulerStatusResponseSchema,
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";
export type {
  SchedulerStatusParams,
  SchedulerStatusResponse,
  TaskInspectParams,
  TaskInspectResponse,
  TaskEvidenceParams,
  TaskEvidenceResponse,
  QueryTaskSummary,
  TaskQueryRecord,
} from "./scheduler-protocol.js";

import {
  initializeParamsSchema,
  initializeModelDiscoveryParamsSchema,
  initializeModelDiscoveryResponseSchema,
  initializeResponseSchema,
  initializeV2ResponseSchema,
  initializeV3ResponseSchema,
  initializeV4ResponseSchema,
  initializeV5ResponseSchema,
  initializeV6ResponseSchema,
  initializeV7ResponseSchema,
  initializeV8ResponseSchema,
  initializeV9ResponseSchema,
  initializeV10ResponseSchema,
  initializeV11ResponseSchema,
  initializeV12ResponseSchema,
  initializeV13ResponseSchema,
  initializeCeilingParamsSchema,
  initializeCeilingResponseSchema,
  initializeInputQueueResponseSchema,
  initializeModelCapacityParamsSchema,
  initializeModelCapacityResponseSchema,
  initializeTaskHistoryParamsSchema,
  initializeTaskHistoryResponseSchema,
  initializeTaskChangesParamsSchema,
  initializeDesktopParamsSchema,
  initializeDesktopResponseSchema,
  initializeCommandRulesParamsSchema,
  initializeCommandRulesResponseSchema,
  initializeMemoryUsageParamsSchema,
  initializeMemoryUsageResponseSchema,
  initializeTaskChangesResponseSchema,
} from "./protocol-initialization.js";
export {
  PROTOCOL_VERSION,
  ATTACH_PROTOCOL_VERSION,
  SHUTDOWN_PROTOCOL_VERSION,
  HISTORY_PROTOCOL_VERSION,
  MEMORY_PROTOCOL_VERSION,
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  SERVER_VERSION,
  CAPABILITIES,
  initializeModelDiscoveryParamsSchema,
  initializeModelDiscoveryResponseSchema,
  initializeTaskHistoryParamsSchema,
  initializeTaskHistoryResponseSchema,
  initializeTaskChangesParamsSchema,
  initializeDesktopParamsSchema,
  initializeDesktopResponseSchema,
  initializeCommandRulesParamsSchema,
  initializeCommandRulesResponseSchema,
  initializeMemoryUsageParamsSchema,
  initializeMemoryUsageResponseSchema,
  initializeTaskChangesResponseSchema,
  ATTACH_CAPABILITIES,
  SHUTDOWN_CAPABILITIES,
  HISTORY_CAPABILITIES,
  MEMORY_CAPABILITIES,
  SCHEDULER_CAPABILITIES,
  SKILLS_CAPABILITIES,
  MCP_CAPABILITIES,
  IMAGE_CAPABILITIES,
  NETWORK_CAPABILITIES,
  HUNT_CAPABILITIES,
  initializeParamsSchema,
  initializeResponseSchema,
  initializeV2ResponseSchema,
  initializeV3ResponseSchema,
  initializeV4ResponseSchema,
  initializeV5ResponseSchema,
  initializeV6ResponseSchema,
  initializeV7ResponseSchema,
  initializeV8ResponseSchema,
  initializeV9ResponseSchema,
  initializeV10ResponseSchema,
  initializeV11ResponseSchema,
  initializeV12ResponseSchema,
  initializeV13ResponseSchema,
} from "./protocol-initialization.js";
export { EXEC_PROTOCOL_VERSION } from "./exec-protocol.js";
export { IMAGE_PROTOCOL_VERSION } from "./session-input-protocol.js";
export { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
export { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";

export const requestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.string().min(1).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export const pingParamsSchema = z.strictObject({});
export const shutdownParamsSchema = z.strictObject({ instanceId: z.string().min(1) });
export const shutdownResponseSchema = z.strictObject({
  accepted: z.literal(true),
  instanceId: z.string().min(1),
});
export const pingResponseSchema = z.strictObject({ instanceId: z.string().min(1) });
export const responseSchema = z.union([
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.string(), result: z.unknown() }),
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: z.string().nullable(),
    error: z.strictObject({
      code: z.number().int(),
      message: z.string(),
      data: z.unknown().optional(),
    }),
  }),
]);

// —— DDD 04：总线与任务卡。视图 schema 与 @codant/core/bus 公共类型对齐，漂移由 T17 契约测试把守；
// 本文件是浏览器兼容入口，不 import core（枚举字面量在两侧各自书写）。 ——
export const pheromoneTypeSchema = z.enum(["alarm", "intent", "doubt", "trail", "success"]);
export const taskStatusSchema = z.enum([
  "pending",
  "claimed",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export const taskCardSchema = z.strictObject({
  id: z.string().min(1),
  rootTaskId: z.string().min(1),
  parentTaskId: z.string().min(1).optional(),
  title: z.string(),
  acceptance: z.string(),
  status: taskStatusSchema,
  dependencies: z.array(z.string().min(1)),
  acceptanceMet: z.boolean(),
  acceptanceEvidence: z.string().optional(),
  failure: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export const signalViewSchema = z.strictObject({
  id: z.string().min(1),
  type: pheromoneTypeSchema,
  depositor: z.string().min(1),
  amount: z.number().int(),
  depositedAt: z.number().int(),
  expiresAt: z.number().int(),
  note: z.string().optional(),
  resolved: z.strictObject({ by: z.string().min(1), at: z.number().int() }).optional(),
});
export const leaseViewSchema = z.strictObject({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  generation: z.number().int(),
  expiresAt: z.number().int(),
});
export const taskSubmitResponseSchema = z.strictObject({
  taskId: z.string().min(1),
  rootTaskId: z.string().min(1),
});
export const taskGetParamsSchema = z.strictObject({ taskId: z.string().min(1) });
export const taskGetResponseSchema = z.strictObject({
  task: taskCardSchema,
  lease: leaseViewSchema.optional(),
  signals: z.array(signalViewSchema),
});
export const taskListParamsSchema = z.strictObject({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export const taskListResponseSchema = z.strictObject({
  data: z.array(taskCardSchema),
  nextCursor: z.string().min(1).optional(),
});
export const taskCancelParamsSchema = z.strictObject({
  taskId: z.string().min(1),
  reason: z.string().optional(),
});
export const taskCancelResponseSchema = z.strictObject({ ok: z.literal(true) });
export const agentRecordSchema = z.strictObject({
  id: z.string().min(1),
  caste: z.string(),
  status: z.enum(["idle", "busy", "stopped"]),
  currentTaskId: z.string().min(1).optional(),
  heartbeatAt: z.number().int(),
});
export const busStateParamsSchema = z.strictObject({ taskId: z.string().min(1).optional() });
export const busStateResponseSchema = z.strictObject({
  tasks: z.array(taskCardSchema),
  signals: z.array(
    z.strictObject({
      taskId: z.string().min(1),
      type: pheromoneTypeSchema,
      effective: z.number().int(),
      count: z.number().int(),
    }),
  ),
  agents: z.array(agentRecordSchema),
  lastSeq: z.number().int(),
});
export const busSubscribeParamsSchema = z.strictObject({
  fromSeq: z.number().int().min(1).optional(),
});
export const busSubscribeResponseSchema = z.strictObject({ lastSeq: z.number().int() });
// —— DDD 05 v1.2：模型方法族 ——
export const modelTestParamsSchema = z.strictObject({
  model: z.string().min(1).optional(),
  check: z.literal("vision").optional(),
});
export const smokeCheckSchema = z.strictObject({
  check: z.enum(["plain", "streaming", "tool_use", "json_mode", "vision"]),
  status: z.enum(["pass", "fail", "timeout"]),
  latencyMs: z.number().int(),
  model: z.string().optional(),
  detail: z.string().optional(),
});
export const modelTestResponseSchema = z.strictObject({
  model: z.string(),
  checks: z.array(smokeCheckSchema),
});
export type ModelTestParams = z.infer<typeof modelTestParamsSchema>;
export type ModelTestResponse = z.infer<typeof modelTestResponseSchema>;
export const busEventNotificationSchema = z.strictObject({
  seq: z.number().int().min(1),
  kind: z.enum([
    "task/created",
    "task/accepted",
    "task/statusChanged",
    "task/cancelled",
    "lease/claimed",
    "lease/renewed",
    "lease/released",
    "lease/expired",
    "signal/deposited",
    "signal/rejected",
    "signal/resolved",
    "agent/registered",
    "agent/statusChanged",
  ]),
  emittedAt: z.number().int(),
  taskId: z.string().min(1).optional(),
  rootTaskId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  status: taskStatusSchema.optional(),
  generation: z.number().int().optional(),
  signalId: z.string().min(1).optional(),
  signalType: pheromoneTypeSchema.optional(),
  amount: z.number().int().optional(),
  note: z.string().optional(),
  reason: z
    .enum([
      "staleLease",
      "depositLimit",
      "invalidTaskState",
      "dependencyNotMet",
      "cursorTooOld",
      "unknownScenario",
    ])
    .optional(),
  message: z.string().optional(),
});
export type InitializeParams = z.infer<typeof initializeParamsSchema>;
export type InitializeResponse = z.infer<typeof initializeResponseSchema>;
export type PingResponse = z.infer<typeof pingResponseSchema>;
export type TaskCardWire = z.infer<typeof taskCardSchema>;
export type SignalViewWire = z.infer<typeof signalViewSchema>;
export type LeaseViewWire = z.infer<typeof leaseViewSchema>;
export type TaskGetResponse = z.infer<typeof taskGetResponseSchema>;
export type TaskListResponse = z.infer<typeof taskListResponseSchema>;
export type BusStateResponse = z.infer<typeof busStateResponseSchema>;
export type BusEventWire = z.infer<typeof busEventNotificationSchema>;
export type TaskSubmitParams = z.infer<typeof taskSubmitParamsSchema>;

export const taskSubmitParamsSchema = z.strictObject({
  title: z.string().min(1),
  acceptance: z.string().optional(),
  mockScenario: z.string().min(1).optional(),
  real: z.boolean().optional(),
  cwd: z.string().min(1).optional(),
});
export const sessionStartParamsSchema = z.strictObject({ cwd: z.string().min(1) });
export const sessionStartResponseSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionAttachParamsSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionAttachResponseSchema = z.strictObject({
  sessionId: z.string().min(1),
  status: z.enum(["busy", "idle"]),
  mode: z.enum(["plan", "confirm", "auto", "full"]),
});
export const sessionWorkspaceMatchParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  workspaceRoot: z.string().min(1).max(4096),
});
export const sessionWorkspaceMatchResponseSchema = z.strictObject({ matches: z.boolean() });
export const sessionStateNotificationSchema = z.discriminatedUnion("status", [
  sessionAttachResponseSchema,
  z.strictObject({ sessionId: z.string().min(1), status: z.literal("unavailable") }),
]);
export type SessionAttachResponse = z.infer<typeof sessionAttachResponseSchema>;
export type SessionStateNotification = z.infer<typeof sessionStateNotificationSchema>;
export type InitializeV2Response = z.infer<typeof initializeV2ResponseSchema>;
export const sessionSendParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  text: z.string().min(1),
  images: z.array(inputImageSchema).max(IMAGE_COUNT).optional(),
});
export const sessionSendResponseSchema = z.strictObject({
  reply: z.string(),
  /** DDD13：压缩压力（usage 回填或估算）。 */
  pressure: z
    .strictObject({
      ratio: z.number(),
      source: z.enum(["usage", "estimate"]),
    })
    .optional(),
});
export const sessionRefreshParamsSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionRefreshResponseSchema = z.strictObject({ ok: z.literal(true) });
export const sessionExitParamsSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionResumeParamsSchema = z.strictObject({
  sessionId: z.string().min(1).optional(),
});
export const sessionResumeV4ParamsSchema = sessionResumeParamsSchema.extend({
  cwd: z.string().min(1),
});
export const sessionResumeResponseSchema = z.strictObject({
  sessionId: z.string().min(1),
  restored: z.number().int(),
  // TUI 回放尾部（DDD11）：user/assistant 各取 content 截断 200 字符，≤8 条。
  preview: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string() })),
});
/** Explicit opt-in: a live selection is not a history or original-turn settlement receipt. */
export const sessionResumeSelectionResponseSchema = sessionResumeResponseSchema.extend({
  selection: z.enum(["live", "cold"]),
});
// DDD11：历史会话列表（最近在前，≤20 条）。
export const sessionCompactParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  instructions: z.string().optional(),
});
export const sessionCompactCeilingParamsSchema = sessionCompactParamsSchema.extend({
  permissionCeiling: permissionCeilingSchema.optional(),
});
/** DDD17：蚁群事件订阅（fromSeq 可选——重连续订；缺省=从当下起）。 */
export const swarmSubscribeParamsSchema = z.strictObject({
  fromSeq: z.number().int().min(0).optional(),
});
export const sessionCompactResponseSchema = z.strictObject({
  compacted: z.boolean(),
  note: z.string(),
  warning: z.string().optional(),
});

export const sessionContextParamsSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionContextResponseSchema = z.strictObject({
  systemEstimate: z.number().int(),
  historyTokens: z.number().int(),
  toolResults: z.number().int(),
  clearedResults: z.number().int(),
  usedTokens: z.number().int(),
  contextWindow: z.number().int(),
  ratio: z.number(),
  source: z.enum(["usage", "estimate"]),
  /** DDD19 B3：成功压缩次数（后端唯一事实源）。 */
  compactCount: z.number().int(),
});

export const sessionListParamsSchema = z.strictObject({});
export const sessionListResponseSchema = z.strictObject({
  sessions: z.array(
    z.strictObject({
      id: z.string().min(1),
      messages: z.number().int(),
      size: z.number().int(),
      updatedAt: z.number().int(),
      firstUserMessage: z.string().optional(),
    }),
  ),
});
export const sessionExitResponseSchema = z.strictObject({ ok: z.literal(true) });
// DDD07 v1.1: 审批协议+权限模式
// —— DDD23 D：MCP 服务器状态。 ——
export const mcpStatusParamsSchema = z.strictObject({});
export const mcpStatusResponseSchema = z.strictObject({
  servers: z.array(
    z.strictObject({
      name: z.string().min(1),
      transport: z.enum(["stdio", "http"]),
      status: z.enum(["connected", "failed"]),
      toolCount: z.number().int(),
      error: z.string().optional(),
      serverName: z.string().optional(),
    }),
  ),
});
// —— DDD20：中断与蚁群操作。 ——
export const sessionInterruptParamsSchema = z.strictObject({ sessionId: z.string().min(1) });
export const sessionInterruptResponseSchema = z.strictObject({
  ok: z.boolean(),
  status: z.string().optional(),
  reason: z.string().optional(),
});
export const swarmInterruptParamsSchema = z.strictObject({
  antId: z.string().min(1).optional(),
  urgency: z.enum(["gentle", "urgent"]).optional(),
});
export const swarmInterruptResponseSchema = z.strictObject({ interrupted: z.number().int() });
export const swarmMessageParamsSchema = z.strictObject({
  antId: z.string().min(1),
  content: z.string().min(1).max(65_536),
});
export const swarmMessageResponseSchema = z.strictObject({ ok: z.literal(true) });
// —— DDD19 E 组：记忆回滚（受保护契约：日志驱动恢复，manual 卡拒绝）。 ——
export const memoryRollbackParamsSchema = z.strictObject({ cardId: z.string().min(1) });
export const memoryRollbackResponseSchema = z.strictObject({
  ok: z.boolean(),
  action: z.enum(["restored", "removed"]),
  restoredId: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});
export const approvalRespondParamsSchema = z.strictObject({
  approvalId: z.string().min(1),
  decision: z.enum(["approved", "approved_for_session", "denied", "abort"]),
});
export const approvalRespondResponseSchema = z.strictObject({ ok: z.literal(true) });
// —— DDD12：记忆命令族。 ——
export const memoryCardSchema = z.strictObject({
  id: z.string().min(1),
  scope: z.string().min(1),
  topic: z.string(),
  type: z.enum(["user", "feedback", "project", "reference", "skill", "antibody"]),
  title: z.string(),
  importance: z.number().int().min(1).max(10),
  strength: z.number().int().min(1).max(10),
  created: z.string(),
  modified: z.string(),
  originSession: z.string().optional(),
  manual: z.boolean(),
  content: z.string(),
});
export const memorySaveParamsSchema = z.strictObject({
  text: z.string().min(1),
  cwd: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  type: z.enum(["user", "feedback", "project", "reference", "skill", "antibody"]).optional(),
});
export const memoryListParamsSchema = z.strictObject({
  cwd: z.string().min(1).optional(),
});
export const memoryShowParamsSchema = z.strictObject({ id: z.string().min(1) });
export const memoryCatalogParamsSchema = z.strictObject({
  cwd: z.string().min(1).optional(),
  scope: z.enum(["project", "user", "all"]).default("project"),
  limit: z.number().int().min(1).max(20).default(20),
  cursor: z.string().min(1).max(32768).optional(),
  titleQuery: z.string().min(1).optional(),
});
const memoryMetadataSchema = memoryCardSchema.omit({ content: true }).extend({
  importance: z.number().finite(),
  strength: z.number().finite(),
  status: z.enum(["active", "merged", "superseded"]).optional(),
});
export const memoryCatalogResponseSchema = z.strictObject({
  data: z.array(memoryMetadataSchema).max(20),
  currentScope: z.string().min(1),
  nextCursor: z.string().min(1).optional(),
});
export const memoryReadParamsSchema = z.strictObject({
  id: z.string().min(1),
  cursor: z.number().int().nonnegative().safe().default(0),
  version: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const memoryReadResponseSchema = z
  .strictObject({
    id: z.string().min(1),
    content: z.string().max(4096),
    cursor: z.number().int().nonnegative().safe(),
    nextCursor: z.number().int().nonnegative().safe().optional(),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    totalCharacters: z.number().int().nonnegative().safe(),
    metadata: memoryMetadataSchema.optional(),
  })
  .nullable();
export type MemoryCatalogParams = z.input<typeof memoryCatalogParamsSchema>;
export type MemoryCatalogResponse = z.infer<typeof memoryCatalogResponseSchema>;
export type MemoryReadParams = z.input<typeof memoryReadParamsSchema>;
export type MemoryReadResponse = z.infer<typeof memoryReadResponseSchema>;
export const memoryForgetParamsSchema = z.strictObject({ id: z.string().min(1) });
export const memorySetParamsSchema = z.strictObject({
  write: z.boolean().optional(),
  read: z.boolean().optional(),
});
export const memorySetResponseSchema = z.strictObject({
  write: z.boolean(),
  read: z.boolean(),
});

export const modeSetParamsSchema = z.strictObject({
  sessionId: z.string().min(1).optional(),
  mode: z.enum(["plan", "confirm", "auto", "full"]),
});
export const modeSetResponseSchema = z.strictObject({ ok: z.literal(true), mode: z.string() });

export const protocolSchemas = {
  approvalClosedNotification: approvalClosedNotificationSchema,
  approvalSubscribeParams: approvalSubscribeParamsSchema,
  approvalSubscribeResponse: approvalSubscribeResponseSchema,
  initializeModelSetupParams: initializeModelSetupParamsSchema,
  initializeModelSetupResponse: initializeModelSetupResponseSchema,
  initializeSearchStatusParams: initializeSearchStatusParamsSchema,
  initializeSearchStatusResponse: initializeSearchStatusResponseSchema,
  initializeSearchStatusExecParams: initializeSearchStatusExecParamsSchema,
  initializeSearchStatusExecResponse: initializeSearchStatusExecResponseSchema,
  initializeSessionModelParams: initializeSessionModelParamsSchema,
  initializeSessionModelResponse: initializeSessionModelResponseSchema,
  ...logSchemas,
  ...sandboxSchemas,
  ...actionProtocolSchemas,
  request: requestSchema,
  initializeParams: initializeParamsSchema,
  initializeModelDiscoveryParams: initializeModelDiscoveryParamsSchema,
  initializeModelDiscoveryResponse: initializeModelDiscoveryResponseSchema,
  initializeResponse: initializeResponseSchema,
  initializeV2Response: initializeV2ResponseSchema,
  initializeV3Response: initializeV3ResponseSchema,
  initializeV4Response: initializeV4ResponseSchema,
  initializeV5Response: initializeV5ResponseSchema,
  initializeV6Response: initializeV6ResponseSchema,
  initializeV7Response: initializeV7ResponseSchema,
  initializeV8Response: initializeV8ResponseSchema,
  initializeV9Response: initializeV9ResponseSchema,
  initializeV10Response: initializeV10ResponseSchema,
  initializeV11Response: initializeV11ResponseSchema,
  initializeV12Response: initializeV12ResponseSchema,
  initializeV13Response: initializeV13ResponseSchema,
  initializeCeilingParams: initializeCeilingParamsSchema,
  initializeCeilingResponse: initializeCeilingResponseSchema,
  initializeInputQueueResponse: initializeInputQueueResponseSchema,
  initializeModelCapacityParams: initializeModelCapacityParamsSchema,
  initializeModelCapacityResponse: initializeModelCapacityResponseSchema,
  initializeTaskHistoryParams: initializeTaskHistoryParamsSchema,
  initializeTaskHistoryResponse: initializeTaskHistoryResponseSchema,
  initializeDesktopParams: initializeDesktopParamsSchema,
  initializeDesktopResponse: initializeDesktopResponseSchema,
  initializeCommandRulesParams: initializeCommandRulesParamsSchema,
  initializeCommandRulesResponse: initializeCommandRulesResponseSchema,
  desktopTargetsParams: desktopTargetsParamsSchema,
  desktopTargetsResponse: desktopTargetsResponseSchema,
  desktopGrantParams: desktopGrantParamsSchema,
  desktopGrantResponse: desktopAccessStatusSchema,
  desktopStatusParams: desktopStatusParamsSchema,
  desktopStatusResponse: desktopStatusResponseSchema,
  desktopRevokeParams: desktopRevokeParamsSchema,
  initializeMemoryUsageParams: initializeMemoryUsageParamsSchema,
  initializeMemoryUsageResponse: initializeMemoryUsageResponseSchema,
  initializeTaskChangesParams: initializeTaskChangesParamsSchema,
  initializeTaskChangesResponse: initializeTaskChangesResponseSchema,
  ...featureProtocolSchemas,
  shutdownParams: shutdownParamsSchema,
  shutdownResponse: shutdownResponseSchema,
  pingParams: pingParamsSchema,
  pingResponse: pingResponseSchema,
  response: responseSchema,
  taskCard: taskCardSchema,
  signalView: signalViewSchema,
  leaseView: leaseViewSchema,
  taskSubmitParams: taskSubmitParamsSchema,
  taskSubmitResponse: taskSubmitResponseSchema,
  taskGetParams: taskGetParamsSchema,
  taskGetResponse: taskGetResponseSchema,
  taskListParams: taskListParamsSchema,
  taskListResponse: taskListResponseSchema,
  taskCancelParams: taskCancelParamsSchema,
  taskCancelResponse: taskCancelResponseSchema,
  agentRecord: agentRecordSchema,
  busStateParams: busStateParamsSchema,
  busStateResponse: busStateResponseSchema,
  busSubscribeParams: busSubscribeParamsSchema,
  busSubscribeResponse: busSubscribeResponseSchema,
  busEventNotification: busEventNotificationSchema,
  sessionEventNotification: sessionEventNotificationSchema,
  sessionEventV13Notification: sessionEventV13NotificationSchema,
  planIdentity: planIdentitySchema,
  modelListParams: modelListParamsSchema,
  modelListResponse: modelListResponseSchema,
  modelTestParams: modelTestParamsSchema,
  modelTestResponse: modelTestResponseSchema,
  sessionStartParams: sessionStartParamsSchema,
  sessionStartResponse: sessionStartResponseSchema,
  sessionAttachParams: sessionAttachParamsSchema,
  sessionAttachResponse: sessionAttachResponseSchema,
  sessionWorkspaceMatchParams: sessionWorkspaceMatchParamsSchema,
  sessionWorkspaceMatchResponse: sessionWorkspaceMatchResponseSchema,
  sessionOutputEnableParams: sessionOutputEnableParamsSchema,
  sessionOutputEnableResponse: sessionOutputEnableResponseSchema,
  sessionOutputReadParams: sessionOutputReadParamsSchema,
  sessionOutputReadResponse: sessionOutputReadResponseSchema,
  sessionOutputReadyNotification: sessionOutputReadyNotificationSchema,
  sessionStateNotification: sessionStateNotificationSchema,
  sessionSendParams: sessionSendParamsSchema,
  sessionSendResponse: sessionSendResponseSchema,
  sessionSendV6Params: sessionSendV6ParamsSchema,
  sessionSendV6Response: sessionSendV6ResponseSchema,
  sessionTaskAcceptedNotification: sessionTaskAcceptedNotificationSchema,
  schedulerStatusParams: schedulerStatusParamsSchema,
  schedulerStatusResponse: schedulerStatusResponseSchema,
  taskInspectParams: taskInspectParamsSchema,
  taskInspectResponse: taskInspectResponseSchema,
  taskEvidenceParams: taskEvidenceParamsSchema,
  taskEvidenceResponse: taskEvidenceResponseSchema,
  sessionRefreshParams: sessionRefreshParamsSchema,
  sessionRefreshResponse: sessionRefreshResponseSchema,
  sessionExitParams: sessionExitParamsSchema,
  sessionExitResponse: sessionExitResponseSchema,
  sessionResumeParams: sessionResumeParamsSchema,
  sessionResumeV4Params: sessionResumeV4ParamsSchema,
  sessionResumeResponse: sessionResumeResponseSchema,
  sessionResumeSelectionResponse: sessionResumeSelectionResponseSchema,
  sessionContextParams: sessionContextParamsSchema,
  sessionContextResponse: sessionContextResponseSchema,
  sessionCompactParams: sessionCompactParamsSchema,
  sessionCompactCeilingParams: sessionCompactCeilingParamsSchema,
  sessionCompactResponse: sessionCompactResponseSchema,
  sessionListParams: sessionListParamsSchema,
  sessionListResponse: sessionListResponseSchema,
  sessionCatalogParams: sessionCatalogParamsSchema,
  sessionCatalogResponse: sessionCatalogResponseSchema,
  sessionHistoryOpenParams: sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponse: sessionHistoryOpenResponseSchema,
  sessionHistoryReadParams: sessionHistoryReadParamsSchema,
  sessionHistoryReadResponse: sessionHistoryReadResponseSchema,
  sessionHistoryCloseParams: sessionHistoryCloseParamsSchema,
  sessionHistoryCloseResponse: sessionHistoryCloseResponseSchema,
  sessionHistoryImageParams: sessionHistoryImageParamsSchema,
  sessionHistoryImageResponse: sessionHistoryImageResponseSchema,
  approvalRespondParams: approvalRespondParamsSchema,
  approvalRespondResponse: approvalRespondResponseSchema,
  modeSetParams: modeSetParamsSchema,
  modeSetResponse: modeSetResponseSchema,
  memorySaveParams: memorySaveParamsSchema,
  memoryListParams: memoryListParamsSchema,
  memoryShowParams: memoryShowParamsSchema,
  memoryCatalogParams: memoryCatalogParamsSchema,
  memoryCatalogResponse: memoryCatalogResponseSchema,
  memoryReadParams: memoryReadParamsSchema,
  memoryReadResponse: memoryReadResponseSchema,
  memoryForgetParams: memoryForgetParamsSchema,
  memoryRollbackParams: memoryRollbackParamsSchema,
  mcpStatusParams: mcpStatusParamsSchema,
  mcpStatusResponse: mcpStatusResponseSchema,
  skillsListParams: skillsListParamsSchema,
  skillsListResponse: skillsListResponseSchema,
  skillsToggleParams: skillsToggleParamsSchema,
  skillsToggleResponse: skillsToggleResponseSchema,
  sessionInterruptParams: sessionInterruptParamsSchema,
  sessionInterruptResponse: sessionInterruptResponseSchema,
  swarmInterruptParams: swarmInterruptParamsSchema,
  swarmInterruptResponse: swarmInterruptResponseSchema,
  swarmMessageParams: swarmMessageParamsSchema,
  swarmMessageResponse: swarmMessageResponseSchema,
  memoryRollbackResponse: memoryRollbackResponseSchema,
  memorySetParams: memorySetParamsSchema,
  memorySetResponse: memorySetResponseSchema,
  memoryCard: memoryCardSchema,
  swarmSubscribeParams: swarmSubscribeParamsSchema,
};
