import {
  MEMORY_PROTOCOL_VERSION,
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
  DAILY_PROTOCOL_VERSION,
  HISTORY_PROTOCOL_VERSION,
  ATTACH_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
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
  initializeV2ResponseSchema,
  initializeResponseSchema,
} from "./protocol.js";
import {
  initializeDesktopResponseSchema,
  initializeCommandRulesResponseSchema,
  initializeSessionModelResponseSchema,
  initializeModelSetupResponseSchema,
  initializeSearchStatusResponseSchema,
  initializeMemoryUsageResponseSchema,
  initializeInputQueueResponseSchema,
  initializeModelCapacityResponseSchema,
  initializeTaskHistoryResponseSchema,
  initializeTaskChangesResponseSchema,
} from "./protocol-initialization.js";
import { INPUT_QUEUE_PROTOCOL_VERSION, INPUT_QUEUE_METHODS } from "./session-queue-protocol.js";
import { MODEL_CAPACITY_METHODS } from "./model-capacity-protocol.js";
import { TASK_HISTORY_METHODS } from "./task-history-protocol.js";
import { TASK_CHANGE_METHODS } from "./task-change-protocol.js";
import { DESKTOP_METHODS } from "./desktop-protocol.js";
import { COMMAND_RULE_METHODS } from "./command-rule-protocol.js";
import { SESSION_MODEL_METHODS } from "./session-model-protocol.js";
import { MODEL_SETUP_METHODS } from "./model-setup-protocol.js";

