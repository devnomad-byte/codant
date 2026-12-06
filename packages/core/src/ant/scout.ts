import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { ModelClient } from "../model/client.js";
import { loadProjectConfig } from "../model/config.js";
import type { PheromoneBus } from "../bus/bus.js";
import { ConfigError, ModelFailure } from "../model/types.js";
import { buildRequestView } from "../context/request-view.js";
import { discoverProjectDoc } from "./context.js";
import type { ProjectDoc } from "./context.js";
import { executeScoutTool, scoutToolSpecs } from "./tools.js";
import type { ToolResult } from "./tools.js";
import { normalizeToolPathArguments } from "./tool-path-encoding.js";
import type { WorkerMessageInput, WorkerMessageResult } from "./worker-types.js";
import {
  executeMemoryToolV2,
  memoryToolSpecsV2,
  memoryReadingEnabled,
  searchWorkspaceMemory,
} from "./memory-tools.js";
import type { MemoryToolStore } from "./memory-tools.js";
import type { MemoryScopeObservation } from "../memory/project-evidence.js";
import { runToolStep, toolReadObserverFailure } from "./tool-step.js";
import { TurnEmitter } from "./events.js";
import { appendModelStep, assertModelStep, releaseModelSteps } from "./model-step.js";
import { projectMcpCall, registerUnconfirmedMcpCall } from "./mcp-audit.js";
import { hasPrivateToolTurn } from "../model/tool-continuation.js";
import { collectStream } from "./model-stream.js";
export { collectStream } from "./model-stream.js";
import { sameFileMetadata } from "./file-version.js";
import type { FileVersion } from "./file-version.js";
import { ToolReadOwner } from "./tool-read.js";
import { adoptRecordedSessionUser } from "./session-user-files-consumer.js";
import {
  fileRequestSummary as sessionFileRequestSummary,
  fileFreshnessTask as sessionFileStaleTask,
} from "../context/user-file-status.js";

/** DDD12：记忆提供者（SessionManager 注入 MemoryStore 适配；search 供抗体注入与工具）。 */
export interface MemorySummaryProvider extends MemoryToolStore {
  summaryFor(workspaceRoot: string, observe?: MemoryScopeObservation): Promise<string | undefined>;
}
import type { BoundModel, ModelRequest, NeutralMessage } from "../model/types.js";
import type { ToolCallBlock } from "../model/types.js";

/** 侦察蚁系统提示词（v1.1 调优：防推理模型过度探索，DDD06 §4）。 */
export const SCOUT_PROMPT = `你是 Codant 蚁群的侦察蚁（scout），负责只读探查代码库并产出可靠结论。

核心纪律（最重要）：
- **得到足够信息后立即停止调用工具，直接输出最终文字回复。**
- 已有读取结果完整且仍适用时，直接引用。用户明确要求重读、上次结果不完整或有依据认为文件已变化时，重新读取相关部分。
- 你每调用一次工具就消耗一轮。通常 3-6 轮工具调用就够了。超过 10 轮说明你在过度探索。

探查方法：
- 先用 glob/list_dir 定位文件，再用 read_file 精读关键文件。
- 回答必须基于你实际读到的内容，引用结论时给出文件路径与行号。
- 如实说明仍未核实的内容。

边界：
- 你只有只读工具（read_file/glob/grep/list_dir）。绝不修改文件，不执行命令，不访问网络。
- 用与用户提问相同的语言回答。`;

export interface ScoutLimits {
  readonly maxTurns: number;
  readonly maxToolRounds: number;
  readonly trailAmount: number;
  readonly idleTimeoutS: number;
}

export const DEFAULT_SCOUT_LIMITS: ScoutLimits = {
  maxTurns: 30, // v1.1 调优：推理模型（deepseek-flash 等）每轮含 reasoning，20 轮不够
  maxToolRounds: 10,
  trailAmount: 1,
  idleTimeoutS: 600,
};

/** Internal observed file versions; legacy mtime-only entries remain readable. */
export interface ReadFileEntry {
  readonly mtimeMs: number;
  readonly path: string;
  readonly version?: FileVersion;
}

export class ReadFileState {
  #entries = new Map<string, ReadFileEntry>();

