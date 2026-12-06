import { MEMORY_USAGE_METHODS } from "./memory-usage-protocol.js";
import { DESKTOP_METHODS } from "./desktop-protocol.js";
import { COMMAND_RULE_METHODS } from "./command-rule-protocol.js";
import { SESSION_MODEL_METHODS } from "./session-model-protocol.js";
import { MODEL_SETUP_METHODS } from "./model-setup-protocol.js";
import { z } from "zod";
import { MODEL_CAPACITY_METHODS } from "./model-capacity-protocol.js";
import { TASK_HISTORY_METHODS } from "./task-history-protocol.js";
import { TASK_CHANGE_METHODS } from "./task-change-protocol.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import {
  INPUT_QUEUE_METHODS,
  INPUT_QUEUE_PROTOCOL_VERSION,
  initializeInputQueueParamsSchema,
} from "./session-queue-protocol.js";
import {
  permissionCeilingFeatureSchema,
  PERMISSION_CEILING_FIELDS,
} from "./permission-ceiling-protocol.js";
import { HUNT_ARTIFACT_METHODS } from "./hunt-artifact-protocol.js";
import {
  HUNT_PROTOCOL_VERSION,
  HUNT_PLAN_CAPABILITY,
  HUNT_PLAN_FIELDS,
  huntPlanCapabilitySchema,
} from "./hunt-protocol.js";
import { MCP_METHODS } from "./mcp-protocol.js";
import { EXEC_METHODS, EXEC_PROTOCOL_VERSION } from "./exec-protocol.js";
import { IMAGE_PROTOCOL_VERSION, SESSION_INPUT_METHODS } from "./session-input-protocol.js";
import { NETWORK_PROTOCOL_VERSION, NETWORK_METHODS } from "./network-protocol.js";

export const PROTOCOL_VERSION = "0.1";
export const ATTACH_PROTOCOL_VERSION = "0.2";
export const SHUTDOWN_PROTOCOL_VERSION = "0.3";
export const HISTORY_PROTOCOL_VERSION = "0.4";
export const MEMORY_PROTOCOL_VERSION = "0.5";
export const SERVER_VERSION = "0.0.1";

export const SCHEDULER_PROTOCOL_VERSION = "0.6";
export const SKILLS_PROTOCOL_VERSION = "0.7";
export const MCP_PROTOCOL_VERSION = "0.8";
export const initializeParamsSchema = z.strictObject({ protocolVersion: z.string() });

export const CAPABILITIES = [
  "daemon/ping",
  "task/submit",
  "task/get",
  "task/list",
  "task/cancel",
  "bus/state",
  "bus/subscribe",
  "model/list",
  "model/test",
  "session/start",
  "session/send",
  "session/event",
  "session/list",
  "session/compact",
  "session/context",
  "session/refresh",
  "session/exit",
  "session/resume",
  "approval/respond",
  "mode/set",
  "memory/save",
  "memory/list",
  "memory/show",
  "memory/forget",
  "memory/set",
  "memory/rollback",
  "session/interrupt",
  "swarm/interrupt",
  "swarm/message",
  "skills/list",
  "skills/toggle",
  "mcp/status",
  "swarm/snapshot",
  "swarm/subscribe",
] as const;
export const initializeResponseSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  serverVersion: z.string(),
  instanceId: z.string().min(1),
  capabilities: z.array(z.enum(CAPABILITIES)),
});
export const ATTACH_CAPABILITIES = [...CAPABILITIES, "session/attach", "session/state"] as const;
export const initializeV2ResponseSchema = initializeResponseSchema.extend({
  protocolVersion: z.literal(ATTACH_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(ATTACH_CAPABILITIES)),
});
export const SHUTDOWN_CAPABILITIES = [...ATTACH_CAPABILITIES, "daemon/shutdown"] as const;
export const initializeV3ResponseSchema = initializeV2ResponseSchema.extend({
  protocolVersion: z.literal(SHUTDOWN_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(SHUTDOWN_CAPABILITIES)),
});
export const HISTORY_CAPABILITIES = [
  ...ATTACH_CAPABILITIES,
  "session/resume-cwd",
  "session/history",
] as const;
export const initializeV4ResponseSchema = initializeV2ResponseSchema.extend({
  protocolVersion: z.literal(HISTORY_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(HISTORY_CAPABILITIES)),
});
export const MEMORY_CAPABILITIES = [
  ...HISTORY_CAPABILITIES,
  "memory/catalog",
  "memory/read",
] as const;
export const initializeV5ResponseSchema = initializeV4ResponseSchema.extend({
  protocolVersion: z.literal(MEMORY_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(MEMORY_CAPABILITIES)),
});

