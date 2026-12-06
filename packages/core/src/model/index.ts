/**
 * Direct adapter callers own tool authorization. Before declaring a provider-hosted
 * search tool, authorize its use for the bound endpoint and the current task.
 * Supply ModelRequest.assertBeforeSend on each request, including continuations,
 * to recheck the grant and current permissions at dispatch and on retry.
 * Codant's Worker session and task paths supply this check for hosted search.
 *
 * @packageDocumentation
 */
export type {
  BoundModel,
  FailureCode,
  FinishReason,
  ModelRequest,
  ModelUsage,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  RetryConfig,
  ToolCallBlock,
  ToolSpec,
  WireAdapter,
  WireType,
} from "./types.js";
export { ConfigError, ModelFailure, WIRES } from "./types.js";
export {
  McpConfigDiagnosticError,
  UserConfigParseError,
  UserConfigReadError,
} from "./config-errors.js";
export type {
  CapacityProbeInput,
  CapacityProbeOperation,
  CapacityProbeResult,
} from "./capacity-probe.js";
export {
  BUILTIN_PROVIDERS,
  CAPABILITY_VALUES,
  codantHome,
  configFilePath,
  loadProjectConfig,
  loadUserConfig,
  modelTableSchema,
  parseUserConfig,
  projectConfigSchema,
  providerTableSchema,
  userConfigSchema,
} from "./config.js";
export type {
  ModelTable,
  ProjectConfig,
  ProviderTable,
  ResolvedConfig,
  UserConfig,
} from "./config.js";
export {
  authFilePath,
  loadAuthFile,
  getCredentialMetadata,
  loginCredential,
  logoutCredential,
  resolveCredential,
  saveAuthFile,
  writeAuthProvider,
  writeAuthKeyringMarker,
} from "./auth.js";
export type { AuthFile, CredentialResolution } from "./auth.js";
export { AnthropicMessagesAdapter } from "./anthropic.js";
export { ChatCompletionsAdapter } from "./chat.js";
export { OpenAIResponsesAdapter } from "./responses.js";
export { adapterForWire, ModelClient, ModelTargetChangedError } from "./client.js";
export { getBuiltinModelSuggestions } from "./catalog.js";
export type { ModelClientOptions, ModelListItem, ModelTargetIdentity } from "./client.js";
export type { ModelDraftInput, ModelDraftSmokeInput, ModelDraftOperation } from "./draft.js";
export { ModelSetupCommitter } from "./setup-commit.js";
export type {
  TestedModelSetupCandidate,
  ModelSetupCommitRequest,
  ModelSetupCommitResult,
} from "./setup-commit.js";
export { readModelConfigText } from "./config-publication.js";
export type { ModelCapacityContext } from "./capacity-owner.js";
export type {
  ModelCapacitySnapshot,
  CapacityGroupView,
  CapacityRequestView,
} from "./capacity-view.js";
export { DEFAULT_SHARED_TOKEN_BUDGET, ModelBudgetError, ModelBudgetOwner } from "./token-budget.js";
export type { ModelBudgetScope, ModelBudgetTicket } from "./token-budget.js";
export type { ModelBudgetSnapshot } from "./budget-facts.js";
export { ModelBudgetProjection } from "./budget-projection.js";
export type { HistoricalModelBudget } from "./budget-projection.js";
export { SessionUsageProjection } from "./usage-projection.js";
export type { UsageOrder, UsageRequest, UsageSubtotal, UsageTotals } from "./usage-projection.js";
export { projectUsageTokens } from "./usage-tokens.js";
export { modelRequestLogEventSchema } from "./request-log.js";
export type { ModelRequestLogEvent, ModelRequestLogObserver } from "./request-log.js";
export type { UsageTokens } from "./usage-tokens.js";
export { runSmoke } from "./smoke.js";
export type { SmokeCheckName, SmokeCheckResult, SmokeReport } from "./smoke.js";
export { classifyResponse, fetchWithRetry, parseRetryAfter, withAttribution } from "./http.js";
export type { FetchLike } from "./http.js";
export {
  discoverIntoConfig,
  discoverModelIds,
  ModelDiscoveryFailure,
  setDefaultModel,
  configureModelVision,
} from "./discover.js";
export type { DiscoverReport, DiscoveredModel, ModelDiscoveryFailureReason } from "./discover.js";
export { resolveModelEndpoint } from "./model-endpoint.js";
export type { ModelEndpointClass, ResolvedModelEndpoint } from "./model-endpoint.js";
export { resolveModelBudgetContext } from "./model-budget-context.js";
export type {
  ModelContextBudget,
  ModelContextBudgetSource,
  ResolvedModelBudget,
} from "./model-budget-context.js";

export type { ImageMime, ImagePart, TextPart, UserContent } from "./image.js";
export {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_B64_CHARS,
  contentImages,
  contentText,
  guardImages,
  imageDataUri,
  inferImageMime,
  isImagePart,
  mimeExtension,
} from "./image.js";
export { getKeyringBackend, KeyringRuntime } from "./keyring.js";
export { CredentialManager, classifyCredentialResolutionFailure } from "./credential-manager.js";
export type {
  CredentialSource,
  CredentialMetadata,
  CredentialMutationOptions,
  CredentialMutationResult,
} from "./credential-types.js";
export type { KeyringBackend, KeyringStatus } from "./keyring.js";

export {
  huntCheckIdSchema,
  huntArtifactConditionSchema,
  huntCheckDefinitionSchema,
  huntChecksSchema,
} from "./hunt-check-config.js";
export type { HuntCheckDefinition, HuntArtifactCondition } from "./hunt-check-config.js";