  record(path: string, mtimeMs: number, version?: FileVersion): void {
    this.#entries.delete(path); // In-memory recency only; no file operation.
    this.#entries.set(path, { mtimeMs, path, ...(version === undefined ? {} : { version }) });
  }

  /** Host-observed successful operations, newest first; history arguments confer no read access. */
  recent(): readonly ReadFileEntry[] {
    return [...this.#entries.values()].slice(-5).reverse();
  }

  getEntry(path: string): ReadFileEntry | undefined {
    return this.#entries.get(path);
  }

  clear(): void {
    this.#entries.clear();
  }

  /** 校验全部已读文件的新鲜度；返回外部已变更的路径列表（第一道闸）。 */
  async verify(): Promise<readonly string[]> {
    const stale: string[] = [];
    for (const entry of this.#entries.values()) {
      try {
        const info = await stat(entry.path, { bigint: true });
        if (
          entry.version !== undefined
            ? !sameFileMetadata(info, entry.version)
            : Math.floor(Number(info.mtimeNs) / 1e6) !== entry.mtimeMs
        )
          stale.push(entry.path);
      } catch {
        stale.push(entry.path);
      }
    }
    return stale;
  }
}

/** 侦察蚁的完整决策载荷（一轮模型调用所需的一切）。 */
interface TurnContext {
  readonly projectDoc: ProjectDoc;
  readonly taskBrief: string;
  readonly urgency?: string;
  readonly history: NeutralMessage[];
  readonly tasks?: readonly Extract<NeutralMessage, { role: "user" }>[];
  readonly bound: Pick<BoundModel, "contextWindow" | "maxOutputTokens">;
  readonly tools: ModelRequest["tools"];
  /** DDD12：记忆注入段（summaryFor 产出；undefined=无记忆或 read 关闭）。 */
  readonly memorySection?: string;
}

function assembleRequest(ctx: TurnContext): ReturnType<typeof buildRequestView> {
  const extras = [ctx.projectDoc.content, ctx.memorySection]
    .filter((content): content is string => content !== undefined && content.length > 0)
    .map((content) => ({ role: "system" as const, content }));
  return buildRequestView({
    bound: ctx.bound,
    castePrompt: SCOUT_PROMPT,
    history: ctx.history,
    extras,
    ...(ctx.urgency !== undefined ? { urgency: ctx.urgency } : {}),
    ...(ctx.tools !== undefined ? { tools: ctx.tools } : {}),
    tasks: [
      ...(ctx.tasks ?? []),
      ...(ctx.taskBrief.length > 0 ? [{ role: "user" as const, content: ctx.taskBrief }] : []),
    ],
  });
}

async function resolveCasteAlias(workspaceRoot: string): Promise<string | undefined> {
  const project = await loadProjectConfig(join(workspaceRoot, "codant.toml"));
  return project.castes?.scout;
}

export class ScoutAnt {
  readonly id: string;
  readonly readResources: ToolReadOwner;
  readonly #bus: PheromoneBus;
  readonly #modelClient: ModelClient;
  readonly #workspaceRoot: string;
  readonly #limits: ScoutLimits;
  readonly #readFileState: ReadFileState;
  readonly #memory: MemorySummaryProvider | undefined;

  constructor(deps: {
    bus: PheromoneBus;
    modelClient: ModelClient;
    workspaceRoot: string;
    limits?: ScoutLimits;
    readFileState?: ReadFileState;
    id?: string;
    memory?: MemorySummaryProvider;
    readResources?: ToolReadOwner;
  }) {
    this.#bus = deps.bus;
    this.#modelClient = deps.modelClient;
    this.#workspaceRoot = deps.workspaceRoot;
    this.#limits = deps.limits ?? DEFAULT_SCOUT_LIMITS;
    this.#readFileState = deps.readFileState ?? new ReadFileState();
    this.#memory = deps.memory;
    this.readResources = deps.readResources ?? new ToolReadOwner();
    this.id = deps.id ?? `scout-${Math.random().toString(36).slice(2, 8)}`;
  }

  get readFileState(): ReadFileState {
    return this.#readFileState;
  }