/** Session clients negotiate exact versions; only an explicit RPC rejection permits fallback. */
export async function negotiateSessionProtocol(
  client: { call(method: string, params: Record<string, unknown>): Promise<unknown> },
  isCurrent: () => boolean,
  isUnsupportedVersion: (error: unknown) => boolean,
  options: {
    readonly nonInteractive?: boolean;
    readonly requestDesktop?: boolean;
    readonly requestCommandRules?: boolean;
    readonly requestSessionModel?: boolean;
    readonly requestModelSetup?: boolean;
    readonly requestSearchStatusEvents?: boolean;
    readonly isInvalidInitializeParams?: (error: unknown) => boolean;
  } = {},
): Promise<{
  instanceId: string;
  protocolVersion: string;
  initialization: unknown;
  capabilities: readonly string[];
  supportsAttachment: boolean;
  supportsResumeCwd: boolean;
  supportsSubmission: boolean;
  supportsTaskQueries: boolean;
  supportsSkills: boolean;
  supportsMcp: boolean;
  supportsExec: boolean;
  supportsImageInput: boolean;
  supportsFileSuggestions: boolean;
  supportsFileInput: boolean;
  supportsInit: boolean;
  supportsTaskPlan: boolean;
  supportsSessionPlan: boolean;
  supportsUsage: boolean;
  supportsWorkspaceDiff: boolean;
  supportsTaskObservation: boolean;
  supportsNetworkStatus: boolean;
  supportsHuntPlan: boolean;
  supportsHuntArtifacts: boolean;
  supportsDailyTools: boolean;
  supportsInputQueue: boolean;
  supportsModelCapacity: boolean;
  supportsTaskHistory: boolean;
  supportsTaskChanges: boolean;
  supportsMemoryUsage: boolean;
  supportsDesktop: boolean;
  supportsCommandRules: boolean;
  supportsSessionModel: boolean;
  supportsModelSetup: boolean;
  supportsSearchStatusEvents: boolean;
  /** Marker from this exact strictly validated initialization, never inferred from method names. */
  supportsPermissionCeiling: boolean;
}> {
  const versions = [
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskChangesResponseSchema, true, true],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskChangesResponseSchema, false, true],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskChangesResponseSchema, true, false],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskChangesResponseSchema, false, false],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskHistoryResponseSchema, true],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeTaskHistoryResponseSchema, false],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeModelCapacityResponseSchema],
    [INPUT_QUEUE_PROTOCOL_VERSION, initializeInputQueueResponseSchema],
    [DAILY_PROTOCOL_VERSION, initializeV13ResponseSchema],
    [HUNT_PROTOCOL_VERSION, initializeV12ResponseSchema],
    [NETWORK_PROTOCOL_VERSION, initializeV11ResponseSchema],
    [IMAGE_PROTOCOL_VERSION, initializeV10ResponseSchema],
    [EXEC_PROTOCOL_VERSION, initializeV9ResponseSchema],
    [MCP_PROTOCOL_VERSION, initializeV8ResponseSchema],
    [SKILLS_PROTOCOL_VERSION, initializeV7ResponseSchema],
    [SCHEDULER_PROTOCOL_VERSION, initializeV6ResponseSchema],
    [MEMORY_PROTOCOL_VERSION, initializeV5ResponseSchema],
    [HISTORY_PROTOCOL_VERSION, initializeV4ResponseSchema],
    [ATTACH_PROTOCOL_VERSION, initializeV2ResponseSchema],
    [PROTOCOL_VERSION, initializeResponseSchema],
  ] as const;
  const baseProbes = versions.flatMap<{ entry: (typeof versions)[number]; memoryUsage: boolean }>(
    (entry) =>
      entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
        ? [
            { entry, memoryUsage: true },
            { entry, memoryUsage: false },
          ]
        : [{ entry, memoryUsage: false }],
  );
  const desktopProbes = baseProbes.flatMap((probe) =>
    options.requestDesktop === true && probe.entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
      ? [
          { ...probe, desktop: true },
          { ...probe, desktop: false },
        ]
      : [{ ...probe, desktop: false }],
  );
  const commandRuleProbes = desktopProbes.flatMap((probe) =>
    options.requestCommandRules === true && probe.entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
      ? [
          { ...probe, commandRules: true },
          { ...probe, commandRules: false },
        ]
      : [{ ...probe, commandRules: false }],
  );
  const sessionModelProbes = commandRuleProbes.flatMap((probe) =>
    options.requestSessionModel === true && probe.entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
      ? [
          { ...probe, sessionModel: true },
          { ...probe, sessionModel: false },
        ]
      : [{ ...probe, sessionModel: false }],
  );
  const probes = sessionModelProbes.flatMap((probe) =>
    options.requestModelSetup === true && probe.entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
      ? [
          { ...probe, modelSetup: true },
          { ...probe, modelSetup: false },
        ]
      : [{ ...probe, modelSetup: false }],
  );
  const searchProbes = probes.flatMap((probe) =>
    options.requestSearchStatusEvents === true && probe.entry[0] === INPUT_QUEUE_PROTOCOL_VERSION
      ? [
          { ...probe, searchStatusEvents: true },
          { ...probe, searchStatusEvents: false },
        ]
      : [{ ...probe, searchStatusEvents: false }],
  );
  let checkedQueueVersion = false;
  let unsupportedQueueVersion = false;
  for (const {
    entry: [protocolVersion, schema, requestCapacity, requestHistory],
    memoryUsage,
    desktop,
    commandRules,
    sessionModel,
    modelSetup,
    searchStatusEvents,
  } of searchProbes) {
    if (protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION && unsupportedQueueVersion) continue;
    const changes = schema === initializeTaskChangesResponseSchema;
    const history = requestHistory ?? schema === initializeTaskHistoryResponseSchema;
    const capacity = requestCapacity ?? schema === initializeModelCapacityResponseSchema;
    if (!isCurrent()) throw new Error("initialization owner changed");
    let value: unknown;
    try {
      value = await client.call("daemon/initialize", {
        protocolVersion,
        ...(searchStatusEvents ? { requestSearchStatusEvents: true } : {}),
        ...(modelSetup ? { requestModelSetup: true } : {}),
        ...(sessionModel ? { requestSessionModel: true } : {}),
        ...(desktop ? { requestDesktop: true } : {}),
        ...(commandRules ? { requestCommandRules: true } : {}),
        ...(memoryUsage ? { requestMemoryUsage: true } : {}),
        ...(capacity ? { requestModelCapacity: true } : {}),
        ...(history ? { requestTaskHistory: true } : {}),
        ...(changes ? { requestTaskChanges: true } : {}),
        ...(protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION
          ? { requestPermissionCeiling: true, nonInteractive: options.nonInteractive ?? true }
          : {}),
      });
    } catch (error) {
      if (!isCurrent()) throw error;
      if (
        protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION &&
        searchStatusEvents &&
        !checkedQueueVersion &&
        (options.isInvalidInitializeParams?.(error) === true || isUnsupportedVersion(error))
      ) {
        checkedQueueVersion = true;
        let rejected = false;
        try {
          await client.call("daemon/initialize", { protocolVersion });
        } catch (probeError) {
          if (!isCurrent()) throw probeError;
          if (isUnsupportedVersion(probeError)) {
            unsupportedQueueVersion = true;
            continue;
          }
          if (options.isInvalidInitializeParams?.(probeError) !== true) throw probeError;
          rejected = true;
        }
        if (!rejected)
          throw new Error("daemon accepted an unconfirmed input-queue initialization probe");
      }
      // A definite rejection of the new opt-in leaves initialization untouched.
      if (
        (searchStatusEvents ||
          modelSetup ||
          sessionModel ||
          commandRules ||
          desktop ||
          memoryUsage ||
          capacity ||
          history ||
          changes) &&
        (isUnsupportedVersion(error) || options.isInvalidInitializeParams?.(error) === true)
      )
        continue;
      if (
        protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION &&
        options.isInvalidInitializeParams?.(error) === true
      ) {
        // Older strict initializers reject the opt-in fields before checking the version.
        // This probe carries no authority request and only a version rejection permits fallback.
        try {
          await client.call("daemon/initialize", { protocolVersion });
        } catch (probeError) {
          if (!isCurrent() || !isUnsupportedVersion(probeError)) throw probeError;
          continue;
        }
        throw new Error("daemon accepted an unconfirmed input-queue initialization probe");
      }
      if (!isCurrent() || !isUnsupportedVersion(error) || protocolVersion === PROTOCOL_VERSION)
        throw error;
      continue;
    }
    if (!isCurrent()) throw new Error("initialization owner changed");
    const parsed = (
      searchStatusEvents
        ? initializeSearchStatusResponseSchema
        : modelSetup
          ? initializeModelSetupResponseSchema
          : sessionModel
            ? initializeSessionModelResponseSchema
            : commandRules
              ? initializeCommandRulesResponseSchema
              : desktop
                ? initializeDesktopResponseSchema
                : memoryUsage
                  ? initializeMemoryUsageResponseSchema
                  : schema
    ).safeParse(value);
    if (!parsed.success)
      throw new Error(
        `daemon初始化响应无效（请求协议${protocolVersion}），请升级daemon并重新连接。`,
      );
    const result = parsed.data;
    const capabilities = new Set<string>(result.capabilities);
    if (sessionModel && !SESSION_MODEL_METHODS.every((method) => capabilities.has(method)))
      throw new Error("daemon初始化缺少原请求的会话选模能力，请重新连接。");
    if (modelSetup && !MODEL_SETUP_METHODS.every((method) => capabilities.has(method)))
      throw new Error("daemon初始化缺少原请求的模型设置能力，请重新连接。");
    let standardResult: unknown = result;
    if (searchStatusEvents && "searchStatusEvents" in result) {
      const { searchStatusEvents: _confirmed, ...legacyResult } = result;
      void _confirmed;
      standardResult = legacyResult;
    }
    const daily =
      protocolVersion === DAILY_PROTOCOL_VERSION ||
      protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION;
    const hunt =
      protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION
        ? modelSetup
          ? initializeModelSetupResponseSchema.parse(standardResult)
          : sessionModel
            ? initializeSessionModelResponseSchema.parse(standardResult)
            : commandRules
              ? initializeCommandRulesResponseSchema.parse(standardResult)
              : desktop
                ? initializeDesktopResponseSchema.parse(standardResult)
                : memoryUsage
                  ? initializeMemoryUsageResponseSchema.parse(standardResult)
                  : changes
                    ? initializeTaskChangesResponseSchema.parse(standardResult)
                    : history
                      ? initializeTaskHistoryResponseSchema.parse(standardResult)
                      : capacity
                        ? initializeModelCapacityResponseSchema.parse(standardResult)
                        : initializeInputQueueResponseSchema.parse(standardResult)
        : protocolVersion === DAILY_PROTOCOL_VERSION
          ? initializeV13ResponseSchema.parse(standardResult)
          : protocolVersion === HUNT_PROTOCOL_VERSION
            ? initializeV12ResponseSchema.parse(standardResult)
            : undefined;
    return {
      instanceId: result.instanceId,
      protocolVersion: result.protocolVersion,
      initialization: result,
      capabilities: result.capabilities,
      supportsPermissionCeiling:
        "permissionCeiling" in result && result.permissionCeiling?.version === 1,
      supportsMemoryUsage: memoryUsage && capabilities.has("memory/usage"),
      supportsDesktop: desktop && DESKTOP_METHODS.every((method) => capabilities.has(method)),
      supportsCommandRules:
        commandRules && COMMAND_RULE_METHODS.every((method) => capabilities.has(method)),
      supportsSessionModel:
        sessionModel && SESSION_MODEL_METHODS.every((method) => capabilities.has(method)),
      supportsModelSetup:
        modelSetup && MODEL_SETUP_METHODS.every((method) => capabilities.has(method)),
      supportsSearchStatusEvents: searchStatusEvents,
      supportsModelCapacity:
        capacity && MODEL_CAPACITY_METHODS.every((method) => capabilities.has(method)),
      supportsTaskHistory:
        history && TASK_HISTORY_METHODS.every((method) => capabilities.has(method)),
      supportsTaskChanges:
        changes && TASK_CHANGE_METHODS.every((method) => capabilities.has(method)),
      supportsInputQueue:
        protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION &&
        INPUT_QUEUE_METHODS.every((method) => capabilities.has(method)),
      supportsDailyTools:
        daily &&
        [
          "session/fileSuggestions",
          "session/send-files",
          "task/plan",
          "session/plan",
          "task/observe",
          "task/unobserve",
          "task/event",
          "session/init",
          "session/usage",
          "session/workspaceDiff",
          "session/send-submission",
          "session/taskAccepted",
        ].every((method) => capabilities.has(method)),
      supportsWorkspaceDiff: daily && capabilities.has("session/workspaceDiff"),
      supportsUsage: daily && capabilities.has("session/usage"),
      supportsTaskPlan: daily && capabilities.has("task/plan"),
      supportsSessionPlan: daily && capabilities.has("session/plan"),
      supportsTaskObservation:
        daily &&
        ["task/observe", "task/unobserve", "task/event", "task/plan"].every((method) =>
          capabilities.has(method),
        ),
      supportsFileSuggestions: daily && capabilities.has("session/fileSuggestions"),
      supportsFileInput:
        daily &&
        capabilities.has("session/send-files") &&
        ["session/send-submission", "session/taskAccepted"].every((method) =>
          capabilities.has(method),
        ),
      supportsInit:
        daily &&
        ["session/init", "session/send-submission", "session/taskAccepted"].every((method) =>
          capabilities.has(method),
        ),
      supportsAttachment: capabilities.has("session/attach") && capabilities.has("session/state"),
      supportsResumeCwd:
        capabilities.has("session/resume") && capabilities.has("session/resume-cwd"),
      supportsSubmission:
        [
          SCHEDULER_PROTOCOL_VERSION,
          SKILLS_PROTOCOL_VERSION,
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        capabilities.has("session/send-submission") &&
        capabilities.has("session/taskAccepted"),
      supportsTaskQueries:
        [
          SCHEDULER_PROTOCOL_VERSION,
          SKILLS_PROTOCOL_VERSION,
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        ["scheduler/status", "task/inspect", "task/evidence"].every((method) =>
          capabilities.has(method),
        ),
      supportsSkills:
        [
          SKILLS_PROTOCOL_VERSION,
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        capabilities.has("skills/catalog") &&
        capabilities.has("skills/set"),
      supportsMcp:
        [
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        [
          "mcp/list",
          "mcp/show",
          "mcp/tools",
          "mcp/tool",
          "mcp/enable",
          "mcp/disable",
          "mcp/refresh",
          "mcp/reconnect",
          "mcp/reload",
        ].every((method) => capabilities.has(method)),
      supportsHuntPlan:
        hunt !== undefined &&
        capabilities.has("task/hunt-plan") &&
        hunt.huntPlan?.deliverable === true &&
        hunt.huntPlan.checkIds === true &&
        hunt.huntPlan.fromTaskId === true &&
        hunt.huntPlan.fromArtifactId === true,
      supportsHuntArtifacts:
        hunt !== undefined &&
        ["task/artifactList", "task/artifactRead"].every((method) => capabilities.has(method)),
      supportsNetworkStatus:
        [
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) && capabilities.has("network/status"),
      supportsImageInput:
        [
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        [
          "session/input/open",
          "session/input/append",
          "session/input/close",
          "session/send-submission",
          "session/taskAccepted",
        ].every((method) => capabilities.has(method)),
      supportsExec:
        [
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
          INPUT_QUEUE_PROTOCOL_VERSION,
        ].includes(protocolVersion) &&
        [
          "exec/input/open",
          "exec/input/append",
          "exec/run",
          "exec/result/read",
          "exec/result/close",
          "exec/status",
          "exec/cancel",
          "exec/taskAccepted",
          "exec/event",
        ].every((method) => capabilities.has(method)),
    };
  }
  throw new Error("daemon protocol unavailable");
}
