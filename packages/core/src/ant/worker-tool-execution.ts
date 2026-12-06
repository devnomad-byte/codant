import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { BusError } from "../bus/signals.js";
import type { BoundModel } from "../model/types.js";
import { executeKimiWebSearch, KimiSearchPermissionError } from "../search/kimi.js";
import { parseKimiSearchArgs, validateKimiSearchSettings } from "../search/kimi-input.js";
import type { SearchPlan } from "../search/plan.js";
import { DelegateCancellationReceipt, delegateToolSpecs, executeDelegateTool } from "./delegate.js";
import {
  collaborationToolSpecs,
  executeCollaborationTool,
  isCollaborationTool,
} from "./collaboration.js";
import { executeFileActionResult } from "./file-action.js";
import { executeDesktopTool, isDesktopTool, preflightDesktopTool } from "./desktop-tools.js";
import { executeCommandActionResult } from "./command-action.js";
import { executeMcpActionResult, preflightMcpAction } from "./mcp-action.js";
import { executeWorkerHook } from "./worker-hook-execution.js";
import type { WorkerHookInput } from "./worker-hook-execution.js";
import { sessionInitialization } from "./session-init-owner.js";
import type { HookCommandExecutor, HookCommandResult, HookEngine } from "../hooks.js";
import { checkPermission, constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { executeScoutTool } from "./tools.js";
import type { ToolResult } from "./tools.js";
import { normalizeToolPathArguments } from "./tool-path-encoding.js";
import { webFetchTarget } from "./web-fetch.js";
import { executeWebFetchAction } from "./web-fetch-action.js";
import { memoryToolSpecsV2 } from "./memory-tools.js";
import type { ProjectMemoryEvidence } from "../memory/project-evidence.js";
import { gitToolSpecs } from "./git-tools.js";
import { executeWorkerReadOnly } from "./worker-read-only.js";
import { workerToolSpecs } from "./worker-tool-specs.js";
import { formatPatchParseError, parsePatch } from "./patch-format.js";
import type { TurnEmitter } from "./events.js";
import { PlanUpdates } from "./plan-updates.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";
import { WorkerToolObservations } from "./worker-tool-observations.js";
import { hookExecutionFields, hookToolInput, hookToolResponse } from "./worker-hook-payload.js";
import type { TaskToolCapture } from "./tool-step.js";
import { workerCaste, workerRoleAllows } from "./worker-role.js";
import type { WorkerCaste } from "./worker-role.js";
import { isSkillTool } from "../skills/skill-tools.js";
import { isSkillPackageTool } from "../skills/package-tools.js";
import { executeSkillPackageAction, preflightSkillPackageAction } from "./skill-package-action.js";
import { authorizeHostedSearch } from "./hosted-search-authorization.js";
import type { ModelRequest } from "../model/types.js";

import type { WorkerToolDeps } from "./worker-tool-deps.js";
import type { ExecutionLease } from "./execution-lease.js";

interface OriginalToolActivity {
  readonly token: number | undefined;
  readonly lease: ExecutionLease | undefined;
}

export class WorkerToolExecution {
  readonly #observations: WorkerToolObservations;
  readonly #caste: WorkerCaste;
  readonly #plans = new PlanUpdates();
  #fileGrants = new Map<string, string>();
  #commandGrants = new Map<string, string>();
  #mcpGrants = new Map<string, string>();
  #hookGrants = new Map<string, string>();
  #sessionApproved: Set<string>;
  #mailScope: object | undefined;
  /** DDD18：当前轮的搜索计划快照（client-kimi 工具路由用；轮结束清空）。 */
  turnSearch: { bound: BoundModel; plan: Extract<SearchPlan, { mode: "client-kimi" }> } | undefined;
  projectMemoryEvidence: ProjectMemoryEvidence | undefined;

  constructor(private readonly deps: WorkerToolDeps) {
    this.#observations = new WorkerToolObservations(deps);
    this.#caste = workerCaste(deps.caste);
    this.#sessionApproved = deps.sessionApproved;
  }

  writeDomainContext(taskId: string): ReturnType<WorkerWriteAuthority["modelContext"]> {
    return this.deps.authority.modelContext(taskId);
  }

  authorizeHostedSearch(
    bound: BoundModel,
    request: ModelRequest,
    scope: Readonly<{ kind: "session" | "task"; id: string }>,
    taskId: string,
    generation: number,
  ): ReturnType<typeof authorizeHostedSearch> {
    return authorizeHostedSearch(
      this.deps,
      this.#sessionApproved,
      bound,
      request,
      scope,
      taskId,
      generation,
    );
  }

  /** A collaboration turn borrows no human-turn grants, including lifecycle hooks and web. */
  beginMailboxTurn(): () => void {
    if (this.#mailScope !== undefined) throw new Error("邮箱授权轮仍有原owner");
    const original = {
      file: this.#fileGrants,
      command: this.#commandGrants,
      mcp: this.#mcpGrants,
      hook: this.#hookGrants,
      session: this.#sessionApproved,
    };
    this.#mailScope = original;
    this.#fileGrants = new Map();
    this.#commandGrants = new Map();
    this.#mcpGrants = new Map();
    this.#hookGrants = new Map();
    this.#sessionApproved = new Set();
    return () => {
      if (this.#mailScope !== original) return;
      this.#fileGrants = original.file;
      this.#commandGrants = original.command;
      this.#mcpGrants = original.mcp;
      this.#hookGrants = original.hook;
      this.#sessionApproved = original.session;
      this.#mailScope = undefined;
    };
  }

  async executeWithHooks(
    name: string,
    args: string,
    context: {
      taskId: string;
      generation: number;
      mode: PermissionMode;
      sessionId: string;
      engine: HookEngine;
      emitter?: TurnEmitter;
      /** Compact receives its original failure; ordinary consumers transfer it to the owner here. */
      compactRead?: true;
      taskCapture?: TaskToolCapture;
    },
  ): Promise<string> {
    return this.#observations.read(await this.executeWithHooksResult(name, args, context)).output;
  }

  async executeWithHooksResult(
    name: string,
    rawArgs: string,
    context: Parameters<WorkerToolExecution["executeWithHooks"]>[2],
  ): Promise<ToolResult> {
    this.deps.assertCurrent?.();
    this.deps.readResources.assertSettled(this.deps.readScope);
    const normalized = normalizeToolPathArguments(name, rawArgs);
    if (!normalized.ok) {
      const rejected = { output: normalized.error, isError: true };
      if (context.taskCapture !== undefined)
        await this.#observations.capture(rejected, context.taskCapture);
      return rejected;
    }
    const args = normalized.args;
    const init = sessionInitialization(this.deps.getExecution?.());
    if (init !== undefined) {
      init.assertInvocation(context.taskId, context.generation, this.deps.workspaceRoot);
      const reason = init.reject(name, args);
      if (reason !== undefined) {
        const rejected = { output: reason, isError: true };
        if (context.taskCapture !== undefined)
          await this.#observations.capture(rejected, context.taskCapture);
        return rejected;
      }
    }
    const activity = this.#beginActivity(context.taskId, context.generation);
    if (!workerRoleAllows(this.#caste, name)) {
      const rejected = { output: "错误：侦察蚁只允许本地只读工具，未执行请求。", isError: true };
      if (context.taskCapture !== undefined)
        await this.#observations.capture(rejected, context.taskCapture);
      return rejected;
    }
    const { taskId, generation, mode, engine, emitter, taskCapture } = context;
    if (!engine.enabled) {
      const result = await this.executeResult(
        name,
        args,
        taskId,
        generation,
        mode,
        emitter,
        taskCapture,
        activity,
      );
      if (taskCapture !== undefined) await this.#observations.capture(result, taskCapture);
      return this.#observations.read(result, context.compactRead);
    }
    if ((isSkillTool(name) || isSkillPackageTool(name)) && taskCapture === undefined)
      return { output: "错误：技能工具缺少原结果保存路径，未读取或执行hook。", isError: true };
    const mcpExecution = name.startsWith("mcp__") ? this.deps.getExecution?.() : undefined;
    if (name.startsWith("mcp__") && mcpExecution === undefined) {
      const rejected = { output: "MCP 调用缺少原任务执行权，未发送。", isError: true };
      if (taskCapture !== undefined) await this.#observations.capture(rejected, taskCapture);
      return rejected;
    }
    const assertCurrent = (): void => {
      this.deps.assertCurrent?.();
      this.deps.signal?.throwIfAborted();
      this.deps.bus.assertExecution(taskId, this.deps.id, generation);
      if (mcpExecution !== undefined) {
        if (this.deps.getExecution?.() !== mcpExecution) throw new Error("原 MCP 执行者已变化");
        mcpExecution.assertFor(this.deps.bus, taskId, this.deps.id, generation);
      }
    };
    assertCurrent();
    const recordRejectedPatch = (): void => {
      const { lease, token } = activity;
      if (lease === undefined || token === undefined || this.deps.getExecution?.() !== lease)
        return;
      lease.assertFor(this.deps.bus, taskId, this.deps.id, generation);
      lease.recordRejectedPatch(token);
    };
    let blocked = isSkillPackageTool(name)
      ? this.deps.skillPackages === undefined
        ? { output: "错误：技能管理未接入。", isError: true }
        : await preflightSkillPackageAction(
            { ...this.deps, ...this.deps.skillPackages },
            name,
            args,
            taskId,
            mode,
            this.#mailScope === undefined,
          )
      : isSkillTool(name)
        ? checkPermission(mode, "read_file") === "deny" || this.deps.skills === undefined
          ? { output: "错误：当前技能只读工具不可用，未执行。", isError: true }
          : await this.deps.skills.preflight(name, args)
        : await this.#preflight(name, args, mode, recordRejectedPatch, taskCapture).then(
            (output) => (output === undefined ? undefined : { output, isError: true }),
          );
    assertCurrent();
    if (
      blocked === undefined &&
      mcpExecution !== undefined &&
      checkPermission(
        constrainPermissionMode(mode, this.deps.getExecutionPermissionMode(mcpExecution)),
        name,
      ) === "deny"
    )
      blocked = { output: "当前权限模式已禁止外部 MCP 工具，未发送。", isError: true };
    if (blocked !== undefined && taskCapture !== undefined)
      await this.#observations.capture(blocked, taskCapture);
    assertCurrent();
    if (blocked !== undefined) return this.#observations.read(blocked, context.compactRead);
    const execute: HookCommandExecutor = (entry, payload, options) =>
      this.executeHook(entry, payload, taskId, generation, mode, options);
    const payload = {
      ...hookExecutionFields(this.deps.bus, taskId, this.deps.id, generation),
      session_id: context.sessionId,
      cwd: this.deps.workspaceRoot,
      at: Date.now(),
      tool_name: name,
    };
    const pre = await engine.preToolUse(
      {
        ...payload,
        hook_event_name: "pre_tool_use",
        ...hookToolInput(name, args, taskCapture),
      },
      execute,
    );
    const reason =
      name.startsWith("mcp__") && taskCapture?.mcpProjection
        ? taskCapture.mcpProjection.text(pre.reason ?? "")
        : pre.reason;
    const rejection = { output: `工具已被 hook 阻断：${reason}`, isError: true };
    if (pre.blocked && taskCapture !== undefined)
      await this.#observations.capture(rejection, taskCapture);
    assertCurrent();
    if (pre.blocked) {
      this.projectMemoryEvidence?.disqualify();
      return rejection;
    }
    const result = await this.executeResult(
      name,
      args,
      taskId,
      generation,
      mode,
      emitter,
      taskCapture,
      activity,
    );
    if (taskCapture !== undefined) await this.#observations.capture(result, taskCapture);
    this.#observations.read(result, context.compactRead);
    if (result.readFailure?.kind === "unconfirmed") return result;
    assertCurrent();
    let injected = await engine.postToolUse(
      {
        ...payload,
        hook_event_name: "post_tool_use",
        at: Date.now(),
        ...hookToolResponse(result, name),
      },
      execute,
    );
    if (injected !== undefined) this.projectMemoryEvidence?.disqualify();
    if (injected !== undefined && name.startsWith("mcp__") && taskCapture?.mcpProjection)
      injected = taskCapture.mcpProjection.text(injected);
    if (injected !== undefined && taskCapture !== undefined) {
      taskCapture.captureHook(injected);
      await taskCapture.persist();
    }
    assertCurrent();
    return injected === undefined ||
      name === "update_plan" ||
      name.startsWith("mcp__") ||
      isDesktopTool(name) ||
      isSkillTool(name) ||
      isSkillPackageTool(name)
      ? result
      : { ...result, output: `${result.output}\n${injected}` };
  }

  #beginActivity(taskId: string, generation: number): OriginalToolActivity {
    let lease: ExecutionLease | undefined;
    const token = this.deps.authority.beginToolActivity(taskId, generation, (original) => {
      lease = original;
    });
    return { token, lease };
  }

  /** Cheap, side-effect-free rejection before independently authorized hook commands. */
  async #preflight(
    name: string,
    args: string,
    mode: PermissionMode,
    recordRejectedPatch: () => void,
    capture?: TaskToolCapture,
  ): Promise<string | undefined> {
    if (isDesktopTool(name)) return preflightDesktopTool(name, args, this.deps.getDesktop?.());
    if (this.#caste === "worker" && checkPermission(mode, name) === "deny")
      return "错误：当前处于计划模式（plan），工具已禁用。";
    if (name.startsWith("mcp__"))
      return preflightMcpAction(this.deps.mcp, name, args, capture, this.deps.authority);
    const specs = [
      ...workerToolSpecs(),
      ...gitToolSpecs(),
      ...(this.deps.memory ? memoryToolSpecsV2() : []),
      ...(this.deps.delegate && this.deps.delegateTaskId ? delegateToolSpecs() : []),
      ...(this.deps.collaboration === undefined ? [] : collaborationToolSpecs()),
      ...(this.turnSearch ? [this.turnSearch.plan.tool] : []),
    ];
    const spec = specs.find((tool) => tool.name === name);
    if (!spec) return "错误：工具或连接不可用。";
    let input: unknown;
    try {
      input = JSON.parse(args);
    } catch {
      return "错误：工具参数不是合法 JSON。";
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      return "错误：工具参数需要对象。";
    const parsed = input as Record<string, unknown>;
    if (name === "web_fetch" && webFetchTarget(parsed) === undefined)
      return "错误：web_fetch 需要有效且不含凭证的 HTTP(S) url 参数。";
    if (
      name === "web_fetch" &&
      (this.deps.network === undefined || this.deps.network.policy.mode === "off")
    )
      return "错误：工具网络已关闭或缺少可信出口，GET 未派发；查看 /network 或修改可信配置后重启。";
    const required = spec.parameters["required"];
    if (
      Array.isArray(required) &&
      required.some((key: unknown) => typeof key === "string" && !Object.hasOwn(parsed, key))
    )
      return "错误：工具缺少必需参数。";
    const properties = spec.parameters["properties"];
    if (properties && typeof properties === "object") {
      for (const [key, schema] of Object.entries(properties)) {
        if (
          Object.hasOwn(parsed, key) &&
          schema &&
          typeof schema === "object" &&
          "type" in schema
        ) {
          const type: unknown = schema.type,
            value = parsed[key];
          if (
            (type === "array" && !Array.isArray(value)) ||
            (type === "object" &&
              (value === null || typeof value !== "object" || Array.isArray(value))) ||
            (type === "integer" && !Number.isInteger(value)) ||
            (type === "null" && value !== null) ||
            (["string", "number", "boolean"].includes(String(type)) && typeof value !== type)
          )
            return `错误：工具参数 ${key} 类型不符。`;
        }
      }
    }
    let paths =
      ["write_file", "edit_file", "read_file", "list_dir", "glob", "grep"].includes(name) &&
      typeof parsed["path"] === "string"
        ? [parsed["path"]]
        : [];
    if (name === "apply_patch") {
      const patch = parsePatch(parsed["patch"] as string);
      if ("error" in patch) {
        recordRejectedPatch();
        return `错误：${formatPatchParseError(patch.error)}`;
      }
      paths = patch.hunks.flatMap((hunk) => [
        hunk.path,
        ...(hunk.kind === "update" && hunk.movePath ? [hunk.movePath] : []),
      ]);
    }
    if (
      paths.some((path) => {
        const child = relative(this.deps.workspaceRoot, resolve(this.deps.workspaceRoot, path));
        return (
          path.includes("\0") ||
          child === ".." ||
          child.startsWith(`..${sep}`) ||
          isAbsolute(child) ||
          (child === "" && ["write_file", "edit_file", "apply_patch"].includes(name))
        );
      })
    )
      return "错误：路径越出工作区。";
    if (
      name === "edit_file" &&
      (parsed["old_string"] === "" || parsed["old_string"] === parsed["new_string"])
    )
      return "错误：编辑参数为空或没有变化。";
    if (
      ["write_file", "edit_file", "apply_patch"].includes(name) ||
      name === "bash" ||
      name.startsWith("mcp__")
    ) {
      const declared = this.deps.authority.declarationGate(
        this.deps.workspaceRoot,
        paths,
        name === "bash" || name.startsWith("mcp__"),
      );
      if (declared !== undefined) return declared;
    }
    if (name === "bash") {
      const command = parsed["command"] as string;
      if (!command.trim()) return "错误：命令为空。";
      const verdict = (await this.deps.bashPolicy()).checkCommand(command, mode);
      if (verdict.decision === "forbidden") return `错误：命令被安全策略拒绝：${verdict.reason}`;
    }
    return undefined;
  }

  executeHook(...args: WorkerHookInput): Promise<HookCommandResult> {
    return executeWorkerHook(
      { ...this.deps, caste: this.#caste, grants: this.#hookGrants },
      ...args,
    );
  }

  /** Compact borrows its original lease without replacing this Worker's active execution. */
  executeOwnedHook(
    owner: Pick<
      WorkerToolDeps,
      "authority" | "getExecution" | "getExecutionPermissionMode" | "assertCurrent"
    >,
    ...args: WorkerHookInput
  ): Promise<HookCommandResult> {
    return executeWorkerHook(
      { ...this.deps, ...owner, caste: this.#caste, grants: this.#hookGrants },
      ...args,
    );
  }

  async execute(
    name: string,
    args: string,
    taskId: string,
    generation: number,
    mode: PermissionMode,
    emitter?: TurnEmitter,
  ): Promise<string> {
    this.deps.readResources.assertSettled(this.deps.readScope);
    return this.#observations.read(
      await this.executeResult(name, args, taskId, generation, mode, emitter),
    ).output;
  }

  async executeResult(
    name: string,
    rawArgs: string,
    taskId: string,
    generation: number,
    mode: PermissionMode,
    emitter?: TurnEmitter,
    capture?: TaskToolCapture,
    originalActivity?: OriginalToolActivity,
  ): Promise<ToolResult> {
    this.deps.assertCurrent?.();
    const normalized = normalizeToolPathArguments(name, rawArgs);
    if (!normalized.ok) return { output: normalized.error, isError: true };
    const args = normalized.args;
    const init = sessionInitialization(this.deps.getExecution?.());
    if (init !== undefined) {
      init.assertInvocation(taskId, generation, this.deps.workspaceRoot);
      const rejected = init.reject(name, args);
      if (rejected !== undefined) return { output: rejected, isError: true };
    }
    if (!workerRoleAllows(this.#caste, name))
      return { output: "错误：侦察蚁只允许本地只读工具，未执行请求。", isError: true };
    const { token: activity, lease: activityLease } =
      originalActivity ?? this.#beginActivity(taskId, generation);
    const markReadOnly = (): void =>
      this.deps.authority.recordSafeActivity(taskId, generation, activity, "read-only");
    if (isDesktopTool(name)) {
      const execution = this.deps.getExecution?.();
      if (execution === undefined || this.#mailScope !== undefined)
        return { output: "宿主工具缺少原主任务执行者，未执行。", isError: true };
      execution.assertFor(this.deps.bus, taskId, this.deps.id, generation);
      if (name === "computer_status") markReadOnly();
      // External effects remain unclassified; they are never made retry-safe by ordinary mode.
      return executeDesktopTool(name, args, this.deps.getDesktop?.(), capture, this.deps.signal);
    }
    if (isCollaborationTool(name)) {
      if (checkPermission(mode, name) === "deny")
        return {
          output: "错误：计划模式不允许发送协作消息。可查询协作者与原回执。",
          isError: true,
        };
      const execution = this.deps.getExecution?.();
      if (this.deps.collaboration === undefined || execution === undefined)
        return { output: "错误：缺少原协作执行者，未执行请求。", isError: true };
      execution.assertFor(this.deps.bus, taskId, this.deps.id, generation);
      this.deps.authority.recordSafeActivity(
        taskId,
        generation,
        activity,
        name === "send_message" ? "local" : "read-only",
      );
      return executeCollaborationTool(name, args, this.deps.collaboration, {
        taskId,
        agentId: this.deps.id,
        generation,
        execution,
        signal: this.deps.signal,
        workspaceRoot: this.deps.semanticWorkspaceRoot ?? this.deps.workspaceRoot,
      });
    }
    if (isSkillPackageTool(name)) {
      this.deps.readResources.assertSettled(this.deps.readScope);
      this.deps.assertCurrent?.();
      this.deps.signal?.throwIfAborted();
      this.deps.bus.assertExecution(taskId, this.deps.id, generation);
      if (this.deps.skillPackages === undefined || capture === undefined)
        return { output: "错误：技能管理缺少原结果owner，未执行。", isError: true };
      return executeSkillPackageAction(
        {
          ...this.deps,
          ...this.deps.skillPackages,
          ...(activity === undefined ? {} : { activity }),
        },
        name,
        args,
        taskId,
        generation,
        mode,
        this.#mailScope === undefined,
        capture,
      );
    }
    if (isSkillTool(name)) {
      this.deps.readResources.assertSettled(this.deps.readScope);
      this.deps.assertCurrent?.();
      this.deps.signal?.throwIfAborted();
      this.deps.bus.assertExecution(taskId, this.deps.id, generation);
      if (checkPermission(mode, "read_file") === "deny" || this.deps.skills === undefined)
        return { output: "错误：当前技能只读工具不可用，未执行。", isError: true };
      markReadOnly();
      return this.deps.skills.execute(name, args);
    }
    if (name === "write_file" || name === "edit_file" || name === "apply_patch")
      return executeFileActionResult(
        {
          ...this.deps,
          grants: this.#fileGrants,
          ...(activity === undefined ? {} : { activity }),
          ...(activityLease === undefined ? {} : { activityLease }),
        },
        name,
        args,
        taskId,
        generation,
        mode,
        capture === undefined ? undefined : (result) => capture.capture(result),
        capture?.invocation,
        capture,
      );
    if (name.startsWith("mcp__"))
      return executeMcpActionResult(
        { ...this.deps, grants: this.#mcpGrants, ...(activity === undefined ? {} : { activity }) },
        name,
        args,
        taskId,
        generation,
        mode,
        capture,
      );
    if (
      name !== "bash" &&
      checkPermission(mode, name) === "ask" &&
      this.deps.approvalHandler === undefined
    ) {
      return { output: "错误：当前操作需要审批，但没有可用的审批处理者，未执行。", isError: true };
    }
    // DDD21 B：委派工具路由（仅注入了桥的顶层工蚁可达）
    if (
      name === "spawn_ant" ||
      name === "wait_ants" ||
      name === "retry_ant" ||
      name === "abandon_ant"
    ) {
      if (checkPermission(mode, name) === "deny")
        return { output: "错误：当前处于计划模式（plan），委派工具已禁用。", isError: true };
      if (this.deps.delegate === undefined || this.deps.delegateTaskId === undefined) {
        return { output: "错误：本蚁未启用委派（子任务不可再拆解）。", isError: true };
      }
      try {
        const execution = this.deps.getExecution?.();
        return {
          output: await executeDelegateTool(
            name,
            args,
            this.deps.delegate,
            {
              parentTaskId: this.deps.delegateTaskId,
              parentSignal: this.deps.signal,
              workspaceRoot: this.deps.semanticWorkspaceRoot ?? this.deps.workspaceRoot,
              sourceExecutionRoot: this.deps.workspaceRoot,
              ...(this.deps.sourceKind === undefined ? {} : { sourceKind: this.deps.sourceKind }),
              ...(execution === undefined ? {} : { execution }),
              ...(this.deps.huntExecutionRoot === undefined
                ? {}
                : { huntExecutionRoot: this.deps.huntExecutionRoot }),
              ...(name === "spawn_ant" &&
              capture?.projectMemoryDelegation !== undefined &&
              capture.invocation?.callId === capture.projectMemoryDelegation.callId
                ? {
                    projectMemoryDelegation: {
                      token: capture.projectMemoryDelegation,
                      arguments: args,
                    },
                  }
                : {}),
            },
            (output) => {
              try {
                this.deps.assertCurrent?.();
                this.deps.signal?.throwIfAborted();
                this.deps.bus.assertExecution(taskId, this.deps.id, generation);
              } catch (error) {
                throw new DelegateCancellationReceipt(output, error);
              }
              throw new DelegateCancellationReceipt(
                output,
                new Error("原父取消已受理，未继续执行"),
              );
            },
            () => {
              if (execution === undefined || this.deps.getExecution?.() !== execution) return;
              execution.assertFor(this.deps.bus, taskId, this.deps.id, generation);
              this.deps.authority.recordSafeActivity(taskId, generation, activity, "local");
            },
          ),
        };
      } catch (error) {
        if ((name !== "retry_ant" && name !== "abandon_ant") || !(error instanceof BusError))
          throw error;
        // A rejected request must not revoke an already accepted sibling attempt.
        // Storage failures and acquired cancellation receipts retain their original propagation.
        this.deps.assertCurrent?.();
        this.deps.signal?.throwIfAborted();
        this.deps.bus.assertExecution(taskId, this.deps.id, generation);
        return {
          output: `错误：委派决定请求未受理（${error.message.slice(0, 1000)}）。保留原任务和已受理结果，按原 ID 查询。`,
          isError: true,
        };
      }
    }
    // DDD30 A：计划工具（纯状态更新——READ 族待遇；plan 模式与写工具同待遇禁用）
    if (name === "update_plan") {
      if (mode === "plan") {
        return { output: "计划模式未结束，暂不维护执行清单（/mode 切换后可用）。", isError: true };
      }
      return this.#plans.update(args, {
        bus: this.deps.bus,
        taskId,
        agentId: this.deps.id,
        generation,
        emitter,
        capture,
        assertCurrent: () => {
          this.deps.assertCurrent?.();
          this.deps.signal?.throwIfAborted();
          this.deps.bus.assertExecution(taskId, this.deps.id, generation);
        },
        recordActivity: () =>
          this.deps.authority.recordSafeActivity(taskId, generation, activity, "local"),
      });
    }
    const readSignal = this.deps.signal;
    const assertReadCurrent = (): void => {
      this.deps.assertCurrent?.();
      readSignal?.throwIfAborted();
      this.deps.readResources.assertSettled(this.deps.readScope);
      this.deps.bus.assertExecution(taskId, this.deps.id, generation);
    };
    const localRead = await executeWorkerReadOnly(
      name,
      args,
      {
        ...this.deps,
        dataDirectory: this.deps.skillPackages?.dataDirectory,
        signal: readSignal,
        assertCurrent: assertReadCurrent,
        projectMemoryEvidence: this.projectMemoryEvidence,
      },
      markReadOnly,
    );
    if (localRead !== undefined) return localRead;
    // DDD18：固定当前搜索条件，审批和真实派发使用同一快照与执行权。
    if (name === "web_search" && this.turnSearch !== undefined) {
      const turnSearch = this.turnSearch;
      const { bound, plan } = turnSearch;
      const signal = this.deps.signal;
      const execution = this.deps.getExecution?.();
      if (execution === undefined)
        return { output: "联网搜索缺少原任务执行权，未发送。", isError: true };
      const assertCurrent = (): void => {
        signal?.throwIfAborted();
        if (this.deps.getExecution?.() !== execution) throw new Error("原搜索执行者已变化");
        execution.assertFor(this.deps.bus, taskId, this.deps.id, generation);
        this.deps.assertCurrent?.();
        if (this.turnSearch !== turnSearch) throw new Error("搜索轮次已变化，未继续执行。");
      };
      const permission = () => {
        assertCurrent();
        return checkPermission(
          constrainPermissionMode(mode, this.deps.getExecutionPermissionMode(execution)),
          "web_search",
        );
      };
      const check = permission();
      if (check === "deny") {
        return { output: "错误：当前处于计划模式（plan），联网搜索已禁用。", isError: true };
      }
      const parsed = parseKimiSearchArgs(args, plan.limit);
      if ("error" in parsed) return { output: "错误：" + parsed.error, isError: true };
      const { query, limit } = parsed;
      const tier = plan.tier;
      const settings = {
        includeContent: plan.includeContent ?? false,
        ...(plan.sites !== undefined ? { sites: [...plan.sites] } : {}),
        ...(plan.timeWindow !== undefined ? { timeWindow: { ...plan.timeWindow } } : {}),
      };
      const settingsError = validateKimiSearchSettings(tier, settings);
      if (settingsError !== undefined) return { output: "错误：" + settingsError, isError: true };
      const sessionKey = JSON.stringify([
        "web_search",
        bound.baseUrl,
        tier,
        query,
        limit,
        settings.sites ?? [],
        settings.timeWindow ?? null,
        settings.includeContent,
      ]);
      let approved = this.#sessionApproved.has(sessionKey),
        remember = false;
      if (check === "ask" && !approved) {
        const handler = this.deps.approvalHandler;
        if (handler === undefined)
          return {
            output: "错误：联网搜索需要审批，但没有可用的审批处理者，未发送。",
            isError: true,
          };
        const time = settings.timeWindow;
        const preview = [
          "最多 " + limit + " 条 · " + (tier === "pro" ? "Pro" : "Basic"),
          tier === "pro"
            ? "正文：Pro正文片段"
            : "正文：" + (settings.includeContent ? "开启" : "关闭"),
          "站点：" + (settings.sites?.join("，") ?? "不限"),
          "日期：" +
            (time?.start === undefined && time?.end === undefined
              ? "不限"
              : (time?.start ?? "不限") + " 至 " + (time?.end ?? "不限") + "（按周期首日）"),
        ].join("\n");
        const decision = await handler({
          approvalId: `approval-${Math.random().toString(36).slice(2, 10)}`,
          tool: "web_search",
          path: query,
          preview,
          ...(signal !== undefined ? { signal } : {}),
        });
        assertCurrent();
        if (decision === "abort") throw new Error("审批已中止（Abort，来源未确认）");
        if (decision !== "approved" && decision !== "approved_for_session") {
          return {
            output: "操作被用户拒绝（Denied）。请调整你的方法——不要原样重试或尝试绕过此拒绝。",
            isError: true,
          };
        }
        approved = true;
        remember = decision === "approved_for_session";
      }
      const permissionFailure = (): string | undefined => {
        const current = permission();
        if (current === "deny") return "当前权限模式已禁止联网搜索，未发送搜索请求。";
        if (current === "ask" && !approved) return "当前搜索需要重新审批，未发送搜索请求。";
        return undefined;
      };
      const denied = permissionFailure();
      if (denied !== undefined) return { output: denied, isError: true };
      if (remember) this.#sessionApproved.add(sessionKey);
      const beforeDispatch = (): void => {
        const failure = permissionFailure();
        if (failure !== undefined) throw new KimiSearchPermissionError(failure);
      };
      markReadOnly();
      const result = await executeKimiWebSearch(
        { query, count: limit },
        bound,
        tier,
        limit,
        this.deps.searchFetch ?? globalThis.fetch,
        {
          ...settings,
          capacity: this.deps.modelClient.capacityFor(bound),
          assertCurrent,
          beforeDispatch,
          ...(signal !== undefined ? { signal } : {}),
        },
      );
      if (capture !== undefined) await this.#observations.capture(result, capture);
      assertCurrent();
      return { ...result, isError: result.isError ?? false };
    }
    if (name === "bash")
      return executeCommandActionResult(
        {
          ...this.deps,
          ...(this.deps.ordinaryCommandRules === undefined
            ? {}
            : { commandRules: this.deps.ordinaryCommandRules }),
          grants: this.#commandGrants,
          ...(activity === undefined ? {} : { activity }),
        },
        args,
        taskId,
        generation,
        mode,
        capture === undefined ? undefined : (result) => capture.capture(result),
      );
    const check = checkPermission(mode, name);
    if (check === "deny") {
      return {
        output:
          mode === "plan"
            ? "错误：当前处于计划模式（plan），写入工具已禁用。请报告你将做什么而不是执行。"
            : `错误：工具 '${name}' 被权限拒绝。`,
        isError: true,
      };
    }
    if (name === "web_fetch")
      return executeWebFetchAction(
        args,
        mode,
        taskId,
        generation,
        this.deps,
        this.#sessionApproved,
        markReadOnly,
        async (result) => {
          if (capture !== undefined) await this.#observations.capture(result, capture);
          else this.#observations.read(result);
        },
      );
    if (check === "ask" && this.deps.approvalHandler !== undefined) {
      const parsed = JSON.parse(args) as { path?: string };
      const toolPath = typeof parsed.path === "string" ? parsed.path : "unknown";
      const absPath = join(this.deps.workspaceRoot, toolPath);
      if (!this.#sessionApproved.has(absPath)) {
        const decision = await this.deps.approvalHandler({
          approvalId: `approval-${Math.random().toString(36).slice(2, 10)}`,
          tool: name,
          path: toolPath,
        });
        if (decision === "denied") {
          return {
            output: "操作被用户拒绝（Denied）。请调整你的方法——不要原样重试或尝试绕过此拒绝。",
            isError: true,
          };
        }
        if (decision === "abort") {
          throw new Error("审批已中止（Abort，来源未确认）");
        }
        if (decision === "approved_for_session") {
          this.#sessionApproved.add(absPath);
        }
      }
    }
    const originalReadFile =
      capture?.projectMemoryRead === true && name === "read_file"
        ? this.deps.huntExecutionRoot?.originalReadFile
        : undefined;
    const result = await executeScoutTool(
      name,
      args,
      {
        workspaceRoot: this.deps.workspaceRoot,
        ...(originalReadFile === undefined ? {} : { originalReadFile }),
      },
      markReadOnly,
    );
    if (capture !== undefined) await this.#observations.capture(result, capture);
    if (name === "read_file" && result.mtimeMs !== undefined) {
      const parsed = JSON.parse(args) as { path?: string };
      if (typeof parsed.path === "string") {
        this.deps.readFileState.record(
          resolve(this.deps.workspaceRoot, parsed.path),
          result.mtimeMs,
          result.version,
        );
        this.deps.bus.deposit(taskId, this.deps.id, generation, "trail", 1, parsed.path);
      }
    }
    return { ...result, isError: result.isError ?? false };
  }
}