export const SCHEDULER_CAPABILITIES = [
  ...MEMORY_CAPABILITIES,
  "session/send-submission",
  "session/taskAccepted",
  "scheduler/status",
  "task/inspect",
  "task/evidence",
] as const;
export const initializeV6ResponseSchema = initializeV5ResponseSchema.extend({
  protocolVersion: z.literal(SCHEDULER_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(SCHEDULER_CAPABILITIES)),
});
export const SKILLS_CAPABILITIES = [
  ...SCHEDULER_CAPABILITIES,
  "skills/catalog",
  "skills/set",
] as const;
export const initializeV7ResponseSchema = initializeV6ResponseSchema.extend({
  protocolVersion: z.literal(SKILLS_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(SKILLS_CAPABILITIES)),
});
export const MCP_CAPABILITIES = [...SKILLS_CAPABILITIES, ...MCP_METHODS] as const;
export const initializeV8ResponseSchema = initializeV7ResponseSchema.extend({
  protocolVersion: z.literal(MCP_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(MCP_CAPABILITIES)),
});
export const EXEC_CAPABILITIES = [...MCP_CAPABILITIES, ...EXEC_METHODS] as const;
export const initializeV9ResponseSchema = initializeV8ResponseSchema.extend({
  protocolVersion: z.literal(EXEC_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(EXEC_CAPABILITIES)),
});

export const IMAGE_CAPABILITIES = [...EXEC_CAPABILITIES, ...SESSION_INPUT_METHODS] as const;
export const initializeV10ResponseSchema = initializeV9ResponseSchema.extend({
  protocolVersion: z.literal(IMAGE_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(IMAGE_CAPABILITIES)),
});
export const NETWORK_CAPABILITIES = [...IMAGE_CAPABILITIES, ...NETWORK_METHODS] as const;
export const initializeV11ResponseSchema = initializeV10ResponseSchema.extend({
  protocolVersion: z.literal(NETWORK_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(NETWORK_CAPABILITIES)),
});

export const HUNT_CAPABILITIES = [
  ...NETWORK_CAPABILITIES,
  HUNT_PLAN_CAPABILITY,
  ...HUNT_ARTIFACT_METHODS,
] as const;
export const initializeV12ResponseSchema = initializeV11ResponseSchema.extend({
  protocolVersion: z.literal(HUNT_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(HUNT_CAPABILITIES)),
  huntPlan: huntPlanCapabilitySchema.optional(),
});

/** 0.13 inherits real 0.12; advertise each daily operation only after actual wiring. */
export const DAILY_CAPABILITIES = [
  ...HUNT_CAPABILITIES,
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
] as const;
export const initializeV13ResponseSchema = initializeV12ResponseSchema.extend({
  protocolVersion: z.literal(DAILY_PROTOCOL_VERSION),
  capabilities: z.array(z.enum(DAILY_CAPABILITIES)),
});

