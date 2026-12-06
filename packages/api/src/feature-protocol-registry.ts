import { memoryUsageParamsSchema, memoryUsageResponseSchema } from "./memory-usage-protocol.js";
import { sessionModelProtocolSchemas } from "./session-model-protocol.js";
import { modelSetupProtocolSchemas } from "./model-setup-protocol.js";
import { commandRuleProtocolSchemas } from "./command-rule-protocol.js";
import { sessionUsageParamsSchema, sessionUsageResponseSchema } from "./session-usage-protocol.js";
import {
  sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponseSchema,
  sessionHistorySourceReadParamsSchema,
  sessionHistorySourceReadResponseSchema,
} from "./history-attachment-protocol.js";
import { taskHistoryProtocolSchemas } from "./task-history-protocol.js";
import { taskChangeProtocolSchemas } from "./task-change-protocol.js";
import { approvalNoticeSchema, approvalNoticeLegacySchema } from "./approval-notice-protocol.js";
import { execProtocolSchemas } from "./exec-protocol.js";
import { mcpProtocolSchemas } from "./mcp-protocol.js";
import { huntProtocolSchemas } from "./hunt-protocol.js";
import { huntArtifactProtocolSchemas } from "./hunt-artifact-protocol.js";
import { networkProtocolSchemas } from "./network-protocol.js";
import { sessionInputProtocolSchemas } from "./session-input-protocol.js";
import { sessionQueueProtocolSchemas } from "./session-queue-protocol.js";
import { sessionInputViewProtocolSchemas } from "./session-input-view-protocol.js";
import { dailyInputProtocolSchemas } from "./daily-input-protocol.js";
import { fileSuggestionProtocolSchemas } from "./file-suggestion-protocol.js";
import { skillProtocolSchemas } from "./skills-protocol.js";
import { taskPlanParamsSchema, taskPlanResponseSchema } from "./task-plan-protocol.js";
import { sessionPlanParamsSchema, sessionPlanResponseSchema } from "./session-plan-protocol.js";
import {
  taskObserveParamsSchema,
  taskObserveResponseSchema,
  taskUnobserveResponseSchema,
  taskEventNotificationSchema,
} from "./task-observe-protocol.js";

/** Keep original registration order on both sides of the initialization schemas. */
export const actionProtocolSchemas = {
  ...execProtocolSchemas,
  ...mcpProtocolSchemas,
};

import {
  modelListDetailedResponseSchema,
  modelListLegacyParamsSchema,
  modelListPageParamsSchema,
  modelListPageResponseSchema,
} from "./model-list-protocol.js";
import { hookDiagnosticNotificationSchema } from "./hook-diagnostic-protocol.js";
import { workspaceDiffProtocolSchemas } from "./workspace-diff-protocol.js";
import {
  modelDiscoverParamsSchema,
  modelDiscoverResponseSchema,
} from "./model-discovery-protocol.js";
import { modelCapacityProtocolSchemas } from "./model-capacity-protocol.js";

export const featureProtocolSchemas = {
  ...sessionInputViewProtocolSchemas,
  ...modelSetupProtocolSchemas,
  ...sessionModelProtocolSchemas,
  ...commandRuleProtocolSchemas,
  memoryUsageParams: memoryUsageParamsSchema,
  memoryUsageResponse: memoryUsageResponseSchema,
  sessionHistoryAttachmentReadParams: sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponse: sessionHistoryAttachmentReadResponseSchema,
  sessionHistorySourceReadParams: sessionHistorySourceReadParamsSchema,
  sessionHistorySourceReadResponse: sessionHistorySourceReadResponseSchema,
  ...taskChangeProtocolSchemas,
  ...taskHistoryProtocolSchemas,
  ...modelCapacityProtocolSchemas,
  modelDiscoverParams: modelDiscoverParamsSchema,
  modelDiscoverResponse: modelDiscoverResponseSchema,
  ...sessionQueueProtocolSchemas,
  hookDiagnosticNotification: hookDiagnosticNotificationSchema,
  modelListDetailedResponse: modelListDetailedResponseSchema,
  modelListLegacyParams: modelListLegacyParamsSchema,
  modelListPageParams: modelListPageParamsSchema,
  modelListPageResponse: modelListPageResponseSchema,
  ...workspaceDiffProtocolSchemas,
  ...huntProtocolSchemas,
  ...huntArtifactProtocolSchemas,
  ...networkProtocolSchemas,
  ...sessionInputProtocolSchemas,
  ...dailyInputProtocolSchemas,
  ...fileSuggestionProtocolSchemas,
  ...skillProtocolSchemas,
  taskPlanParams: taskPlanParamsSchema,
  taskPlanResponse: taskPlanResponseSchema,
  sessionPlanParams: sessionPlanParamsSchema,
  sessionPlanResponse: sessionPlanResponseSchema,
  taskObserveParams: taskObserveParamsSchema,
  taskObserveResponse: taskObserveResponseSchema,
  taskUnobserveResponse: taskUnobserveResponseSchema,
  taskEventNotification: taskEventNotificationSchema,
  sessionUsageParams: sessionUsageParamsSchema,
  sessionUsageResponse: sessionUsageResponseSchema,
  approvalNoticeLegacy: approvalNoticeLegacySchema,
  approvalNotice: approvalNoticeSchema,
};
