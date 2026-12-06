import type { ModelClient } from "../model/client.js";
import type { ImageFiles } from "./image-files.js";
import { hydrateImageMessages } from "./image-history.js";
import { storeMcpImageRefs } from "./mcp-image-history.js";
import {
  attachDesktopReceipt,
  storeDesktopImageRefs,
  desktopImagesPrepared,
} from "./desktop-image-history.js";
import { desktopDiagnosticInput, isDesktopTool } from "./desktop-tools.js";
import type { ModelBudgetOwner } from "../model/token-budget.js";
import { ConfigError, ModelFailure } from "../model/types.js";
import type {
  BoundModel,
  ModelRequest,
  NativeSearchPayload,
  NeutralMessage,
} from "../model/types.js";
import { adoptMcpRound, registerMcpCalls } from "./mcp-round.js";
import type { McpRoundTools } from "./mcp-round.js";
import type { McpProjection } from "../mcp/redaction.js";
import { McpOutputFailure, McpOutputGuard, mcpOutputGuard } from "./mcp-output-guard.js";
import { attachMcpAudit, projectAuditMessage, projectMcpCall } from "./mcp-audit.js";
import type { SearchPlan } from "../search/plan.js";
import type { RequestContext } from "../context/request-view.js";
import { buildRequestView } from "../context/request-view.js";
import { createPostToolHook } from "../context/history-view.js";
import type { GitWorkspaceContext } from "../context/git-context.js";
import { antMailRecord, readAntMail, readAntMailProjection } from "../context/ant-mail-context.js";
import type { AntMessage, Mailbox } from "./mailbox.js";
import { MODE_PROMPTS, WORKER_PROMPT } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { toolsForPermissionMode } from "./worker-tool-specs.js";
import { runToolStep } from "./tool-step.js";
import type { TaskToolCapture } from "./tool-step.js";
import { attachPlanFact, planSourceFor } from "./plan-audit.js";
import { messageOfEnvelope } from "./history-manager.js";
import { adoptRecordedSessionUser } from "./session-user-files-consumer.js";
import {
  fileRequestSummary as sessionFileRequestSummary,
  fileFreshnessTask as sessionFileStaleTask,
} from "../context/user-file-status.js";
import { isSkillTool } from "../skills/skill-tools.js";
import { isSkillPackageTool } from "../skills/package-tools.js";
import type { TurnEmitter } from "./events.js";
import { collectStream } from "./scout.js";
import type { MemorySummaryProvider, ReadFileState } from "./scout.js";
import {
  appendModelStep,
  assertModelStep,
  recordFailedModelStep,
  recordUnsentModelCalls,
  releaseModelSteps,
} from "./model-step.js";
import type { PendingModelToolBatch } from "./model-step.js";
import { hasPrivateNativeTurn, hasPrivateToolTurn } from "../model/tool-continuation.js";
import { isMemoryReadTool, memoryReadingEnabled } from "./memory-tools.js";
import { readObservedMemorySummary } from "../memory/project-evidence.js";
import type { WorkerToolExecution } from "./worker-tool-execution.js";
import type { ToolResult } from "./tools.js";
import type { WorkerMessageInput, WorkerMessageResult } from "./worker-types.js";
import { getCasteConfig } from "./caste.js";
import { scoutSearchFailure } from "./worker-role.js";
import type { WorkerCaste } from "./worker-role.js";
import { sessionInitialization } from "./session-init-owner.js";
import { initializationTools } from "./session-init-tools.js";
import { hasWireHostedSearch } from "./hosted-search-authorization.js";
import type { SessionGuidanceChannel } from "./session-guidance.js";

