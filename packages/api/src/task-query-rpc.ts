import { SandboxRequests } from "./sandbox-rpc.js";
import type { SandboxDiagnostics } from "./sandbox-diagnostics.js";
import type { ConnectionProtocol } from "./protocol-initialization.js";
import { LogRequests } from "./log-rpc.js";
import type { RuntimeLogs } from "./runtime-logs.js";
import type { PheromoneBus } from "@codant/core/bus";
import {
  taskCatalogParamsSchema,
  taskHistoryParamsSchema,
  taskHistorySourceParamsSchema,
} from "./task-history-protocol.js";
import { taskChangeListParamsSchema, taskChangeReadParamsSchema } from "./task-change-protocol.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import type { SessionEventRouter } from "./session-events.js";
import { TaskObservationRequests } from "./task-observe-rpc.js";
import { taskPlanParamsSchema } from "./task-plan-protocol.js";
import { sessionPlanParamsSchema } from "./session-plan-protocol.js";
import { sessionUsageParamsSchema } from "./session-usage-protocol.js";
import type { TaskQuery } from "./task-query.js";
import { TaskQueryError } from "./task-query-source.js";
import {
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
} from "./protocol.js";
import {
  schedulerStatusParamsSchema,
  taskInspectParamsSchema,
  taskEvidenceParamsSchema,
} from "./scheduler-protocol.js";

