import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import type { HookEngine } from "../hooks.js";
import type { SkillsRuntimeConfig } from "../skills/index.js";
import type { McpManager } from "../mcp/index.js";
import { discoverProjectDoc } from "./context.js";
import type { DelegateBridge } from "./delegate.js";
import type { CollaborationBridge } from "./collaboration.js";
import type { PermissionMode } from "./permission.js";
import { PERMISSION_MODES } from "./permission.js";
import { ConfigError } from "../model/types.js";
import { RetainedContext } from "./retained-context.js";
import type { SessionResidency } from "./session-residency.js";
import type {
  ChatAnt,
  ScoutSession,
  SessionHeadlessOptions,
  SessionManagerDeps,
} from "./session-types.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { ImageFiles } from "./image-files.js";
import { sessionsDir } from "./session-history.js";
import { WorkerAnt } from "./worker.js";
import type { SessionLifecycleHooks } from "./session-lifecycle-hooks.js";

interface SessionStartHost {
  readonly signal: AbortSignal;
  readonly hooks: HookEngine;
  readonly lifecycle: SessionLifecycleHooks;
  readonly toolReads: ToolReadOwner;
  readonly imageFiles: ImageFiles;
  readonly residency: SessionResidency;
  readonly ownedAnts: Set<string>;
  readonly pendingAnts: Set<string>;
  readonly onFatal: (error: Error) => void;
  readonly rethrowStorageFailure: (error: unknown) => undefined;
  readonly getWorkerPermissionMode: (sessionId: string) => PermissionMode;
  readonly getDelegateBridge: () => DelegateBridge | undefined;
  readonly getCollaborationBridge: () => CollaborationBridge | undefined;
  readonly getSkillsConfig: () => SkillsRuntimeConfig | undefined;
  readonly getMcpManager: () => McpManager | undefined;
  readonly getProxyEnv: () => Readonly<Record<string, string>> | undefined;
}