interface WorkerMessageDeps {
  rootTaskId: string;
  caste: WorkerCaste;
  webFetchNotice?: string;
  imageFiles: ImageFiles;
  imageDirectory: string;
  imageScope: object;
  mailbox?: Mailbox;
  mailboxPath?: string;
  modelClient: ModelClient;
  budgetOwner: ModelBudgetOwner | undefined;
  maxToolRounds: number;
  readFileState: ReadFileState;
  memory: MemorySummaryProvider | undefined;
  memoryWorkspaceRoot: string;
  getMode: () => PermissionMode;
  tools: WorkerToolExecution;
  /** When hooks are configured, preserve every actual acquired result before any post command. */
  hooksEnabled?: boolean;
  signal: AbortSignal | undefined;
  assertCurrent: () => void;
  resolveAlias: () => Promise<string | undefined>;
  toolSpecs: (plan: SearchPlan) => Promise<McpRoundTools>;
  outputProjections?: () => readonly McpProjection[];
  observeOutputProjections?: (
    listener: (projection: McpProjection | undefined) => void,
  ) => () => void;
  skillMessagesFor: (text: string) => Promise<Extract<NeutralMessage, { role: "system" }>[]>;
  skillMessagesAreCurrent: () => boolean;
  projectSkillHistory: (history: readonly NeutralMessage[]) => NeutralMessage[];
  observeSkillRequest: (messages: readonly NeutralMessage[]) => readonly string[];
  gitContext: (onUnavailable?: () => void) => Promise<GitWorkspaceContext | undefined>;
  depositSkillTrail: (taskId: string, generation: number) => void;
  executeTool: (
    name: string,
    args: string,
    taskId: string,
    generation: number,
    emitter: TurnEmitter,
    capture?: TaskToolCapture,
  ) => Promise<ToolResult>;
}

/** Keep complete records until the original history/model consumer confirms this exact prefix. */
export function stageMailboxDelivery(
  mailbox: Mailbox | undefined,
  path: string | undefined,
  history: NeutralMessage[],
  existingOnly = false,
): ((persisted?: boolean) => Promise<void>) | undefined {
  if (mailbox === undefined || path === undefined) return undefined;
  const messages: AntMessage[] = [];
  for (const message of mailbox.peek(path)) {
    const record = antMailRecord(message);
    const exists = history.some(
      (item) => item.content === record.content && readAntMail(item)?.id === message.id,
    );
    if (existingOnly && !exists) break;
    if (!exists) history.push(record);
    messages.push(message);
  }
  return messages.length > 0
    ? async (persisted = false) => {
        if (persisted) await mailbox.confirmStored(path, messages);
        mailbox.ack(path, messages);
      }
    : undefined;
}

/** The session model loop; execution and private operations remain owned by WorkerAnt. */
export async function runWorkerMessage(
  deps: WorkerMessageDeps,
  input: WorkerMessageInput,
  emitter: TurnEmitter,
): Promise<WorkerMessageResult> {
  const outputOwner: {
    guard?: McpOutputGuard;
    unsubscribe?: () => void;
    batch?: PendingModelToolBatch;
  } = {};
  const recordUnsent = async (error: unknown): Promise<void> => {
    const batch = outputOwner.batch;
    const guard = outputOwner.guard;
    if (!(error instanceof McpOutputFailure) || batch === undefined || guard === undefined) return;
    const before = input.history.length;
    recordUnsentModelCalls(batch, input.history, error.message, (value) =>
      guard.safeIdentity(value),
    );
    const current = batch.calls[batch.next];
    if (batch.started && current !== undefined) {
      try {
        emitter.emit("tool/completed", {
          tool: guard.safeIdentity(current.name) ? current.name : "[受保护工具]",
          result: `未执行：${error.message}`,
          isError: true,
        });
      } catch {
        // The original security failure and already-recorded facts remain authoritative.
      }
    }
    if (input.history.length > before) {
      try {
        await input.persistMailbox?.();
      } catch (cause) {
        throw new AggregateError([error, cause], "未派发工具事实保存未确认", { cause: error });
      }
    }
  };
  const guidance = input.guidance;
  if (guidance === undefined) {
    try {
      return await runMessageLoop(deps, input, emitter, undefined, outputOwner);
    } catch (error) {
      await recordUnsent(error);
      throw error;
    } finally {
      outputOwner.unsubscribe?.();
      outputOwner.guard?.close();
      releaseModelSteps(input.history);
    }
  }
  let failure: { error: unknown } | undefined;
  try {
    return await runMessageLoop(deps, input, emitter, guidance, outputOwner);
  } catch (error) {
    failure = { error };
    await recordUnsent(error);
    throw error;
  } finally {
    outputOwner.unsubscribe?.();
    outputOwner.guard?.close();
    releaseModelSteps(input.history);
    try {
      await guidance?.close(
        deps.signal?.aborted ? "cancelled" : failure === undefined ? "completed" : "failed",
      );
    } catch (error) {
      if (failure !== undefined && failure.error !== error)
        throw new AggregateError([failure.error, error], "原指导消费与收束未确认", {
          cause: failure.error,
        });
      throw error;
    }
  }
}