interface TaskQueryDependencies {
  readonly logs?: RuntimeLogs;
  readonly sandboxDiagnostics?: SandboxDiagnostics | undefined;
  readonly logProtocolVersion?: string;
  readonly queries: TaskQuery | undefined;
  readonly protocolVersion: string;
  readonly taskHistoryEnabled?: boolean;
  readonly taskChangesEnabled?: boolean;
  readonly supportsSearchStatusEvents?: boolean;
  readonly bus?: PheromoneBus;
  readonly events?: SessionEventRouter | undefined;
  alive?(): boolean;
  backlogged?(): boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** Observer cancellation is transport-local and never enters task/cancel or a business owner. */
export class TaskQueryRequests {
  readonly #logs: LogRequests;
  readonly #sandbox: SandboxRequests;
  readonly #observations = new Set<AbortController>();
  readonly #taskObservers: TaskObservationRequests | undefined;
  #disposed = false;
  #usagePending = false;
  constructor(private readonly deps: TaskQueryDependencies) {
    this.#sandbox = new SandboxRequests({
      get diagnostics() {
        return deps.sandboxDiagnostics;
      },
      get version() {
        return deps.logProtocolVersion ?? "";
      },
      run: deps.run,
      send: deps.send,
      fail: deps.fail,
    });
    this.#logs = new LogRequests({
      get logs() {
        return deps.logs;
      },
      get version() {
        return deps.logProtocolVersion ?? "";
      },
      run: deps.run,
      send: deps.send,
      fail: deps.fail,
    });
    if (deps.bus !== undefined) {
      this.#taskObservers = new TaskObservationRequests({
        bus: deps.bus,
        get events() {
          return deps.events;
        },
        get queries() {
          return deps.queries;
        },
        get protocolVersion() {
          return deps.protocolVersion;
        },
        get supportsSearchStatusEvents() {
          return deps.supportsSearchStatusEvents === true;
        },
        get alive() {
          return deps.alive?.() === true;
        },
        backlogged: () => deps.backlogged?.() ?? false,
        send: (value) => deps.send(value),
        fail: (id, code, message) => deps.fail(id, code, message),
        failOperation: (id, error) => deps.failOperation(id, error),
      });
    }
  }

  get availableCapabilities(): {
    queries: boolean;
    taskPlan: boolean;
    sessionPlan: boolean;
    sessionUsage: boolean;
    taskObservation: boolean;
    taskHistory: boolean;
    taskChanges: boolean;
  } {
    return {
      queries: this.deps.queries !== undefined,
      taskHistory: this.deps.queries?.historySupported === true,
      taskChanges: this.deps.queries?.changesSupported === true,
      taskPlan: this.deps.queries?.planSupported === true,
      sessionPlan: this.deps.queries?.sessionPlanSupported === true,
      sessionUsage:
        this.deps.queries?.sessionUsageSupported === true && this.deps.alive !== undefined,
      taskObservation:
        this.#taskObservers?.supported === true &&
        this.deps.alive !== undefined &&
        this.deps.backlogged !== undefined,
    };
  }

  endInput(): void {
    this.#taskObservers?.dispose();
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#sandbox.dispose();
    for (const observer of this.#observations) observer.abort(new Error("任务查询连接已关闭"));
    this.endInput();
    return Promise.resolve();
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (this.#sandbox.handle(id, method, params) || this.#logs.handle(id, method, params))
      return true;
    if (method === "task/observe" || method === "task/unobserve") {
      if (this.#taskObservers !== undefined) return this.#taskObservers.handle(id, method, params);
      this.deps.fail(id, -32601, "Task observation requires the original task source");
      return true;
    }
    if (
      ![
        "scheduler/status",
        "task/inspect",
        "task/evidence",
        "task/plan",
        "session/plan",
        "session/usage",
        "task/catalog",
        "task/history",
        "task/changeList",
        "task/changeRead",
      ].includes(method)
    )
      return false;
    if (
      (method === "task/changeList" || method === "task/changeRead") &&
      (!this.deps.taskChangesEnabled || !this.availableCapabilities.taskChanges)
    ) {
      this.deps.fail(id, -32601, "任务成果需要协议0.14显式 taskChanges 协商与原成果owner。");
      return true;
    }
    if (
      (method === "task/catalog" || method === "task/history") &&
      (!this.deps.taskHistoryEnabled || !this.availableCapabilities.taskHistory)
    ) {
      this.deps.fail(
        id,
        -32601,
        "任务历史需要协议0.14显式 taskHistory 协商与原历史owner，请升级并重连。",
      );
      return true;
    }
    if (
      method === "task/plan" &&
      (this.deps.protocolVersion !== DAILY_PROTOCOL_VERSION || !this.deps.queries?.planSupported)
    ) {
      this.deps.fail(id, -32601, "计划查询需要协议0.13及原任务轨迹来源，请升级并重连。");
      return true;
    }
    if (
      method === "session/plan" &&
      (this.deps.protocolVersion !== DAILY_PROTOCOL_VERSION ||
        !this.deps.queries?.sessionPlanSupported)
    ) {
      this.deps.fail(id, -32601, "会话计划查询需要协议0.13及原会话历史来源，请升级并重连。");
      return true;
    }
    if (
      method === "session/usage" &&
      (this.deps.protocolVersion !== DAILY_PROTOCOL_VERSION ||
        !this.availableCapabilities.sessionUsage ||
        this.#disposed ||
        this.deps.alive?.() !== true)
    ) {
      this.deps.fail(
        id,
        -32601,
        "会话用量查询需要协议0.13及原票据、轨迹和上下文owner，请升级并重连。",
      );
      return true;
    }
    if (
      ![
        SCHEDULER_PROTOCOL_VERSION,
        SKILLS_PROTOCOL_VERSION,
        MCP_PROTOCOL_VERSION,
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(this.deps.protocolVersion) ||
      this.deps.queries === undefined
    ) {
      this.deps.fail(id, -32601, "完整调度查询需要已装配查询源的协议0.6，请升级 daemon/client。");
      return true;
    }
    if (id.length > 256) {
      this.deps.fail(id, -32602, "Query request id exceeds 256 characters");
      return true;
    }
    const query = this.deps.queries;
    let operation: (signal: AbortSignal) => unknown;
    if (method === "task/changeList") {
      const parsed = taskChangeListParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.changeList(parsed.data, id, signal);
    } else if (method === "task/changeRead") {
      const parsed = taskChangeReadParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.changeRead(parsed.data, id, signal);
    } else if (method === "task/catalog") {
      const parsed = taskCatalogParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.catalog(parsed.data, id, signal);
    } else if (method === "task/history") {
      const sources = taskHistorySourceParamsSchema.safeParse(params);
      const parsed = sources.success ? sources : taskHistoryParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.history(parsed.data, id, signal);
    } else if (method === "session/usage") {
      const parsed = sessionUsageParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      if (this.#usagePending) {
        this.deps.fail(id, -32003, "原会话用量查询尚未实际结算，请等待或重连。");
        return true;
      }
      operation = (signal) => query.sessionUsage(parsed.data, id, signal);
      this.#usagePending = true;
    } else if (method === "session/plan") {
      const parsed = sessionPlanParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.sessionPlan(parsed.data, id, signal);
    } else if (method === "task/plan") {
      const parsed = taskPlanParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.plan(parsed.data, id, signal);
    } else if (method === "scheduler/status") {
      const parsed = schedulerStatusParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = () => query.status(id);
    } else if (method === "task/inspect") {
      const parsed = taskInspectParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.inspect(parsed.data, id, signal);
    } else {
      const parsed = taskEvidenceParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = (signal) => query.evidence(parsed.data, id, signal);
    }
    const observer = new AbortController();
    this.#observations.add(observer);
    if (this.#disposed) observer.abort(new Error("任务查询连接已关闭"));
    this.deps.run(
      async () => {
        try {
          observer.signal.throwIfAborted();
          const result = await operation(observer.signal);
          observer.signal.throwIfAborted();
          const response = { jsonrpc: "2.0", id, result };
          if (Buffer.byteLength(JSON.stringify(response) + "\n", "utf8") > 32 * 1024)
            throw new Error("Task query response exceeds its bounded page; reopen the query");
          this.deps.send(response);
        } finally {
          this.#observations.delete(observer);
          if (method === "session/usage") this.#usagePending = false;
        }
      },
      (error) => {
        if (error instanceof TaskQueryError) this.deps.fail(id, error.code, error.message);
        else this.deps.failOperation(id, error);
      },
    );
    return true;
  }
}

/** Keep current and legacy protocol views together at the query boundary. */
export function connectTaskQueries(
  deps: Omit<
    TaskQueryDependencies,
    | "protocolVersion"
    | "logProtocolVersion"
    | "taskHistoryEnabled"
    | "taskChangesEnabled"
    | "supportsSearchStatusEvents"
  >,
  protocol: ConnectionProtocol,
  sandboxDiagnostics?: SandboxDiagnostics,
): TaskQueryRequests {
  return new TaskQueryRequests({
    ...deps,
    sandboxDiagnostics,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get logProtocolVersion() {
      return protocol.version;
    },
    get taskHistoryEnabled() {
      return protocol.taskHistoryEnabled;
    },
    get taskChangesEnabled() {
      return protocol.taskChangesEnabled;
    },
    get supportsSearchStatusEvents() {
      return protocol.searchStatusEventsEnabled;
    },
  });
}