/** Complete creation uses the SessionManager's original registry and residency owners. */
export class SessionStart {
  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly host: SessionStartHost,
  ) {}

  async prepareHeadless(options: SessionHeadlessOptions): Promise<SessionHeadlessOptions> {
    this.host.signal.throwIfAborted();
    if (
      !isAbsolute(options.historyDirectory) ||
      options.historyDirectory.includes("\0") ||
      options.executionOrigin !== "exec" ||
      typeof options.ephemeral !== "boolean" ||
      !PERMISSION_MODES.includes(options.mode)
    )
      throw new ConfigError("非交互宿主配置或固定历史来源无效，未创建会话。");
    const boundModel = this.deps.modelClient.scopeBound(options.boundModel);
    await this.deps.modelClient.resolveWebSearch(boundModel);
    this.host.signal.throwIfAborted();
    return Object.freeze({
      ...options,
      boundModel,
      historyDirectory: resolve(options.historyDirectory),
    });
  }

  async start(
    workspaceRoot: string,
    restoredId?: string,
    options?: SessionHeadlessOptions,
    initialMode?: PermissionMode,
    restoredActivityAt?: number,
  ): Promise<ScoutSession> {
    this.host.signal.throwIfAborted();
    const mode = options?.mode ?? initialMode ?? this.deps.getMode?.() ?? "confirm";
    if (!PERMISSION_MODES.includes(mode)) throw new ConfigError("会话受理模式无效，未创建会话");
    if (
      restoredActivityAt !== undefined &&
      (restoredId === undefined || !Number.isFinite(restoredActivityAt))
    )
      throw new ConfigError("原历史活动时间无效，未创建会话。");
    let resumeWorkspaceRoot: string | undefined;
    if (options === undefined && restoredId === undefined && isAbsolute(workspaceRoot)) {
      try {
        const canonical = await realpath(workspaceRoot);
        if (
          canonical !== workspaceRoot &&
          isAbsolute(canonical) &&
          (await stat(canonical)).isDirectory()
        )
          resumeWorkspaceRoot = canonical;
      } catch {
        // Preserve existing startup behavior when the workspace cannot be resolved.
      }
      this.host.signal.throwIfAborted();
    }
    const projectDoc = await discoverProjectDoc(
      workspaceRoot,
      await this.deps.modelClient.readProjectDocConfig(),
    );
    this.host.signal.throwIfAborted();
    const bus = this.deps.bus;
    const id = restoredId ?? `chat-${Date.now().toString(36)}-${randomUUID()}`;
    // DDD16 接入：会话驻场蚁=工蚁（读+写+bash 全套；bash 走
    // L1→审批→L3 沙箱）。getMode/approvalHandler 由运行时注入。
    // DDD17：登记进蚁群注册表（面板可见），工具活动上报为"当前动作"。
    const registry = this.deps.registry;
    let antId: string | undefined;
    let antPath: string | undefined;
    if (registry !== undefined) {
      try {
        const handle = this.deps.queen?.spawn("worker") ?? registry.register("worker");
        antId = handle.id;
        antPath = handle.agentPath;
        this.host.ownedAnts.add(antId);
        this.host.pendingAnts.add(antId);
        this.host.signal.throwIfAborted();
        registry.setStatus(handle.id, "running");
        this.host.signal.throwIfAborted();
        registry.setDetail(handle.id, "空闲");
      } catch (error) {
        this.host.rethrowStorageFailure(error);
        throw error;
      }
    }
    this.host.signal.throwIfAborted();
    // DDD19 C 组：会话级授权证据库——审批通过即记录（压缩时重注入模型视图，
    // 不进权限判定、不落盘；/new 或重启后从零积累）。
    const retainedContext = new RetainedContext();
    const baseApproval = this.deps.approvalHandler;
    const delegate = this.host.getDelegateBridge();
    const collaboration = this.host.getCollaborationBridge();
    const mcp = this.host.getMcpManager();
    const proxyEnv = this.host.getProxyEnv();
    const scout: ChatAnt = new WorkerAnt({
      ...(this.deps.commandRules === undefined ? {} : { commandRules: this.deps.commandRules }),
      gitMetadataPolicy: this.deps.gitMetadataPolicy,
      ...(this.deps.changes === undefined ? {} : { changes: this.deps.changes }),
      hooks: this.host.hooks,
      bus,
      modelClient: this.deps.modelClient,
      ...(this.deps.budgetOwner === undefined ? {} : { budgetOwner: this.deps.budgetOwner }),
      readResources: this.host.toolReads,
      imageFiles: this.host.imageFiles,
      imageDirectory: options?.historyDirectory ?? sessionsDir(),
      ...(antId !== undefined ? { id: antId } : {}),
      ...(this.deps.mailbox !== undefined && antPath !== undefined
        ? { mailbox: this.deps.mailbox, mailboxPath: antPath }
        : {}),
      signal: this.host.signal,
      onFatal: this.host.onFatal,
      workspaceRoot,
      delegateScene: options?.executionOrigin === "exec" ? "exec" : "session",
      ...(this.deps.limits !== undefined ? { limits: this.deps.limits } : {}),
      ...(this.deps.memory !== undefined ? { memory: this.deps.memory } : {}),
      getMode: () => this.host.getWorkerPermissionMode(id),
      ...(delegate !== undefined ? { delegate } : {}),
      ...(collaboration === undefined ? {} : { collaboration }),
      getSkillsConfig: () =>
        this.deps.getSkillsConfig !== undefined
          ? this.deps.getSkillsConfig()
          : this.host.getSkillsConfig(),
      skillsWorkspaceRoot: workspaceRoot,
      ...(this.deps.skillsDataDirectory === undefined
        ? {}
        : { skillsDataDirectory: this.deps.skillsDataDirectory }),
      ...(this.deps.skillPublicationObserver === undefined
        ? {}
        : { skillPublicationObserver: this.deps.skillPublicationObserver }),
      ...(this.deps.skillGithubImporterHost === undefined
        ? {}
        : { skillGithubImporterHost: this.deps.skillGithubImporterHost }),
      ...(mcp !== undefined ? { mcp } : {}),
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      ...(this.deps.network === undefined ? {} : { network: this.deps.network }),
      ...(this.deps.sandbox === undefined ? {} : { sandbox: this.deps.sandbox }),
      ...(this.deps.writeScope !== undefined ? { writeScope: this.deps.writeScope } : {}),
      ...(baseApproval !== undefined
        ? {
            approvalHandler: async (request) => {
              const decision = await baseApproval(request);
              this.host.signal.throwIfAborted();
              if (decision === "approved" || decision === "approved_for_session") {
                retainedContext.recordApproval(request.tool, request.path, id, decision);
              }
              return decision;
            },
          }
        : {}),
      ...(antId !== undefined && registry !== undefined
        ? { onToolActivity: (detail: string) => registry.setDetail(antId as string, detail) }
        : {}),
    });
    const session: ScoutSession = {
      id,
      workspaceRoot,
      ...(resumeWorkspaceRoot === undefined ? {} : { resumeWorkspaceRoot }),
      ...(options === undefined
        ? {}
        : {
            historyDirectory: options.historyDirectory,
            executionOrigin: options.executionOrigin,
            ...(options.artifactChecks === undefined
              ? {}
              : { artifactChecks: options.artifactChecks }),
            ephemeral: options.ephemeral,
            boundModel: options.boundModel,
          }),
      history: [],
      projectDoc,
      lastActivity: Date.now(),
      lastUsage: undefined,
      lastUsageMessageCount: 0,
    };
    this.host.residency.setup(
      session,
      scout,
      antId,
      retainedContext,
      mode,
      restoredId === undefined && options === undefined ? true : undefined,
      restoredActivityAt,
    );
    await this.host.lifecycle.started(session.id);
    return session;
  }
}