async function runMessageLoop(
  deps: WorkerMessageDeps,
  input: WorkerMessageInput,
  emitter: TurnEmitter,
  guidance: SessionGuidanceChannel | undefined,
  outputOwner: { guard?: McpOutputGuard; unsubscribe?: () => void; batch?: PendingModelToolBatch },
): Promise<WorkerMessageResult> {
  deps.assertCurrent();
  const init = sessionInitialization(input.execution);
  init?.assertMessage(input.sessionId, input.taskId, input.generation);
  const recorded = adoptRecordedSessionUser(input);
  const capacityContext = {
    purpose: "conversation" as const,
    sessionId: input.sessionId,
    taskId: input.taskId,
    rootTaskId: deps.rootTaskId,
  };
  let bound: BoundModel;
  if (input.boundModel !== undefined) {
    bound = deps.modelClient.scopeBound(
      input.boundModel,
      deps.budgetOwner?.scope(input.taskId, "message"),
      capacityContext,
    );
  } else {
    const alias = input.modelTarget?.alias ?? (await deps.resolveAlias());
    deps.assertCurrent();
    bound = await deps.modelClient.bind(
      alias,
      deps.budgetOwner?.scope(input.taskId, "message"),
      capacityContext,
      undefined,
      input.modelTarget,
    );
  }
  deps.assertCurrent();
  const adapter = deps.modelClient.adapterFor(bound);
  let outputProtection: McpOutputGuard | undefined;
  if (bound.wire === "openai-chat-completions" && deps.observeOutputProjections !== undefined) {
    const guard = new McpOutputGuard([]);
    outputProtection = guard;
    outputOwner.guard = guard;
    outputOwner.unsubscribe = deps.observeOutputProjections((projection) =>
      guard.observe(projection),
    );
  }
  // DDD18：搜索接入计划（engine 配错在此 fail fast——turn/failed 带可行动信息）。
  const searchPlan: SearchPlan =
    init !== undefined
      ? { mode: "none", reason: "初始化仅侦查本地项目并排他创建指南" }
      : deps.caste === "scout"
        ? { mode: "none", reason: "侦察蚁仅使用本地只读工具" }
        : await deps.modelClient.resolveWebSearch(bound);
  deps.assertCurrent();
  deps.tools.turnSearch =
    searchPlan.mode === "client-kimi" ? { bound, plan: searchPlan } : undefined;
  const stale = await deps.readFileState.verify();
  deps.assertCurrent();
  const notices: string[] = [];
  if (stale.length > 0) {
    notices.push(
      `注意：以下文件自上次读取后已被外部修改，之前读取的内容可能过期，必要时请重新 read_file：${stale.join(", ")}`,
    );
  }
  const freshness = recorded ? sessionFileStaleTask(stale) : undefined;
  const tasks = freshness === undefined ? input.tasks : [...(input.tasks ?? []), freshness];
  if (!input.mailboxOnly && !recorded) {
    const base = input.content ?? input.text;
    const suffix = notices.length > 0 ? "\n\n" + notices.join("\n") : "";
    const content =
      typeof base === "string"
        ? base + suffix
        : suffix
          ? [...base, { type: "text" as const, text: suffix }]
          : base;
    input.history.push({
      role: "user",
      content,
      ...(input.contentParts === undefined
        ? {}
        : {
            contentParts: suffix
              ? [...input.contentParts, { type: "text" as const, text: suffix }]
              : input.contentParts,
          }),
    });
  }
  // Confirm a previously failed original batch before preparation can replace its current view.
  if (input.persistMailbox !== undefined) {
    const pending = stageMailboxDelivery(deps.mailbox, deps.mailboxPath, input.history, true);
    if (pending !== undefined) {
      await input.persistMailbox();
      deps.assertCurrent();
      await pending(true);
    }
  }
  let continuation: NativeSearchPayload | undefined;
  let nativeToolContinuation = false;
  let privateUrgency: string | undefined;
  let privateContext:
    | { git: GitWorkspaceContext | undefined; memoryEnabled: boolean; memory: string | undefined }
    | undefined;
  let reportedGitUnavailable = false;
  const memoryEvidence = input.projectMemoryEvidence;
  if (input.tasks?.length) memoryEvidence?.disqualify();
  guidance?.open();
  for (let round = 0; round <= deps.maxToolRounds; round += 1) {
    let gitUnavailable = false;
    let remaining: number;
    let urgency = "";
    let selectedGit: GitWorkspaceContext | undefined;
    let selectedMemory: string | undefined;
    let memoryEnabled = false;
    let view: ReturnType<typeof buildRequestView>;
    let receipt: ((persisted?: boolean) => Promise<void>) | undefined;
    let declaration: McpRoundTools;
    try {
      deps.assertCurrent();
      if (continuation === undefined && !nativeToolContinuation) await guidance?.consume();
      deps.assertCurrent();
      if (input.persistMailbox !== undefined) {
        receipt = stageMailboxDelivery(deps.mailbox, deps.mailboxPath, input.history);
        if (receipt !== undefined) {
          await input.persistMailbox();
          deps.assertCurrent();
          await receipt(true);
          receipt = undefined;
        }
      }
      remaining = deps.maxToolRounds - round;
      urgency =
        privateUrgency ??
        (remaining <= 2 ? "\n⚠️ 你只剩很少的工具轮次了。请基于已有信息直接回答。" : "");
      deps.assertCurrent();
      memoryEnabled = memoryReadingEnabled(deps.memory);
      if (privateContext !== undefined && privateContext.memoryEnabled !== memoryEnabled)
        throw new ConfigError("记忆权限已变化；工具执行事实保留，未自动重试。");
      selectedMemory =
        privateContext !== undefined
          ? privateContext.memory
          : memoryEnabled
            ? await readObservedMemorySummary(deps.memory, deps.memoryWorkspaceRoot, memoryEvidence)
            : undefined;
      deps.assertCurrent();
      // DDD22 B：技能发现+触发（L1 索引段常驻 system；L2 触发轮注入模型视图不落盘）
      const skillMessages =
        init === undefined
          ? await deps.skillMessagesFor(input.currentInstruction?.() ?? input.text)
          : [];
      deps.assertCurrent();
      // One fresh, structured snapshot for this exact model request.
      selectedGit =
        privateContext !== undefined
          ? privateContext.git
          : deps.caste === "scout" || init !== undefined
            ? undefined
            : await deps.gitContext(() => {
                gitUnavailable = true;
              });
      deps.assertCurrent();
      declaration =
        init === undefined ? await deps.toolSpecs(searchPlan) : initializationTools(init);
      deps.assertCurrent();
      const mode = deps.getMode();
      const tools =
        init === undefined ? toolsForPermissionMode(declaration.tools, mode) : declaration.tools;
      const requestContext: RequestContext = {
        bound,
        ...(selectedGit === undefined ? {} : { gitContext: selectedGit }),
        castePrompt:
          deps.caste === "scout"
            ? getCasteConfig("scout").systemPrompt
            : [WORKER_PROMPT, init === undefined ? deps.webFetchNotice : undefined]
                .filter(Boolean)
                .join("\n\n"),
        ...(deps.caste === "worker" ? { modePrompt: MODE_PROMPTS[mode] } : {}),
        urgency,
        writeDomain: deps.tools.writeDomainContext(input.taskId),
        history: deps.projectSkillHistory(input.history.map(projectAuditMessage)),
        ...(tasks !== undefined ? { tasks } : {}),
        tools: remaining > 0 || privateUrgency !== undefined ? tools : [],
        extras: [
          { role: "system", content: input.projectDoc.content },
          ...(declaration.context === undefined || (mode === "plan" && init === undefined)
            ? []
            : [declaration.context]),
          ...(memoryEnabled && selectedMemory !== undefined
            ? [{ role: "system" as const, content: selectedMemory }]
            : []),
          ...(deps.skillMessagesAreCurrent() ? skillMessages : []),
        ],
      };
      view = buildRequestView(requestContext);
      if (input.prepareContext !== undefined) {
        input.history = await input.prepareContext(
          bound.contextWindow,
          {
            historyBudget: view.limits.history,
            assertCompactedView: (history, required) => {
              deps.assertCurrent();
              const candidate = buildRequestView({
                ...requestContext,
                history: deps.projectSkillHistory(history.map(projectAuditMessage)),
              });
              if (
                candidate.dropped > 0 ||
                candidate.repaired > 0 ||
                required.some(
                  (message) =>
                    !candidate.request.messages.some(
                      (actual) =>
                        actual.role === message.role && actual.content === message.content,
                    ),
                )
              )
                throw new ConfigError("压缩摘要或宿主证据不适配当前请求预算，原视图保留");
            },
          },
          bound,
        );
        deps.assertCurrent();
      }
      // Legacy callers acknowledge mail only after that mail reached the final model request.
      if (input.persistMailbox === undefined)
        receipt = stageMailboxDelivery(deps.mailbox, deps.mailboxPath, input.history);
      if (input.prepareContext !== undefined || receipt !== undefined)
        view = buildRequestView({
          ...requestContext,
          history: deps.projectSkillHistory(input.history.map(projectAuditMessage)),
        });
      deps.observeSkillRequest(view.request.messages);
      declaration = adoptMcpRound(declaration, view.request.tools);
      if (bound.wire === "openai-chat-completions") {
        outputProtection = mcpOutputGuard(
          bound,
          declaration,
          outputOwner.unsubscribe === undefined ? (deps.outputProjections?.() ?? []) : [],
          view.request.tools,
          outputProtection,
          outputOwner.unsubscribe === undefined ? deps.outputProjections : undefined,
        );
        if (outputProtection !== undefined) outputOwner.guard = outputProtection;
      }
    } catch (error) {
      if (continuation !== undefined)
        input.history.push({
          role: "system",
          content: "本轮未完成：暂停续接的下一模型步准备失败，未发送续接请求。",
        });
      throw error;
    }
    const historyComplete =
      view.dropped === 0 &&
      input.history.every((message) => view.request.messages.includes(message));
    const messages = await hydrateImageMessages(
      view.request.messages,
      input.sessionId,
      deps.imageDirectory,
      {
        files: deps.imageFiles,
        scope: deps.imageScope,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
    );
    deps.assertCurrent();
    const originalRequest: ModelRequest = {
      ...view.request,
      messages,
      ...(deps.caste === "worker" && continuation !== undefined
        ? { nativeSearchContinuation: continuation }
        : {}),
    };
    let hostedAuthorization:
      Awaited<ReturnType<WorkerToolExecution["authorizeHostedSearch"]>> | undefined;
    try {
      if (hasWireHostedSearch(bound, view.request.tools)) {
        memoryEvidence?.disqualify();
        hostedAuthorization = await deps.tools.authorizeHostedSearch(
          bound,
          originalRequest,
          { kind: "session", id: input.sessionId },
          input.taskId,
          input.generation,
        );
      }
    } catch (error) {
      if (continuation !== undefined)
        input.history.push({
          role: "system",
          content: "本轮未完成：暂停续接未取得搜索授权，未发送续接请求。",
        });
      throw error;
    }
    deps.assertCurrent();
    emitter.emit("model/started", {
      ...sessionFileRequestSummary(view.fileProjections),
      ...(gitUnavailable && !reportedGitUnavailable ? { gitContextUnavailable: true } : {}),
    });
    if (gitUnavailable) reportedGitUnavailable = true;
    deps.assertCurrent();
    const result = await collectStream(
      adapter.stream(bound, {
        ...originalRequest,
        ...(hostedAuthorization === undefined ? {} : { tools: hostedAuthorization.tools }),
        assertBeforeSend: () => {
          deps.assertCurrent();
          if (memoryEnabled && !memoryReadingEnabled(deps.memory))
            throw new ConfigError("记忆读取已关闭；未发送该模型请求，原工具结果保留。");
          hostedAuthorization?.assertBeforeSend();
        },
        onImagesPrepared: desktopImagesPrepared(
          input.history,
          view.request.messages,
          messages,
          bound.model,
        ),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      }),
      emitter,
      bound.model,
      input.history,
      (call) => registerMcpCalls([call], declaration),
      outputProtection === undefined
        ? undefined
        : {
            guard: outputProtection,
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
          },
      undefined,
      {
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        assertCurrent: () => deps.assertCurrent(),
      },
    );
    const assertOutputSafe = (): void => {
      if (outputProtection?.active) outputProtection.assertSafe(result);
    };
    const notePendingBatch = (): void => {
      const source = input.history.at(-1);
      if (
        source?.role === "assistant" &&
        source.toolCalls === result.toolCalls &&
        result.toolCalls.length > 0
      )
        outputOwner.batch = { source, calls: result.toolCalls, next: 0, started: false };
    };
    assertOutputSafe();
    const acquiredReply =
      input.captureResult !== undefined &&
      result.toolCalls.length === 0 &&
      result.finishReason !== "pause";
    if (acquiredReply) {
      appendModelStep(result, input.history);
      outputProtection?.markEmitted();
      input.captureResult?.({ reply: result.text }, result.finishReason === "stop");
      assertOutputSafe();
    }
    const roleFailure = scoutSearchFailure(deps.caste, result, input.history);
    if (roleFailure !== undefined) {
      await input.persistMailbox?.();
      throw roleFailure;
    }
    try {
      deps.assertCurrent();
    } catch (error) {
      if (!acquiredReply && (continuation !== undefined || result.finishReason === "pause"))
        recordFailedModelStep(result, input.history, "暂停续接时执行权已失效或本轮已取消。");
      throw error;
    }
    assertModelStep(result, input.history, remaining > 0, deps.caste === "worker", !acquiredReply);
    const mailboxContext = messages.some((message) => readAntMailProjection(message) !== undefined);
    if (
      mailboxContext ||
      result.nativeSearch !== undefined ||
      result.zhipuSearchObservation !== undefined ||
      result.searchCalls?.length
    )
      memoryEvidence?.disqualify();
    const recordedResponse =
      input.persistMailbox !== undefined &&
      (mailboxContext || hasPrivateToolTurn(result.toolCalls));
    if (result.finishReason === "pause" && remaining <= 1) {
      const message = `已达工具轮次上限（${deps.maxToolRounds}），无法保持暂停工具继续，本轮未完成。`;
      recordFailedModelStep(result, input.history, message);
      throw new ModelFailure("INVALID", message);
    }
    deps.assertCurrent();
    await receipt?.();
    assertOutputSafe();
    const captured = continuation !== undefined || result.finishReason === "pause";
    if (deps.caste === "worker" && result.finishReason === "pause")
      continuation = JSON.parse(JSON.stringify(result.nativeSearch)) as NativeSearchPayload;
    const { inputTokens, outputTokens } = result.usage;
    const usage =
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      Number.isSafeInteger(inputTokens) &&
      inputTokens >= 0 &&
      Number.isSafeInteger(outputTokens) &&
      outputTokens >= 0
        ? { inputTokens, outputTokens }
        : undefined;
    try {
      deps.depositSkillTrail(input.taskId, input.generation);
      emitter.emit("model/completed", {
        ...(usage !== undefined ? { usage } : {}),
      });
      assertOutputSafe();
      deps.assertCurrent();
    } catch (error) {
      if (captured)
        recordFailedModelStep(result, input.history, "暂停续接的通知或执行权检查失败。");
      throw error;
    }
    if (recordedResponse) {
      assertOutputSafe();
      if (!acquiredReply) {
        appendModelStep(result, input.history);
        notePendingBatch();
      }
      outputProtection?.markEmitted();
      await input.persistMailbox?.();
      assertOutputSafe();
      deps.assertCurrent();
      await deps.mailbox?.confirmSubmitted(deps.mailboxPath, messages, {
        taskId: input.taskId,
        generation: input.generation,
      });
      deps.assertCurrent();
    }
    if (
      privateUrgency === undefined &&
      (hasPrivateToolTurn(result.toolCalls) ||
        (result.finishReason === "pause" &&
          result.nativeSearch !== undefined &&
          hasPrivateNativeTurn(result.nativeSearch)))
    ) {
      privateUrgency = urgency;
      privateContext = {
        git: selectedGit === undefined ? undefined : { ...selectedGit },
        memoryEnabled,
        memory: selectedMemory,
      };
    }
    if (result.toolCalls.length > 0) {
      assertOutputSafe();
      nativeToolContinuation =
        result.nativeSearch?.wire === "anthropic-messages" || hasPrivateToolTurn(result.toolCalls);
      continuation = undefined;
      if (!recordedResponse) {
        appendModelStep(result, input.history);
        notePendingBatch();
      }
      for (const [callIndex, call] of result.toolCalls.entries()) {
        if (!isMemoryReadTool(call.name)) memoryEvidence?.disqualify();
        if (outputOwner.batch !== undefined) {
          outputOwner.batch.next = callIndex;
          outputOwner.batch.started = false;
        }
        deps.assertCurrent();
        assertOutputSafe();
        const planSource = input.persistMailbox ? planSourceFor(call, input.history) : undefined;
        let acquired = false;
        let acquiredMessage: Extract<NeutralMessage, { role: "tool" }> | undefined;
        const mcpSelection = declaration.selections.get(call.name);
        const mcpProjection = declaration.projections.get(call.name);
        const capture: TaskToolCapture | undefined =
          !deps.hooksEnabled &&
          !call.name.startsWith("mcp__") &&
          !isDesktopTool(call.name) &&
          !isSkillTool(call.name) &&
          !isSkillPackageTool(call.name) &&
          !["write_file", "edit_file", "apply_patch"].includes(call.name) &&
          planSource === undefined
            ? undefined
            : {
                durable: input.persistMailbox !== undefined,
                invocation: { callId: call.callId, turnId: emitter.turnId },
                ...(planSource === undefined ? {} : { planSource }),
                ...(mcpSelection === undefined ? {} : { mcpSelection }),
                ...(mcpProjection === undefined ? {} : { mcpProjection }),
                ...(call.name.startsWith("mcp__") ? { mcpCallId: call.callId } : {}),
                capture: (result) => {
                  if (acquired) return;
                  const message: Extract<NeutralMessage, { role: "tool" }> = {
                    role: "tool",
                    toolCallId: call.callId,
                    name: call.name,
                    content: result.output,
                  };
                  if (result.mcpAudit !== undefined) attachMcpAudit(message, result.mcpAudit);
                  if (result.desktopReceipt !== undefined)
                    attachDesktopReceipt(message, result.desktopReceipt);
                  if (planSource !== undefined) {
                    messageOfEnvelope({
                      id: planSource.recordId,
                      createdAt: planSource.createdAt,
                      source: "tool",
                      message,
                    });
                    if (result.planFact !== undefined)
                      attachPlanFact(message, result.planFact, planSource);
                  }
                  input.history.push(message);
                  acquiredMessage = message;
                  acquired = true;
                },
                captureHook: (content) => {
                  input.history.push(
                    createPostToolHook(
                      call,
                      content,
                      input.history.at(-1) === acquiredMessage ? acquiredMessage : undefined,
                    ),
                  );
                },
                persist: async () => {
                  if (acquiredMessage !== undefined) {
                    await storeMcpImageRefs(acquiredMessage, input.sessionId, deps.imageDirectory, {
                      files: deps.imageFiles,
                      scope: deps.imageScope,
                      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                    });
                    await storeDesktopImageRefs(
                      acquiredMessage,
                      input.sessionId,
                      deps.imageDirectory,
                      {
                        files: deps.imageFiles,
                        scope: deps.imageScope,
                        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                      },
                    );
                  }
                  await input.persistMailbox?.();
                },
              };
        outputProtection?.markEmitted();
        emitter.emit("tool/started", {
          tool: call.name,
          args: isDesktopTool(call.name)
            ? desktopDiagnosticInput(call.name, call.arguments)
            : projectMcpCall(call).arguments,
        });
        if (outputOwner.batch !== undefined) outputOwner.batch.started = true;
        assertOutputSafe();
        deps.assertCurrent();
        await runToolStep(
          call,
          input.history,
          () => {
            assertOutputSafe();
            if (outputOwner.batch !== undefined) {
              outputOwner.batch.next = callIndex + 1;
              outputOwner.batch.started = false;
            }
            return deps.executeTool(
              call.name,
              call.arguments,
              input.taskId,
              input.generation,
              emitter,
              capture,
            );
          },
          deps.assertCurrent,
          emitter,
          capture,
        );
        assertOutputSafe();
      }
      delete outputOwner.batch;
      continue;
    }
    assertOutputSafe();
    if (!acquiredReply && !recordedResponse) appendModelStep(result, input.history);
    if (result.finishReason === "pause") continue;
    continuation = undefined;
    nativeToolContinuation = false;
    privateUrgency = undefined;
    privateContext = undefined;
    if (deps.mailboxPath !== undefined && deps.mailbox?.hasTrigger(deps.mailboxPath)) continue;
    if (guidance?.continueOrSeal(round < deps.maxToolRounds)) continue;
    deps.tools.turnSearch = undefined;
    if (result.finishReason === "stop" && result.text.trim().length > 0)
      memoryEvidence?.finish(input.history.at(-1));
    return {
      reply: result.text,
      ...(usage !== undefined
        ? {
            usageHistoryComplete: historyComplete,
            usage: {
              ...usage,
              contextWindow: bound.contextWindow,
            },
          }
        : {}),
    };
  }
  guidance?.seal("limit");
  throw new Error(`已达工具轮次上限（${deps.maxToolRounds}），本轮未完成。`);
}
