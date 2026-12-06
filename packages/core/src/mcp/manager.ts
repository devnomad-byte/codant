/** One daemon Manager: current tool admission and calls consume its owned complete catalog. */
import { McpConnection, McpRequestError } from "./client.js";
import type { McpCallOptions } from "./client.js";
import type { McpCapacityResolver } from "./contracts.js";
import { HttpTransport, StdioTransport } from "./transport.js";
import type { FetchLike } from "./transport.js";
import type { ToolSpec } from "../model/types.js";
import { ModelFailure } from "../model/types.js";
import type { ModelClient } from "../model/client.js";
import { McpManagerConnections } from "./manager-connections.js";
import { mcpEnabled, mcpDestination } from "./manager-state.js";
import type { McpRuntimeConfig, McpServerEntry, McpRuntimeStatus } from "./manager-state.js";
import type { McpCatalogSnapshot } from "./manager-catalog.js";
import type { McpToolResult } from "./notification.js";
import type { McpRequestEvidence } from "./request-error.js";
import { renderToolResult } from "./result-view.js";
import { assertBoundedJson, protocolRecord } from "./protocol.js";
import { MCP_SCHEMA_DATA_BYTES } from "./schema-boundary.js";
import { mcpDeadline } from "./negotiation.js";
import { captureMcpInspectionProjection, createMcpCredentialSnapshot } from "./credentials.js";
import { createMcpProjection } from "./redaction.js";
import type { McpProjection } from "./redaction.js";
import { McpManagerInspection } from "./manager-inspection.js";
import type { McpManagementServer, McpManagementTool } from "./manager-inspection.js";
import { McpManagerManagement } from "./manager-management.js";
import type {
  McpManagementAction,
  McpManagementResult,
  McpReloadResult,
} from "./manager-management.js";
export { renderContent, MCP_OUTPUT_MAX } from "./result-view.js";

export type McpServerUserConfig = McpRuntimeConfig;
export interface McpServerStatus {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly status: "connected" | "failed";
  readonly toolCount: number;
  readonly error?: string;
  readonly serverName?: string;
}
export interface McpToolSelection {
  readonly server: string;
  readonly rawTool: string;
  readonly connectionId: string;
  readonly catalogRevision: string;
  readonly schemaEpoch: number;
}
export interface McpCallResult extends McpRequestEvidence {
  readonly output: string;
  readonly outcome: "succeeded" | "failed" | "unknown";
  readonly result?: McpToolResult;
  readonly outputValidation?: "not_declared" | "valid" | "invalid";
  readonly cause?: unknown;
}
export interface McpManagerCallOptions extends McpCallOptions {
  readonly expectedConnectionId?: string;
  readonly expectedCatalogRevision?: string;
  readonly expectedSchemaEpoch?: number;
}
export interface McpServerDetails {
  readonly modelRejected?: { readonly count: number; readonly reason: string };
  readonly configSource?: string;
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly status: McpRuntimeStatus;
  readonly enabled: boolean;
  readonly runtimeOverride?: boolean;
  readonly operation: number;
  readonly destination?: string;
  readonly error?: string;
  readonly connectionId?: string;
  readonly catalogRevision?: string;
  readonly schemaEpoch?: number;
  readonly serverName?: string;
  readonly protocolVersion?: string;
  readonly protocolEra?: "legacy" | "modern";
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly notification: McpServerEntry["notification"];
  readonly counts?: McpCatalogSnapshot["counts"];
  readonly lastSuccessfulCounts?: McpCatalogSnapshot["counts"];
  readonly metadata?: McpCatalogSnapshot["metadata"];
}