/** The explicit private opt-in is a separate strict request; all original requests stay unchanged. */
export const initializeCeilingParamsSchema = z.strictObject({
  protocolVersion: z.literal(DAILY_PROTOCOL_VERSION),
  requestPermissionCeiling: z.literal(true),
});
export const initializeCeilingResponseSchema = initializeV13ResponseSchema.extend({
  permissionCeiling: permissionCeilingFeatureSchema.optional(),
});
export const initializeInputQueueResponseSchema = initializeCeilingResponseSchema.extend({
  protocolVersion: z.literal(INPUT_QUEUE_PROTOCOL_VERSION),
  capabilities: z.array(z.enum([...DAILY_CAPABILITIES, ...INPUT_QUEUE_METHODS])),
  permissionCeiling: permissionCeilingFeatureSchema,
});
export const initializeModelCapacityParamsSchema = initializeInputQueueParamsSchema.extend({
  requestModelCapacity: z.literal(true),
});
export const initializeModelCapacityResponseSchema = initializeInputQueueResponseSchema.extend({
  capabilities: z.array(
    z.enum([...DAILY_CAPABILITIES, ...INPUT_QUEUE_METHODS, ...MODEL_CAPACITY_METHODS]),
  ),
});
export const initializeTaskHistoryParamsSchema = initializeInputQueueParamsSchema.extend({
  requestTaskHistory: z.literal(true),
  requestModelCapacity: z.literal(true).optional(),
});
export const initializeTaskHistoryResponseSchema = initializeInputQueueResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
    ]),
  ),
});
export const initializeTaskChangesParamsSchema = initializeInputQueueParamsSchema.extend({
  requestTaskChanges: z.literal(true),
  requestTaskHistory: z.literal(true).optional(),
  requestModelCapacity: z.literal(true).optional(),
});
export const initializeTaskChangesResponseSchema = initializeInputQueueResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
      ...TASK_CHANGE_METHODS,
    ]),
  ),
});
export const initializeMemoryUsageParamsSchema = initializeInputQueueParamsSchema.extend({
  requestMemoryUsage: z.literal(true),
  requestTaskChanges: z.literal(true).optional(),
  requestTaskHistory: z.literal(true).optional(),
  requestModelCapacity: z.literal(true).optional(),
});
export const initializeMemoryUsageResponseSchema = initializeInputQueueResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
      ...TASK_CHANGE_METHODS,
      ...MEMORY_USAGE_METHODS,
    ]),
  ),
});
export const initializeModelDiscoveryParamsSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestModelDiscovery: z.literal(true),
});
export const initializeDesktopParamsSchema = initializeInputQueueParamsSchema.extend({
  requestDesktop: z.literal(true),
  requestMemoryUsage: z.literal(true).optional(),
  requestTaskChanges: z.literal(true).optional(),
  requestTaskHistory: z.literal(true).optional(),
  requestModelCapacity: z.literal(true).optional(),
});
export const initializeDesktopResponseSchema = initializeInputQueueResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
      ...TASK_CHANGE_METHODS,
      ...MEMORY_USAGE_METHODS,
      ...DESKTOP_METHODS,
    ]),
  ),
});
export const initializeModelDiscoveryResponseSchema = initializeResponseSchema.extend({
  capabilities: z.array(z.enum([...CAPABILITIES, "model/discover"])),
});

/** A separate strict opt-in preserves all previously shipped initialization shapes. */
export const initializeCommandRulesParamsSchema = initializeDesktopParamsSchema.extend({
  requestDesktop: z.literal(true).optional(),
  requestCommandRules: z.literal(true),
});
export const initializeCommandRulesResponseSchema = initializeDesktopResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
      ...TASK_CHANGE_METHODS,
      ...MEMORY_USAGE_METHODS,
      ...DESKTOP_METHODS,
      ...COMMAND_RULE_METHODS,
    ]),
  ),
});

/** New methods are returned only by this separately requested strict initialization. */
export const initializeSessionModelParamsSchema = initializeCommandRulesParamsSchema.extend({
  requestCommandRules: z.literal(true).optional(),
  requestSessionModel: z.literal(true),
});
export const initializeSessionModelResponseSchema = initializeCommandRulesResponseSchema.extend({
  capabilities: z
    .array(
      z.enum([
        ...DAILY_CAPABILITIES,
        ...INPUT_QUEUE_METHODS,
        ...MODEL_CAPACITY_METHODS,
        ...TASK_HISTORY_METHODS,
        ...TASK_CHANGE_METHODS,
        ...MEMORY_USAGE_METHODS,
        ...DESKTOP_METHODS,
        ...COMMAND_RULE_METHODS,
        ...SESSION_MODEL_METHODS,
      ]),
    )
    .refine((methods) => SESSION_MODEL_METHODS.every((method) => methods.includes(method))),
});

/** Independent setup opt-in; the original initialization schemas retain their exact enums. */
export const initializeModelSetupParamsSchema = initializeSessionModelParamsSchema.extend({
  requestSessionModel: z.literal(true).optional(),
  requestModelSetup: z.literal(true),
});
export const initializeModelSetupResponseSchema = initializeCommandRulesResponseSchema.extend({
  capabilities: z
    .array(
      z.enum([
        ...DAILY_CAPABILITIES,
        ...INPUT_QUEUE_METHODS,
        ...MODEL_CAPACITY_METHODS,
        ...TASK_HISTORY_METHODS,
        ...TASK_CHANGE_METHODS,
        ...MEMORY_USAGE_METHODS,
        ...DESKTOP_METHODS,
        ...COMMAND_RULE_METHODS,
        ...SESSION_MODEL_METHODS,
        ...MODEL_SETUP_METHODS,
      ]),
    )
    .refine((methods) => MODEL_SETUP_METHODS.every((method) => methods.includes(method))),
});