  /** 围猎模式（DDD06 §6.1）：认领→turn 循环→trail 沉积→验收释放。alreadyClaimed=外部已同步认领（防 mock 竞态）。 */
  async runTask(taskId: string, alreadyClaimed = false): Promise<void> {
    this.readResources.assertSettled(this);
    const alias = await resolveCasteAlias(this.#workspaceRoot);
    const bound = await this.#modelClient.bind(alias, undefined, {
      purpose: "subtask",
      taskId,
      rootTaskId: this.#bus.taskGet(taskId).task.rootTaskId,
    });
    const adapter = this.#modelClient.adapterFor(bound);
    const projectDoc = await discoverProjectDoc(
      this.#workspaceRoot,
      await this.#modelClient.readProjectDocConfig(),
    );
    const card = this.#bus.taskGet(taskId).task;
    const lease = alreadyClaimed
      ? {
          taskId,
          agentId: this.id,
          generation: this.#bus.taskGet(taskId).lease?.generation ?? 1,
          expiresAt: 0,
        }
      : this.#bus.claim(taskId, this.id);
    const history: NeutralMessage[] = [];
    let privateUrgency: string | undefined;
    let privateMemory:
      { enabled: boolean; section: string | undefined; antibody: string } | undefined;
    try {
      for (let turn = 1; turn <= this.#limits.maxTurns; turn += 1) {
        this.#bus.renew(taskId, this.id, lease.generation);
        const remaining = this.#limits.maxTurns - turn;
        const urgency =
          privateUrgency ??
          (remaining <= 3
            ? `\n\n⚠️ 你只剩 ${remaining} 轮了。如果你已有足够信息，请立即输出最终文字回复（不调工具）。`
            : turn > 8
              ? `\n\n（提醒：已用 ${turn} 轮，还剩 ${remaining} 轮。不要过度探索。）`
              : "");
        const memoryEnabled = memoryReadingEnabled(this.#memory);
        if (privateMemory !== undefined && privateMemory.enabled !== memoryEnabled)
          throw new ConfigError("记忆权限已变化；工具执行事实保留，未自动重试。");
        const memorySection =
          privateMemory !== undefined
            ? privateMemory.section
            : memoryEnabled
              ? await this.#memory?.summaryFor(this.#workspaceRoot)
              : undefined;
        // 抗体注入（免疫启动语义）：任务指纹（标题）检索历史失败教训，top-2 进任务简报。
        let antibodyNote = privateMemory?.antibody ?? "";
        if (privateMemory === undefined && memoryEnabled && this.#memory?.search !== undefined) {
          const hits = await searchWorkspaceMemory(
            this.#memory,
            card.title,
            this.#workspaceRoot,
            4,
            "antibody",
          );
          const antibodies = hits.filter((hit) => hit.card.type === "antibody").slice(0, 2);
          if (memoryReadingEnabled(this.#memory) && antibodies.length > 0) {
            const lines = antibodies.map(
              (hit) => `- ${hit.card.title.slice(0, 200)}：${hit.card.content.slice(0, 160)}`,
            );
            antibodyNote = `\n\n相关历史教训（免疫抗体，注意避开）：\n${lines.join("\n")}`;
          }
        }
        const request = assembleRequest({
          projectDoc,
          taskBrief: `任务：${card.title}\n验收标准：${card.acceptance}${memoryEnabled ? antibodyNote : ""}`,
          urgency,
          history,
          bound,
          tools: [...scoutToolSpecs(), ...memoryToolSpecsV2()],
          ...(memoryEnabled && memorySection !== undefined ? { memorySection } : {}),
        }).request;
        const result = await adapter.complete(bound, {
          ...request,
          assertBeforeSend: () => {
            if (memoryEnabled && !memoryReadingEnabled(this.#memory))
              throw new ConfigError("记忆读取已关闭；未发送该模型请求，原工具结果保留。");
          },
        });
        for (const call of result.toolCalls) registerUnconfirmedMcpCall(call);
        assertModelStep(result, history);
        if (result.toolCalls.length > 0) {
          if (hasPrivateToolTurn(result.toolCalls) && privateUrgency === undefined) {
            privateUrgency = urgency;
            privateMemory = {
              enabled: memoryEnabled,
              section: memorySection,
              antibody: antibodyNote,
            };
          }
          appendModelStep(result, history);
          for (const call of result.toolCalls) {
            await runToolStep(call, history, () =>
              this.#applyToolResult(taskId, lease.generation, call),
            );
          }
          continue;
        }
        this.#bus.setAcceptance(taskId, this.id, lease.generation, result.text.slice(0, 4000));
        this.#bus.release(taskId, this.id, lease.generation);
        return;
      }
      this.#bus.fail(taskId, this.id, lease.generation, `超过最大轮次 ${this.#limits.maxTurns}`);
    } finally {
      releaseModelSteps(history);
    }
  }

  /** 会话模式（DDD06 §6.2 + DDD09 事件）：一轮对话消息（流式+过程事件），返回最终回复。 */
  async runMessage(input: WorkerMessageInput): Promise<WorkerMessageResult> {
    this.readResources.assertSettled(this);
    const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const emitter = new TurnEmitter(input.sessionId, turnId, input.sink, this.id);
    const startedAt = Date.now();
    emitter.emit("turn/started");
    try {
      const turn = await this.#runMessageTurn(input, emitter);
      emitter.emit("turn/completed", { reply: turn.reply, durationMs: Date.now() - startedAt });
      return turn;
    } catch (error) {
      try {
        emitter.emit("turn/failed", {
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startedAt,
        });
      } catch (observer) {
        throw toolReadObserverFailure(error, observer);
      }
      throw error;
    } finally {
      releaseModelSteps(input.history);
    }
  }

  async #runMessageTurn(
    input: WorkerMessageInput,
    emitter: TurnEmitter,
  ): Promise<WorkerMessageResult> {
    const recorded = adoptRecordedSessionUser(input);
    const alias = await resolveCasteAlias(this.#workspaceRoot);
    const bound = await this.#modelClient.bind(alias, undefined, {
      purpose: "conversation",
      sessionId: input.sessionId,
      taskId: input.taskId,
      rootTaskId: this.#bus.taskGet(input.taskId).task.rootTaskId,
    });
    const adapter = this.#modelClient.adapterFor(bound);
    const stale = await this.#readFileState.verify();
    const notices: string[] = [];
    if (stale.length > 0) {
      notices.push(
        `注意：以下文件自上次读取后已被外部修改，之前读取的内容可能过期，必要时请重新 read_file：${stale.join(", ")}`,
      );
    }
    const freshness = recorded ? sessionFileStaleTask(stale) : undefined;
    const tasks = freshness === undefined ? input.tasks : [...(input.tasks ?? []), freshness];
    if (!recorded)
      input.history.push({
        role: "user",
        content:
          notices.length > 0
            ? `${input.text}

${notices.join("\n")}`
            : input.text,
      });
    let privateUrgency: string | undefined;
    let privateMemory: { enabled: boolean; section: string | undefined } | undefined;
    for (let round = 0; round <= this.#limits.maxToolRounds; round += 1) {
      input.execution?.assertCurrent();
      input.signal?.throwIfAborted();
      this.#bus.renew(input.taskId, this.id, input.generation);
      if (input.prepareContext !== undefined)
        input.history = await input.prepareContext(bound.contextWindow);
      input.execution?.assertCurrent();
      input.signal?.throwIfAborted();
      const remaining = this.#limits.maxToolRounds - round;
      const urgency =
        privateUrgency ??
        (remaining <= 2 ? "\n⚠️ 你只剩很少的工具轮次了。请基于已有信息直接回答。" : "");
      const memoryEnabled = memoryReadingEnabled(this.#memory);
      if (privateMemory !== undefined && privateMemory.enabled !== memoryEnabled)
        throw new ConfigError("记忆权限已变化；工具执行事实保留，未自动重试。");
      const memorySection =
        privateMemory !== undefined
          ? privateMemory.section
          : memoryEnabled
            ? await this.#memory?.summaryFor(this.#workspaceRoot)
            : undefined;
      input.execution?.assertCurrent();
      input.signal?.throwIfAborted();
      const view = assembleRequest({
        projectDoc: input.projectDoc,
        taskBrief: "", // 会话历史已有当前user，不额外注入。
        ...(urgency.length > 0 ? { urgency } : {}),
        history: input.history,
        ...(tasks === undefined ? {} : { tasks }),
        bound,
        tools:
          remaining > 0 || privateUrgency !== undefined
            ? [...scoutToolSpecs(), ...memoryToolSpecsV2()]
            : [],
        ...(memoryEnabled && memorySection !== undefined ? { memorySection } : {}),
      });
      const historyComplete =
        view.dropped === 0 &&
        input.history.every((message) => view.request.messages.includes(message));
      emitter.emit("model/started", sessionFileRequestSummary(view.fileProjections));
      input.execution?.assertCurrent();
      input.signal?.throwIfAborted();
      const result = await collectStream(
        adapter.stream(bound, {
          ...view.request,
          assertBeforeSend: () => {
            input.execution?.assertCurrent();
            if (memoryEnabled && !memoryReadingEnabled(this.#memory))
              throw new ConfigError("记忆读取已关闭；未发送该模型请求，原工具结果保留。");
          },
        }),
        emitter,
        bound.model,
        input.history,
        registerUnconfirmedMcpCall,
        undefined,
        undefined,
        {
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          assertCurrent: () => input.execution?.assertCurrent(),
        },
      );
      assertModelStep(result, input.history, remaining > 0);
      emitter.emit("model/completed", {
        usage: {
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
        },
      });
      if (result.toolCalls.length > 0) {
        if (hasPrivateToolTurn(result.toolCalls) && privateUrgency === undefined) {
          privateUrgency = urgency;
          privateMemory = { enabled: memoryEnabled, section: memorySection };
        }
        appendModelStep(result, input.history);
        for (const call of result.toolCalls) {
          emitter.emit("tool/started", { tool: call.name, args: projectMcpCall(call).arguments });
          await runToolStep(
            call,
            input.history,
            () => this.#applyToolResult(input.taskId, input.generation, call),
            undefined,
            emitter,
          );
        }
        continue;
      }
      input.history.push({
        role: "assistant",
        content: result.text,
        ...(result.chatReasoning !== undefined ? { chatReasoning: result.chatReasoning } : {}),
      });
      return {
        reply: result.text,
        ...(result.usage.inputTokens !== undefined
          ? {
              usageHistoryComplete:
                historyComplete &&
                Number.isFinite(result.usage.inputTokens) &&
                result.usage.inputTokens >= 0 &&
                result.usage.outputTokens !== undefined &&
                Number.isFinite(result.usage.outputTokens) &&
                result.usage.outputTokens >= 0,
              usage: {
                inputTokens: result.usage.inputTokens,
                outputTokens: result.usage.outputTokens ?? 0,
                contextWindow: bound.contextWindow,
              },
            }
          : {}),
      };
    }
    throw new ModelFailure(
      "INVALID",
      `已达工具轮次上限（${this.#limits.maxToolRounds}），本轮未完成。`,
    );
  }

  /** 执行一个工具调用：白名单→执行→read_file 记录状态+沉积 trail。 */
  async applyTool(taskId: string, generation: number, call: ToolCallBlock): Promise<string> {
    return (await this.#applyToolResult(taskId, generation, call)).output;
  }

  async #applyToolResult(
    taskId: string,
    generation: number,
    call: ToolCallBlock,
  ): Promise<ToolResult> {
    this.readResources.assertSettled(this);
    // DDD19 F2：V2 读侧工具（list/read/search；20K 预算）
    if (
      call.name === "memory_list" ||
      call.name === "memory_read" ||
      call.name === "memory_search"
    ) {
      if (this.#memory === undefined) return { output: "错误：记忆不可用", isError: true };
      return {
        output: await executeMemoryToolV2(
          call.name,
          call.arguments,
          this.#memory,
          this.#workspaceRoot,
        ),
      };
    }
    const normalized = normalizeToolPathArguments(call.name, call.arguments);
    if (!normalized.ok) return { output: normalized.error, isError: true };
    const result = await executeScoutTool(call.name, normalized.args, {
      workspaceRoot: this.#workspaceRoot,
    });
    if (result.readFailure?.kind === "unconfirmed")
      this.readResources.capture(this, result.readFailure, result.output);
    if (call.name === "read_file" && result.mtimeMs !== undefined) {
      const parsed = JSON.parse(normalized.args) as { path?: string };
      if (typeof parsed.path === "string") {
        this.#readFileState.record(
          resolve(this.#workspaceRoot, parsed.path),
          result.mtimeMs,
          result.version,
        );
        this.#bus.deposit(
          taskId,
          this.id,
          generation,
          "trail",
          this.#limits.trailAmount,
          parsed.path,
        );
      }
    }
    return { ...result, isError: result.isError ?? false };
  }
}

export { ConfigError };