export class McpManager {
  readonly #runtime: McpManagerConnections;
  readonly #fetchImpl: FetchLike | undefined;
  readonly #projections = new WeakMap<McpConnection, McpProjection>();
  readonly #outputObservers = new Set<(projection: McpProjection | undefined) => void>();
  readonly #inspection = new McpManagerInspection();
  readonly #management: McpManagerManagement;
  constructor(
    fetchImpl?: FetchLike,
    readonly configSource?: string,
    private readonly modelClient?: Pick<ModelClient, "capacityForMcp">,
  ) {
    this.#fetchImpl = fetchImpl;
    this.#runtime = new McpManagerConnections(
      (name, config) => this.createConnection(name, config),
      (entry) => this.#inspection.configured(entry, configSource),
      (entry, catalog, connection) =>
        this.#inspection.published(entry.name, catalog, this.#projections.get(connection), {
          serverInformation: connection.serverInformation,
          capabilities: connection.serverCapabilities,
          ...(connection.serverInstructions === undefined
            ? {}
            : { instructions: connection.serverInstructions }),
          protocolVersion: connection.negotiatedVersion,
          ...(connection.protocolEra === undefined ? {} : { protocolEra: connection.protocolEra }),
        }),
      (entry) => {
        if (this.#outputObservers.size === 0 || entry.config === undefined) return;
        try {
          this.#notifyOutput(captureMcpInspectionProjection(entry.config));
        } catch {
          this.#notifyOutput(undefined);
        }
      },
    );
    this.#management = new McpManagerManagement({
      source: configSource,
      isOpen: () => !this.#runtime.closed,
      select: (serverId) => this.#inspection.resolve(this.#runtime.entries.values(), serverId),
      server: (entry) => this.#inspection.server(entry, this.#details(entry.name, false)!),
      servers: () => this.listManagementServers(),
      operate: (name, action) =>
        action === "enable"
          ? this.enable(name)
          : action === "disable"
            ? this.disable(name)
            : action === "refresh"
              ? this.refresh(name)
              : this.reconnect(name),
      reconcile: (configs) => this.reconcileConfigs(configs),
      matches: (configs) =>
        this.#runtime.entries.size === Object.keys(configs).length &&
        [...this.#runtime.entries.values()].every(
          (entry) => JSON.stringify(entry.config) === JSON.stringify(configs[entry.name]),
        ),
    });
  }
  connect(configs: Readonly<Record<string, McpServerUserConfig>>): Promise<void> {
    return this.#runtime.connect(configs);
  }
  connectOne(name: string, config: McpServerUserConfig): Promise<boolean> {
    return this.#runtime.connectOne(name, config);
  }
  protected createConnection(name: string, config: McpServerUserConfig): McpConnection {
    const snapshot = createMcpCredentialSnapshot(config);
    // Publish the actual credential snapshot before either transport is constructed.
    this.#notifyOutput(snapshot.projection);
    const mode = config.protocol_mode ?? (config.url !== undefined ? "auto" : "legacy");
    const capacity: McpCapacityResolver | undefined =
      config.capacity_groups === undefined
        ? undefined
        : async (context) => {
            if (this.modelClient === undefined)
              throw new ModelFailure("INVALID", "关联MCP缺少原宿主共享容量owner，未发送");
            return this.modelClient.capacityForMcp(name, config, context);
          };
    if (config.url !== undefined) {
      const connection = new McpConnection(
        new HttpTransport({
          url: config.url,
          ...(snapshot.bearerToken === undefined ? {} : { bearerToken: snapshot.bearerToken }),
          headers: snapshot.headers,
          ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl }),
          ...(capacity === undefined ? {} : { capacity }),
        }),
        mode,
      );
      this.#projections.set(connection, snapshot.projection);
      const entry = this.#runtime.entries.get(name);
      if (entry) this.#inspection.connected(entry, snapshot.projection, this.configSource);
      return connection;
    }
    if (config.command === undefined) throw new Error("MCP 服务器缺 command 或 url");
    const connection = new McpConnection(
      new StdioTransport(
        {
          command: config.command,
          args: config.args ?? [],
          env: snapshot.env,
          ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        },
        snapshot.projection,
        capacity,
      ),
      mode,
    );
    this.#projections.set(connection, snapshot.projection);
    const entry = this.#runtime.entries.get(name);
    if (entry) this.#inspection.connected(entry, snapshot.projection, this.configSource);
    return connection;
  }
  isCurrentSelection(modelName: string, selection: McpToolSelection): boolean {
    const current = this.resolveTool(modelName);
    return (
      current?.server === selection.server &&
      current.rawTool === selection.rawTool &&
      current.connectionId === selection.connectionId &&
      current.catalogRevision === selection.catalogRevision &&
      current.schemaEpoch === selection.schemaEpoch
    );
  }
  captureToolProjection(selection: McpToolSelection): McpProjection | undefined {
    const entry = this.#runtime.entries.get(selection.server);
    const modelName = entry?.catalog?.tools.find(
      (row) => row.tool.name === selection.rawTool,
    )?.modelName;
    if (
      !entry?.connection ||
      modelName === undefined ||
      !this.isCurrentSelection(modelName, selection)
    )
      return undefined;
    return this.#projections.get(entry.connection) ?? createMcpProjection();
  }
  /** Read-only output protection; this snapshot grants no tool or connection authority. */
  captureOutputProjections(): readonly McpProjection[] {
    if (this.#runtime.closed)
      throw new ModelFailure("INVALID", "MCP 输出安全检查来源已关闭；本次模型请求未发送。");
    const projections = new Set<McpProjection>();
    for (const entry of this.#runtime.entries.values()) {
      if (entry.connection === undefined) {
        if (entry.status === "connecting" && entry.config !== undefined && mcpEnabled(entry))
          projections.add(captureMcpInspectionProjection(entry.config));
        continue;
      }
      const projection = this.#projections.get(entry.connection);
      if (projection === undefined)
        throw new ModelFailure("INVALID", "MCP 输出安全检查来源未确认；本次模型请求未发送。");
      projections.add(projection);
    }
    return Object.freeze([...projections]);
  }
  #notifyOutput(projection: McpProjection | undefined): void {
    for (const observer of this.#outputObservers) {
      try {
        observer(projection);
      } catch {
        // A failed observer must not grant an unprotected model result.
        try {
          observer(undefined);
        } catch {
          // The owning request is responsible for its own synchronous callback.
        }
      }
    }
  }
  /** Inspection only: observing does not enable or authorize an MCP tool. */
  observeOutputProjections(observer: (projection: McpProjection | undefined) => void): () => void {
    if (this.#runtime.closed)
      throw new ModelFailure("INVALID", "MCP 输出安全检查来源已关闭；本次模型请求未发送。");
    this.#outputObservers.add(observer);
    try {
      for (const projection of this.captureOutputProjections()) observer(projection);
    } catch {
      this.#outputObservers.delete(observer);
      throw new ModelFailure("INVALID", "MCP 输出安全检查来源未确认；本次模型请求未发送。");
    }
    return () => this.#outputObservers.delete(observer);
  }
  #available(entry: McpServerEntry): boolean {
    if (
      this.#runtime.closed ||
      !mcpEnabled(entry) ||
      entry.status !== "connected" ||
      !entry.connection ||
      !entry.catalog
    )
      return false;
    if (
      entry.catalog.connectionId !== entry.connectionId ||
      entry.catalog.schemaEpoch !== this.#runtime.schema.epoch ||
      (entry.catalog.metadata !== undefined &&
        entry.catalog.metadata.ttlMs > 0 &&
        Date.now() >= entry.catalog.metadata.expiresAt)
    ) {
      entry.status = "stale";
      entry.error =
        "MCP catalog expired or schema owner changed; prepare a complete current catalog";
      return false;
    }
    return true;
  }
  tools(): ToolSpec[] {
    return [...this.#runtime.entries.values()].flatMap((entry) =>
      this.#available(entry) ? this.#modelSpecs(entry) : [],
    );
  }
  #modelSpecs(entry: McpServerEntry): ToolSpec[] {
    const projection =
      entry.connection === undefined ? undefined : this.#projections.get(entry.connection);
    return (entry.catalog?.specs ?? []).filter((spec) => {
      try {
        const row = entry.catalog?.tools.find((tool) => tool.modelName === spec.name);
        return (
          row !== undefined &&
          !projection?.containsKnown({ server: entry.name, rawTool: row.tool.name, spec })
        );
      } catch {
        return false;
      }
    });
  }
  async prepareTools(): Promise<ToolSpec[]> {
    this.#runtime.assertOpen();
    await Promise.all(
      [...this.#runtime.entries.values()].map(async (entry) => {
        if (!mcpEnabled(entry)) return;
        if (entry.starting) await entry.starting;
        if (
          entry.connection &&
          (!this.#available(entry) ||
            !entry.catalog?.metadata ||
            entry.catalog.metadata.ttlMs === 0)
        )
          await this.#runtime.refresh(entry.name);
      }),
    );
    return this.tools();
  }
  resolveTool(modelName: string): McpToolSelection | undefined {
    const matches = [...this.#runtime.entries.values()].filter(
      (entry) =>
        this.#available(entry) && this.#modelSpecs(entry).some((spec) => spec.name === modelName),
    );
    if (matches.length !== 1) return undefined;
    const entry = matches[0]!,
      row = entry.catalog!.tools.find(
        (tool) => tool.status === "available" && tool.modelName === modelName,
      )!;
    return Object.freeze({
      server: entry.name,
      rawTool: row.tool.name,
      connectionId: entry.connectionId!,
      catalogRevision: entry.catalog!.revision,
      schemaEpoch: entry.catalog!.schemaEpoch,
    });
  }
  async call(modelName: string, argsJson: string, defaultTimeoutMs = 60_000): Promise<string> {
    return (await this.callResult(modelName, argsJson, defaultTimeoutMs)).output;
  }
  async callResult(
    modelName: string,
    argsJson: string,
    defaultTimeoutMs = 60_000,
    options: McpManagerCallOptions = {},
  ): Promise<McpCallResult> {
    // Capture the original selection before any read-only freshness work. Old callers
    // that only pass a connection identity still cannot authorize a changed declaration.
    const candidates = [...this.#runtime.entries.values()].filter(
      (entry) =>
        !this.#runtime.closed &&
        mcpEnabled(entry) &&
        !entry.retiring &&
        entry.connection &&
        entry.catalog &&
        entry.catalog.connectionId === entry.connectionId &&
        (entry.status === "connected" || entry.status === "stale") &&
        this.#modelSpecs(entry).some((spec) => spec.name === modelName) &&
        entry.catalog.tools.some(
          (row) => row.modelName === modelName && row.status === "available",
        ),
    );
    if (candidates.length !== 1)
      return {
        output: "错误：MCP 工具或当前服务器不可用，请查看 /mcp；未发送。",
        outcome: "failed",
      };
    const entry = candidates[0]!,
      connection = entry.connection!,
      catalog = entry.catalog!;
    const row = catalog.tools.find(
      (tool) => tool.modelName === modelName && tool.status === "available",
    )!;
    const operation = entry.operation,
      notices = entry.notices;
    if (
      (options.expectedConnectionId !== undefined &&
        options.expectedConnectionId !== catalog.connectionId) ||
      (options.expectedCatalogRevision !== undefined &&
        options.expectedCatalogRevision !== catalog.revision) ||
      (options.expectedSchemaEpoch !== undefined &&
        options.expectedSchemaEpoch !== catalog.schemaEpoch)
    )
      return {
        output: "错误：MCP 连接或工具声明已变化，需要重新审批；未发送。",
        outcome: "failed",
      };
    const assertSelection = (): void => {
      if (
        options.signal?.aborted ||
        !this.#available(entry) ||
        entry.connection !== connection ||
        entry.connectionId !== catalog.connectionId ||
        entry.operation !== operation ||
        entry.notices !== notices ||
        entry.catalog?.revision !== catalog.revision ||
        entry.catalog.schemaEpoch !== catalog.schemaEpoch ||
        this.#runtime.schema.epoch !== catalog.schemaEpoch
      )
        throw new McpRequestError("MCP 连接、目录、schema 或准入已变化；未发送", "failed");
    };
    let args: Record<string, unknown>;
    let timeout: number;
    try {
      if (typeof argsJson !== "string" || Buffer.byteLength(argsJson) > MCP_SCHEMA_DATA_BYTES)
        throw new Error("MCP arguments exceed 256 KiB");
      const parsed: unknown = JSON.parse(argsJson);
      if (!protocolRecord(parsed)) throw new Error("MCP arguments must be an object");
      assertBoundedJson(parsed, MCP_SCHEMA_DATA_BYTES, 32, 16_384);
      args = parsed;
      timeout =
        entry.config?.tool_timeout_sec === undefined
          ? defaultTimeoutMs
          : entry.config.tool_timeout_sec * 1000;
      mcpDeadline(timeout);
    } catch (cause) {
      return {
        output: "错误：MCP 参数必须为有界 JSON 对象，超时必须合法；未发送。",
        outcome: "failed",
        cause,
      };
    }
    try {
      options.signal?.throwIfAborted();
      if (!this.#available(entry) || !catalog.metadata || catalog.metadata.ttlMs === 0) {
        if (!(await this.#runtime.refresh(entry.name)))
          return {
            output: "错误：MCP 完整目录无法刷新；保留的旧内容仅供查看，未发送。",
            outcome: "failed",
          };
      }
      assertSelection();
      const validation = await this.#runtime.schema.run(
        { kind: "validate", scope: catalog.scope, schema: row.tool.inputSchema, value: args },
        {
          expectedEpoch: catalog.schemaEpoch,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      if (validation.reply.kind !== "validate" || !validation.reply.valid)
        return { output: "错误：MCP 参数不符合原工具 inputSchema；未发送。", outcome: "failed" };
      assertSelection();
    } catch (cause) {
      return {
        output: "错误：MCP 参数校验或原目录准入已失效，请刷新并重新审批；未发送。",
        outcome: "failed",
        cause,
      };
    }
    let result: McpToolResult;
    try {
      if (entry.config?.capacity_groups !== undefined && !connection.capacityControlled)
        throw new McpRequestError(
          "原MCP传输未确认共享容量接线，未发送",
          "failed",
          new ModelFailure("INVALID", "原MCP传输未确认共享容量与真实发送时点，未发送"),
        );
      result = await connection.callTool(row.tool.name, args, timeout, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.capacityContext === undefined
          ? {}
          : { capacityContext: options.capacityContext }),
        beforeSend: () => {
          options.beforeSend?.();
          assertSelection();
        },
      });
    } catch (error) {
      // Preserve caller guards (including durable storage failures) unchanged.
      if (!(error instanceof McpRequestError)) throw error;
      return {
        output:
          error.outcome === "unknown"
            ? "错误：MCP 请求已发但结果待核查；原资源占用保留，请勿自动重试。"
            : error.cause instanceof ModelFailure
              ? "错误：共享容量准入失败：" +
                error.cause.message +
                "。用量未知的工具请配置独立RPM/并发组。"
              : "错误：MCP 请求失败，请检查服务器响应、当前连接、目录和授权。",
        outcome: error.outcome,
        ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
        ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode }),
        ...(error.rpcError === undefined ? {} : { rpcError: error.rpcError }),
        ...(Object.hasOwn(error, "rpcData") ? { rpcData: error.rpcData } : {}),
        ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
        ...(error.timedOut === undefined ? {} : { timedOut: error.timedOut }),
        ...(error.rawResult === undefined ? {} : { rawResult: error.rawResult }),
        ...(error.cause === undefined ? {} : { cause: error.cause }),
      };
    }
    let outcome: McpCallResult["outcome"] = result.isError ? "failed" : "succeeded";
    let outputValidation: McpCallResult["outputValidation"] =
      row.tool.outputSchema === undefined ? "not_declared" : undefined;
    let cause: unknown;
    if (!result.isError && row.tool.outputSchema !== undefined) {
      try {
        if (result.structuredContent === undefined)
          throw new Error("MCP outputSchema requires structuredContent");
        const validation = await this.#runtime.schema.run(
          {
            kind: "validate",
            scope: catalog.scope,
            schema: row.tool.outputSchema,
            value: result.structuredContent,
          },
          {
            expectedEpoch: catalog.schemaEpoch,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
        );
        if (validation.reply.kind !== "validate" || !validation.reply.valid)
          throw new Error("MCP structured result failed outputSchema");
        outputValidation = "valid";
      } catch (error) {
        outputValidation = "invalid";
        outcome = "unknown";
        cause = error;
      }
    }
    let output: string;
    try {
      output = renderToolResult(
        outcome === "unknown"
          ? {
              ...result,
              content: [
                {
                  type: "text",
                  text: "MCP 已响应，但结构化结果无法通过原 outputSchema；结果待核查，请勿自动重试。",
                },
                ...result.content,
              ],
            }
          : result,
        modelName,
      );
    } catch (error) {
      outcome = "unknown";
      cause =
        cause === undefined
          ? error
          : new AggregateError([cause, error], "MCP result validation and view failed");
      output = "MCP 已响应，但有界结果视图无法生成；原结果保留，执行事实待核查，请勿自动重试。";
    }
    return {
      output,
      outcome,
      result,
      rawResult: result.rawResult,
      ...(result.requestId === undefined ? {} : { requestId: result.requestId }),
      ...(outputValidation === undefined ? {} : { outputValidation }),
      ...(cause === undefined ? {} : { cause }),
    };
  }
  details(server: string): McpServerDetails | undefined {
    return this.#details(server, true);
  }
  #details(server: string, project: boolean): McpServerDetails | undefined {
    const entry = this.#runtime.entries.get(server);
    if (!entry) return undefined;
    const destination = mcpDestination(entry.config);
    const available = this.#available(entry),
      catalog = entry.catalog,
      connection = entry.connection;
    const projection =
      connection === undefined
        ? createMcpProjection()
        : (this.#projections.get(connection) ?? createMcpProjection());
    const modelAvailable = available ? this.#modelSpecs(entry).length : 0;
    const modelRejected =
      catalog === undefined ? 0 : catalog.specs.length - this.#modelSpecs(entry).length;
    const text = (value: string): string => {
      if (!project) return value;
      try {
        return projection.text(value);
      } catch {
        return "[MCP 安全管理投影未确认]";
      }
    };
    let capabilities: Readonly<Record<string, unknown>> | undefined;
    if (connection) {
      try {
        const safe = project
          ? projection.json(connection.serverCapabilities).value
          : connection.serverCapabilities;
        if (protocolRecord(safe)) capabilities = safe;
      } catch {
        /* Unconfirmed diagnostics never expose original values. */
      }
    }
    return Object.freeze({
      name: text(server),
      transport: entry.config?.url === undefined ? "stdio" : "http",
      status: entry.status,
      enabled: mcpEnabled(entry),
      operation: entry.operation,
      notification: entry.notification,
      ...(this.configSource === undefined ? {} : { configSource: text(this.configSource) }),
      ...(entry.overlay === undefined ? {} : { runtimeOverride: entry.overlay }),
      ...(destination === undefined ? {} : { destination: text(destination) }),
      ...(entry.error === undefined ? {} : { error: text(entry.error) }),
      ...(modelRejected === 0
        ? {}
        : {
            modelRejected: Object.freeze({
              count: modelRejected,
              reason:
                "MCP declaration contains known credential values or its safe inspection is unconfirmed; model admission refused",
            }),
          }),
      ...(entry.connectionId === undefined ? {} : { connectionId: entry.connectionId }),
      ...(catalog === undefined
        ? {}
        : {
            catalogRevision: catalog.revision,
            schemaEpoch: catalog.schemaEpoch,
            counts: Object.freeze({
              ...catalog.counts,
              available: modelAvailable,
            }),
            lastSuccessfulCounts: catalog.counts,
            ...(catalog.metadata === undefined ? {} : { metadata: catalog.metadata }),
          }),
      ...(connection === undefined
        ? {}
        : {
            serverName: text(connection.serverName),
            protocolVersion: connection.negotiatedVersion,
            ...(connection.protocolEra === undefined
              ? {}
              : { protocolEra: connection.protocolEra }),
            ...(capabilities === undefined ? {} : { capabilities }),
          }),
    });
  }
  listServers(): McpServerDetails[] {
    return [...this.#runtime.entries.keys()].map((name) => this.details(name)!);
  }
  listManagementServers(): McpManagementServer[] {
    return [...this.#runtime.entries.values()].map((entry) =>
      this.#inspection.server(entry, this.#details(entry.name, false)!),
    );
  }
  inspectServer(serverId: string): unknown {
    const entry = this.#inspection.resolve(this.#runtime.entries.values(), serverId);
    return this.#inspection.show(entry, this.#details(entry.name, false)!);
  }
  listManagementTools(serverId: string): McpManagementTool[] {
    const entry = this.#inspection.resolve(this.#runtime.entries.values(), serverId);
    return this.#inspection.tools(entry, this.#details(entry.name, false)!);
  }
  inspectTool(serverId: string, toolId: string): unknown {
    const entry = this.#inspection.resolve(this.#runtime.entries.values(), serverId);
    return this.#inspection.tool(entry, this.#details(entry.name, false)!, toolId);
  }
  get managementState(): McpManagerManagement["state"] {
    return this.#management.state;
  }
  manageServer(serverId: string, action: McpManagementAction): Promise<McpManagementResult> {
    return this.#management.manage(serverId, action);
  }
  reloadConfiguration(): Promise<McpReloadResult> {
    return this.#management.reload();
  }
  toolCatalog(server: string): McpCatalogSnapshot | undefined {
    return this.#runtime.entries.get(server)?.catalog;
  }
  /** Strict legacy projection until S5's separately approved three-client contract. */
  status(): McpServerStatus[] {
    return this.listManagementServers().map((entry) => ({
      name: entry.name,
      transport: entry.transport,
      status: entry.status === "connected" ? "connected" : "failed",
      toolCount: entry.counts?.available ?? 0,
      ...(entry.status === "connected" && entry.error === undefined
        ? {}
        : { error: entry.error ?? `MCP ${entry.status}; inspect current server details` }),
      ...(entry.serverName === undefined ? {} : { serverName: entry.serverName }),
    }));
  }
  refresh(server: string): Promise<boolean> {
    return this.#runtime.refresh(server);
  }
  reconnect(server: string): Promise<boolean> {
    return this.#runtime.reconnect(server);
  }
  enable(server: string): Promise<boolean> {
    return this.#runtime.setEnabled(server, true);
  }
  disable(server: string): Promise<boolean> {
    return this.#runtime.setEnabled(server, false);
  }
  reconcileConfigs(configs: Readonly<Record<string, McpServerUserConfig>>): Promise<void> {
    return this.#runtime.reconcile(configs);
  }
  close(): void {
    this.#notifyOutput(undefined);
    this.#management.close();
    this.#runtime.close();
  }
  async drain(): Promise<void> {
    const results = await Promise.allSettled([this.#management.drain(), this.#runtime.drain()]);
    const failures = results
      .filter((row): row is PromiseRejectedResult => row.status === "rejected")
      .map((row) => row.reason as unknown);
    if (failures.length)
      throw new AggregateError(failures, "MCP original resources close unconfirmed");
  }
}