/** Explicit opt-in: existing event schemas keep their exact shapes and enums. */
export const initializeSearchStatusParamsSchema = initializeModelSetupParamsSchema.extend({
  requestModelSetup: z.literal(true).optional(),
  requestSearchStatusEvents: z.literal(true),
});
export const initializeSearchStatusResponseSchema = initializeCommandRulesResponseSchema.extend({
  capabilities: z.array(
    z.enum([
      ...DAILY_CAPABILITIES,
      ...INPUT_QUEUE_METHODS,
      ...MODEL_CAPACITY_METHODS,
      ...TASK_HISTORY_METHODS,
      ...TASK_CHANGE_METHODS,
      ...MEMORY_USAGE_METHODS,
      ...DESKTOP_METHODS,
      ...COMMAND_RULE_METHODS,
      ...SESSION_MODEL_METHODS,
      ...MODEL_SETUP_METHODS,
    ]),
  ),
  searchStatusEvents: z.literal(1),
});
export const initializeSearchStatusExecParamsSchema = initializeParamsSchema.extend({
  protocolVersion: z.literal(EXEC_PROTOCOL_VERSION),
  requestSearchStatusEvents: z.literal(true),
});
export const initializeSearchStatusExecResponseSchema = initializeV9ResponseSchema.extend({
  searchStatusEvents: z.literal(1),
});

/** A shared Hunt client validates its owner's exact receipt without renegotiating. */
export const initializeSharedHuntResponseSchema = z.union([
  initializeV12ResponseSchema,
  initializeCeilingResponseSchema,
  initializeInputQueueResponseSchema,
  initializeModelCapacityResponseSchema,
  initializeTaskHistoryResponseSchema,
  initializeTaskChangesResponseSchema,
  initializeMemoryUsageResponseSchema,
  initializeDesktopResponseSchema,
  initializeCommandRulesResponseSchema,
  initializeSessionModelResponseSchema,
  initializeModelSetupResponseSchema,
  initializeSearchStatusResponseSchema,
]);

interface AvailableCapabilities {
  modelSetup?: boolean;
  sessionModel?: boolean;
  commandRules?: boolean;
  desktop?: boolean;
  memoryUsage?: boolean;
  taskChanges?: boolean;
  taskHistory?: boolean;
  modelCapacity?: boolean;
  modelDiscovery?: boolean;
  runtime: boolean;
  history: boolean;
  shutdown: boolean;
  submission: boolean;
  queries: boolean;
  skills?: boolean;
  mcp?: boolean;
  exec?: boolean;
  imageInput?: boolean;
  network?: boolean;
  huntPlan?: boolean;
  huntArtifacts?: boolean;
  fileSuggestions?: boolean;
  fileInput?: boolean;
  init?: boolean;
  taskPlan?: boolean;
  sessionPlan?: boolean;
  sessionUsage?: boolean;
  workspaceDiff?: boolean;
  taskObservation?: boolean;
  permissionCeiling?: boolean;
  /** Set only after the complete durable queue, consumers and connection routes are installed. */
  inputQueue?: boolean;
}

/** Preserve old negotiation behavior; advertise new owned operations only when wired. */
export function capabilitiesForProtocol(
  version: string,
  available: AvailableCapabilities,
): readonly string[] {
  if (version === INPUT_QUEUE_PROTOCOL_VERSION)
    return [
      ...capabilitiesForProtocol(DAILY_PROTOCOL_VERSION, available),
      ...(available.inputQueue === true && available.permissionCeiling === true
        ? INPUT_QUEUE_METHODS
        : []),
    ];
  const filterSkills = (methods: readonly string[]): readonly string[] =>
    methods.filter((method) => !method.startsWith("skills/") || available.skills === true);
  if (version === PROTOCOL_VERSION) return filterSkills(CAPABILITIES);
  if (
    [
      SCHEDULER_PROTOCOL_VERSION,
      SKILLS_PROTOCOL_VERSION,
      MCP_PROTOCOL_VERSION,
      EXEC_PROTOCOL_VERSION,
      IMAGE_PROTOCOL_VERSION,
      NETWORK_PROTOCOL_VERSION,
      HUNT_PROTOCOL_VERSION,
      DAILY_PROTOCOL_VERSION,
    ].includes(version)
  ) {
    const base = available.runtime
      ? [HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(version)
        ? HUNT_CAPABILITIES
        : version === NETWORK_PROTOCOL_VERSION
          ? NETWORK_CAPABILITIES
          : version === IMAGE_PROTOCOL_VERSION
            ? IMAGE_CAPABILITIES
            : version === EXEC_PROTOCOL_VERSION
              ? EXEC_CAPABILITIES
              : version === MCP_PROTOCOL_VERSION
                ? MCP_CAPABILITIES
                : version === SKILLS_PROTOCOL_VERSION
                  ? SKILLS_CAPABILITIES
                  : SCHEDULER_CAPABILITIES
      : [
            MCP_PROTOCOL_VERSION,
            EXEC_PROTOCOL_VERSION,
            IMAGE_PROTOCOL_VERSION,
            NETWORK_PROTOCOL_VERSION,
            HUNT_PROTOCOL_VERSION,
            DAILY_PROTOCOL_VERSION,
          ].includes(version)
        ? [
            ...ATTACH_CAPABILITIES,
            ...MCP_METHODS,
            ...([NETWORK_PROTOCOL_VERSION, HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(
              version,
            )
              ? NETWORK_METHODS
              : []),
            ...([HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(version)
              ? [HUNT_PLAN_CAPABILITY, ...HUNT_ARTIFACT_METHODS]
              : []),
          ]
        : ATTACH_CAPABILITIES;
    const methods = [
      ...base,
      ...(version === DAILY_PROTOCOL_VERSION && available.fileSuggestions === true
        ? ["session/fileSuggestions"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.fileInput === true && available.submission
        ? ["session/send-files"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.init === true && available.submission
        ? ["session/init"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.taskPlan === true ? ["task/plan"] : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.sessionPlan === true
        ? ["session/plan"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.workspaceDiff === true
        ? ["session/workspaceDiff"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.sessionUsage === true
        ? ["session/usage"]
        : []),
      ...(version === DAILY_PROTOCOL_VERSION && available.taskObservation === true
        ? ["task/observe", "task/unobserve", "task/event"]
        : []),
    ];
    return filterSkills(
      methods.filter((method) => {
        if (method === HUNT_PLAN_CAPABILITY) return available.huntPlan === true;
        if ((HUNT_ARTIFACT_METHODS as readonly string[]).includes(method))
          return available.huntArtifacts === true;
        if ((NETWORK_METHODS as readonly string[]).includes(method))
          return available.network === true;
        if ((SESSION_INPUT_METHODS as readonly string[]).includes(method))
          return available.imageInput === true && available.submission;
        if ((EXEC_METHODS as readonly string[]).includes(method)) return available.exec === true;
        if ((MCP_METHODS as readonly string[]).includes(method)) return available.mcp === true;
        if (method === "session/history") return available.history;
        if (method === "session/send-submission" || method === "session/taskAccepted")
          return available.submission;
        if (
          method === "scheduler/status" ||
          method === "task/inspect" ||
          method === "task/evidence"
        )
          return available.queries;
        return true;
      }),
    );
  }
  if ([HISTORY_PROTOCOL_VERSION, MEMORY_PROTOCOL_VERSION].includes(version) && available.runtime)
    return filterSkills(
      (version === MEMORY_PROTOCOL_VERSION ? MEMORY_CAPABILITIES : HISTORY_CAPABILITIES).filter(
        (method) => method !== "session/history" || available.history,
      ),
    );
  if (version === SHUTDOWN_PROTOCOL_VERSION && available.shutdown)
    return filterSkills(SHUTDOWN_CAPABILITIES);
  return filterSkills(ATTACH_CAPABILITIES);
}

/** Owns the connection's exact version and its single initialization receipt. */
export class ConnectionProtocol {
  initialized = false;
  version: string = PROTOCOL_VERSION;
  #permissionCeilingEnabled = false;
  #nonInteractive = false;
  #modelDiscoveryEnabled = false;
  #modelCapacityEnabled = false;
  #taskHistoryEnabled = false;
  #taskChangesEnabled = false;
  #memoryUsageEnabled = false;
  #desktopEnabled = false;
  #commandRulesEnabled = false;
  #sessionModelEnabled = false;
  #modelSetupEnabled = false;
  #searchStatusEventsEnabled = false;
  get searchStatusEventsEnabled(): boolean {
    return this.#searchStatusEventsEnabled;
  }
  get modelSetupEnabled(): boolean {
    return this.#modelSetupEnabled;
  }
  get sessionModelEnabled(): boolean {
    return this.#sessionModelEnabled;
  }
  get commandRulesEnabled(): boolean {
    return this.#commandRulesEnabled;
  }
  get desktopEnabled(): boolean {
    return this.#desktopEnabled;
  }
  get memoryUsageEnabled(): boolean {
    return this.#memoryUsageEnabled;
  }
  get taskChangesEnabled(): boolean {
    return this.#taskChangesEnabled;
  }
  get taskHistoryEnabled(): boolean {
    return this.#taskHistoryEnabled;
  }
  get modelCapacityEnabled(): boolean {
    return this.#modelCapacityEnabled;
  }
  get modelDiscoveryEnabled(): boolean {
    return this.#modelDiscoveryEnabled;
  }
  /** Existing operations retain their exact .13 DTO and event projection under .14. */
  get legacyVersion(): string {
    return this.version === INPUT_QUEUE_PROTOCOL_VERSION ? DAILY_PROTOCOL_VERSION : this.version;
  }
  get nonInteractive(): boolean {
    return this.#nonInteractive;
  }
  get permissionCeilingEnabled(): boolean {
    return this.#permissionCeilingEnabled;
  }

  constructor(
    private readonly deps: {
      instanceId: string;
      available(): AvailableCapabilities;
      connectApprovals(): void;
      onInitialized(): void;
      send(value: unknown): boolean;
      fail(id: string, code: number, message: string): void;
      failOperation(id: string, error: unknown): void;
    },
  ) {}

  initialize(id: string, params: unknown): void {
    const input = z
      .union([
        initializeSearchStatusParamsSchema,
        initializeSearchStatusExecParamsSchema,
        initializeModelSetupParamsSchema,
        initializeParamsSchema,
        initializeCeilingParamsSchema,
        initializeInputQueueParamsSchema,
        initializeModelCapacityParamsSchema,
        initializeTaskHistoryParamsSchema,
        initializeTaskChangesParamsSchema,
        initializeMemoryUsageParamsSchema,
        initializeDesktopParamsSchema,
        initializeCommandRulesParamsSchema,
        initializeSessionModelParamsSchema,
        initializeModelDiscoveryParamsSchema,
      ])
      .safeParse(params);
    if (!input.success) this.deps.fail(id, -32602, "Invalid params");
    else if (this.initialized) this.deps.fail(id, -32003, "Already initialized");
    else if (
      ![
        PROTOCOL_VERSION,
        ATTACH_PROTOCOL_VERSION,
        SHUTDOWN_PROTOCOL_VERSION,
        HISTORY_PROTOCOL_VERSION,
        MEMORY_PROTOCOL_VERSION,
        SCHEDULER_PROTOCOL_VERSION,
        SKILLS_PROTOCOL_VERSION,
        MCP_PROTOCOL_VERSION,
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
        INPUT_QUEUE_PROTOCOL_VERSION,
      ].includes(input.data.protocolVersion)
    )
      this.deps.fail(id, -32001, "Unsupported protocol version");
    else if (
      input.data.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION &&
      !("nonInteractive" in input.data)
    )
      this.deps.fail(id, -32602, "输入队列需要显式上限协商和交互模式参数。");
    else {
      const previousVersion = this.version;
      // Existing capability getters inspect the candidate version synchronously before acceptance.
      this.version = input.data.protocolVersion;
      try {
        if ("requestModelSetup" in input.data && this.deps.available().modelSetup !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon模型设置完整调用链不可用。");
          return;
        }
        if ("requestSessionModel" in input.data && this.deps.available().sessionModel !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon会话选模完整调用链不可用。");
          return;
        }
        if ("requestCommandRules" in input.data && this.deps.available().commandRules !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon 持久命令规则完整调用链不可用。");
          return;
        }
        if ("requestDesktop" in input.data && this.deps.available().desktop !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon 宿主访问完整调用链不可用；未申请授权。");
          return;
        }
        if ("requestMemoryUsage" in input.data && this.deps.available().memoryUsage !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon后台记忆用量不可用；未发送查询。");
          return;
        }
        if ("requestTaskChanges" in input.data && this.deps.available().taskChanges !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon任务成果审查不可用；未发送查询。");
          return;
        }
        if ("requestTaskHistory" in input.data && this.deps.available().taskHistory !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon持久任务历史不可用；未发送查询。");
          return;
        }
        if ("requestModelCapacity" in input.data && this.deps.available().modelCapacity !== true) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon共享容量管理不可用；未发送请求。");
          return;
        }
        if (
          "requestModelDiscovery" in input.data &&
          this.deps.available().modelDiscovery !== true
        ) {
          this.version = previousVersion;
          this.deps.fail(id, -32001, "Daemon模型发现不可用；未发送请求。");
          return;
        }
        if (this.version === INPUT_QUEUE_PROTOCOL_VERSION) {
          const available = this.deps.available();
          if (available.inputQueue !== true || available.permissionCeiling !== true) {
            this.version = previousVersion;
            this.deps.fail(id, -32001, "完整输入队列尚不可用；原草稿保留，请使用已支持的协议。");
            return;
          }
        }
        this.deps.connectApprovals();
      } catch (error) {
        this.version = previousVersion;
        this.deps.failOperation(id, error);
        return;
      }
      this.initialized = true;
      this.#nonInteractive = "nonInteractive" in input.data && input.data.nonInteractive;
      this.#searchStatusEventsEnabled = "requestSearchStatusEvents" in input.data;
      this.deps.onInitialized();
      const available = this.deps.available();
      this.#memoryUsageEnabled =
        "requestMemoryUsage" in input.data && available.memoryUsage === true;
      this.#desktopEnabled = "requestDesktop" in input.data && available.desktop === true;
      this.#commandRulesEnabled =
        "requestCommandRules" in input.data && available.commandRules === true;
      this.#sessionModelEnabled =
        "requestSessionModel" in input.data && available.sessionModel === true;
      this.#modelSetupEnabled = "requestModelSetup" in input.data && available.modelSetup === true;
      this.#modelDiscoveryEnabled =
        "requestModelDiscovery" in input.data && available.modelDiscovery === true;
      this.#modelCapacityEnabled =
        "requestModelCapacity" in input.data && available.modelCapacity === true;
      this.#taskHistoryEnabled =
        "requestTaskHistory" in input.data && available.taskHistory === true;
      this.#taskChangesEnabled =
        "requestTaskChanges" in input.data && available.taskChanges === true;
      this.#permissionCeilingEnabled =
        this.legacyVersion === DAILY_PROTOCOL_VERSION &&
        "requestPermissionCeiling" in input.data &&
        input.data.requestPermissionCeiling === true &&
        available.permissionCeiling === true;
      this.deps.send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: this.version,
          serverVersion: SERVER_VERSION,
          instanceId: this.deps.instanceId,
          capabilities: [
            ...capabilitiesForProtocol(this.version, available),
            ...(this.#modelDiscoveryEnabled ? ["model/discover"] : []),
            ...(this.#modelCapacityEnabled ? MODEL_CAPACITY_METHODS : []),
            ...(this.#taskHistoryEnabled ? TASK_HISTORY_METHODS : []),
            ...(this.#taskChangesEnabled ? TASK_CHANGE_METHODS : []),
            ...(this.#memoryUsageEnabled ? MEMORY_USAGE_METHODS : []),
            ...(this.#desktopEnabled ? DESKTOP_METHODS : []),
            ...(this.#commandRulesEnabled ? COMMAND_RULE_METHODS : []),
            ...(this.#sessionModelEnabled ? SESSION_MODEL_METHODS : []),
            ...(this.#modelSetupEnabled ? MODEL_SETUP_METHODS : []),
          ],
          ...(this.#searchStatusEventsEnabled ? { searchStatusEvents: 1 as const } : {}),
          ...(this.#permissionCeilingEnabled
            ? { permissionCeiling: PERMISSION_CEILING_FIELDS }
            : {}),
          ...([HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(this.legacyVersion) &&
          available.huntPlan === true
            ? { huntPlan: HUNT_PLAN_FIELDS }
            : {}),
        },
      });
    }
  }
}
