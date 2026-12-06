import { createHash } from "node:crypto";

import type { TaskCard } from "../bus/task.js";
import { BusStorageError } from "../bus/command-draft.js";
import { estimateText } from "../context/estimate.js";
import { readAntMailProjection } from "../context/ant-mail-context.js";
import { readObservedMemorySummary } from "../memory/project-evidence.js";
import {
  captureProjectMemoryDelegation,
  SCOUT_EXECUTION_GUIDANCE,
} from "../memory/project-memory-delegation.js";
import { ConfigError, ModelFailure } from "../model/types.js";
import { hydrateImageMessages } from "./image-history.js";
import { storeMcpImageRefs } from "./mcp-image-history.js";
import {
  attachDesktopReceipt,
  storeDesktopImageRefs,
  desktopImagesPrepared,
} from "./desktop-image-history.js";
import { isDesktopTool } from "./desktop-tools.js";
import type {
  BoundModel,
  ModelRequest,
  NativeSearchPayload,
  NeutralMessage,
} from "../model/types.js";
import type { SearchPlan } from "../search/plan.js";
import { buildRequestView } from "../context/request-view.js";
import { createPostToolHook } from "../context/history-view.js";
import type { GitWorkspaceContext } from "../context/git-context.js";
import { discoverProjectDoc } from "./context.js";
import { MODE_PROMPTS, WORKER_PROMPT } from "./permission.js";
import { toolsForPermissionMode } from "./worker-tool-specs.js";
import { collectStream } from "./scout.js";
import { runToolStep } from "./tool-step.js";
import type { TaskToolCapture } from "./tool-step.js";
import { FilePublicationUnconfirmed, FileStorageFailureNotice } from "./edit-tools.js";
import { attachPlanFact, planSourceFor } from "./plan-audit.js";
import { messageOfEnvelope } from "./history-manager.js";
import { isSkillTool } from "../skills/skill-tools.js";
import { isSkillPackageTool } from "../skills/package-tools.js";
import { stageMailboxDelivery } from "./worker-message.js";
import {
  appendModelStep,
  assertModelStep,
  hasMcpNativeRedactionConflict,
  MCP_NATIVE_REDACTION_FAILURE,
  recordFailedModelStep,
  releaseModelSteps,
} from "./model-step.js";
import type { PendingModelToolBatch } from "./model-step.js";
import {
  attachZhipuSearchObservation,
  withheldZhipuSearchObservation,
} from "./zhipu-search-audit.js";
import type { ZhipuSearchObservation } from "../model/zhipu-search-observation.js";
import { isMemoryReadTool, memoryReadingEnabled, searchWorkspaceMemory } from "./memory-tools.js";
import type { WorkerTaskDeps, WorkerTaskOptions, WorkerTaskResult } from "./worker-types.js";
import type { TurnEmitter } from "./events.js";
import { getCasteConfig } from "./caste.js";
import { scoutSearchFailure } from "./worker-role.js";
import { adoptMcpRound, registerMcpCalls } from "./mcp-round.js";
import {
  MCP_OUTPUT_EXPOSED_FAILURE,
  MCP_OUTPUT_FAILURE,
  McpOutputFailure,
  McpOutputGuard,
  mcpOutputGuard,
  safeMcpModelFailure,
} from "./mcp-output-guard.js";
import { attachMcpAudit, projectAuditMessage } from "./mcp-audit.js";
import { hasPrivateNativeTurn, hasPrivateToolTurn } from "../model/tool-continuation.js";
import { legalAnthropicContent } from "../model/anthropic-native.js";
import { TaskContext } from "./task-context.js";
import {
  recordTaskOutputFailure,
  recordTaskSearchSettlements,
  recordTaskUnsentTool,
} from "./task-search-evidence.js";
import type { TaskSearchSettlement } from "./task-search-evidence.js";
import type { WorkerTaskObservation } from "./worker-types.js";
import { hasWireHostedSearch } from "./hosted-search-authorization.js";

/** Admission lower bound only: the real loop retains this title and uses this output policy. */
export function workerRequestMinimum(
  bound: Pick<BoundModel, "contextWindow" | "maxOutputTokens">,
  title: string,
  hosted: boolean,
): { inputEstimate: number; outputLimit: number; opaqueReserved: number; requiredTokens: number } {
  const view = buildRequestView({
    bound,
    castePrompt: "",
    history: [{ role: "user", content: title }],
  });
  const inputEstimate = estimateText(title);
  const outputLimit = view.request.maxOutputTokens ?? 8192;
  const opaqueReserved = hosted ? 16_384 : 0;
  const requiredTokens = 2 * inputEstimate + 1024 + outputLimit + opaqueReserved;
  if (!Number.isSafeInteger(requiredTokens) || requiredTokens < 1)
    throw new ConfigError("当前模型的最低请求预约无效，未派发任务");
  return { inputEstimate, outputLimit, opaqueReserved, requiredTokens };
}

/** The existing Task model loop; WorkerAnt retains execution and resource ownership. */
export async function runWorkerTask(
  deps: WorkerTaskDeps,
  taskId: string,
  card: Pick<TaskCard, "title" | "acceptance">,
  generation: number,
  options: WorkerTaskOptions,
  emitter: TurnEmitter,
): Promise<WorkerTaskResult> {
  const audited = options.persistHistory !== undefined;
  const history: NeutralMessage[] = options.history ?? [];
  const memoryEvidence = options.projectMemoryEvidence;
  if (
    !audited ||
    history.length > 0 ||
    options.initialHistory?.length ||
    options.initialUserContent !== undefined ||
    options.desktop !== undefined
  )
    memoryEvidence?.disqualify();
  let continuation: NativeSearchPayload | undefined;
  let privateUrgency: string | undefined;
  let outputProtection: McpOutputGuard | undefined;
  let unsubscribeOutput: (() => void) | undefined;
  let pendingBatch: PendingModelToolBatch | undefined;
  let privateContext:
    | {
        git: GitWorkspaceContext | undefined;
        memoryEnabled: boolean;
        memory: string | undefined;
        antibody: string;
      }
    | undefined;
  let reportedGitUnavailable = false;
  let pendingReportedGitModel = false;
  const completeReportedGitModel = (): void => {
    if (!pendingReportedGitModel) return;
    pendingReportedGitModel = false;
    try {
      emitter.emit("model/completed");
    } catch {
      // This optional display event cannot replace an already captured model result.
    }
  };
  try {
    if (audited) {
      history.push(...(options.initialHistory ?? []), { role: "user", content: card.title });
      if (options.scoutExecutionGuidance === true) {
        const guidance: NeutralMessage = { role: "system", content: SCOUT_EXECUTION_GUIDANCE };
        history.push(guidance);
        options.observations?.set(guidance, { kind: "scout-execution-guidance" });
      }
      await options.persistHistory?.();
    }
    deps.assertCurrent();
    const alias = await deps.resolveAlias();
    deps.assertCurrent();
    const bound = await deps.modelClient.bind(alias, deps.budgetOwner?.scope(taskId, "task"), {
      purpose: "subtask",
      taskId,
      rootTaskId: deps.rootTaskId,
    });
    deps.assertCurrent();
    const adapter = deps.modelClient.adapterFor(bound);
    if (bound.wire === "openai-chat-completions" && deps.observeOutputProjections !== undefined) {
      const guard = new McpOutputGuard([]);
      outputProtection = guard;
      unsubscribeOutput = deps.observeOutputProjections((projection) => guard.observe(projection));
    }
    const projectedSources = new WeakMap<NeutralMessage, NeutralMessage>();
    const context = new TaskContext({
      history,
      bound,
      modelClient: deps.modelClient,
      budgetOwner: deps.budgetOwner,
      taskId,
      rootTaskId: deps.rootTaskId,
      store: options.contextStore,
      signal: deps.signal,
      assertCurrent: deps.assertCurrent,
      emitter,
      project: (messages) => {
        const originals = new Set(history);
        return deps.projectSkillHistory(
          messages.map((message) => {
            const projected = projectAuditMessage(message);
            if (originals.has(message) && message.role === "assistant")
              projectedSources.set(projected, message);
            return projected;
          }),
        );
      },
    });
    const projectDoc = await discoverProjectDoc(
      deps.projectWorkspaceRoot ?? deps.workspaceRoot,
      await deps.modelClient.readProjectDocConfig(),
    );
    deps.assertCurrent();
    let delegationInputsClean =
      deps.hooksEnabled === false && projectDoc.files.length === 0 && !projectDoc.truncated;
    // DDD20 E：hunt 工具面对齐（搜索计划与 runMessage 同款，INVALID fail-fast）
    const searchPlan: SearchPlan =
      deps.caste === "scout"
        ? { mode: "none", reason: "侦察蚁仅使用本地只读工具" }
        : await deps.modelClient.resolveWebSearch(bound);
    deps.assertCurrent();
    let hadToolActivity = searchPlan.mode === "hosted";
    deps.tools.turnSearch =
      searchPlan.mode === "client-kimi" ? { bound, plan: searchPlan } : undefined;
    // DDD30 F：exec resume——携带既有历史续跑（新任务卡语义）；
    // 本轮 user 指令（=任务卡标题）入史，落盘/续跑才完整
    if (!audited) {
      history.push(...(options.initialHistory ?? []), { role: "user", content: card.title });
    }
    for (let turn = 1; turn <= deps.limits.maxTurns; turn += 1) {
      deps.assertCurrent();
      const receipt = stageMailboxDelivery(deps.mailbox, deps.mailboxPath, history);
      if (audited) {
        await options.persistHistory?.();
        deps.assertCurrent();
        await receipt?.(true);
      }
      deps.assertCurrent();
      const remaining = deps.limits.maxTurns - turn;
      const urgency =
        privateUrgency ?? (remaining <= 3 ? `只剩 ${remaining} 轮。立即输出最终回复。` : "");
      // 第三轮审查修复：hunt 路径技能消息（任务标题/验收文本里的 $skill 触发 L2；L1 索引常驻）
      const skillMessages = await deps.skillMessagesFor(`${card.title} ${card.acceptance}`);
      deps.assertCurrent();
      // The task loop uses the same fresh per-request Git collection as a session.
      let gitUnavailable = false;
      const gitContext =
        privateContext !== undefined
          ? privateContext.git
          : deps.caste === "scout"
            ? undefined
            : await deps.gitContext(() => {
                gitUnavailable = true;
              });
      deps.assertCurrent();
      const memoryEnabled = memoryReadingEnabled(deps.memory);
      if (privateContext !== undefined && privateContext.memoryEnabled !== memoryEnabled)
        throw new ConfigError("记忆权限已变化；工具执行事实保留，未自动重试。");
      const memorySection =
        privateContext !== undefined
          ? privateContext.memory
          : memoryEnabled
            ? await readObservedMemorySummary(deps.memory, deps.memoryWorkspaceRoot, memoryEvidence)
            : undefined;
      deps.assertCurrent();
      const hits =
        privateContext === undefined && memoryEnabled && deps.memory?.search !== undefined
          ? await searchWorkspaceMemory(
              deps.memory,
              card.title,
              deps.memoryWorkspaceRoot,
              4,
              "antibody",
              memoryEvidence?.observe,
            )
          : [];
      deps.assertCurrent();
      const antibodies = hits.filter((hit) => hit.card.type === "antibody").slice(0, 2);
      const antibodyNote =
        privateContext?.antibody ??
        (antibodies.length === 0
          ? ""
          : `\n\n相关历史教训（免疫抗体，注意避开）：\n${antibodies
              .map((hit) => `- ${hit.card.title.slice(0, 200)}：${hit.card.content.slice(0, 160)}`)
              .join("\n")}`);
      let declaration = await deps.toolSpecs(searchPlan);
      deps.assertCurrent();
      const mode = deps.getMode();
      const prepared = await context.prepare({
        bound,
        ...(gitContext === undefined ? {} : { gitContext }),
        castePrompt:
          deps.caste === "scout"
            ? getCasteConfig("scout").systemPrompt
            : [WORKER_PROMPT, deps.webFetchNotice].filter(Boolean).join("\n\n"),
        ...(deps.caste === "worker" ? { modePrompt: MODE_PROMPTS[mode] } : {}),
        urgency,
        writeDomain: deps.tools.writeDomainContext(taskId),
        tasks: [
          {
            role: "user",
            content: `任务：${card.title}\n验收：${card.acceptance}${memoryEnabled ? antibodyNote : ""}`,
          },
          ...(options.initialUserContent !== undefined
            ? [{ role: "user" as const, content: options.initialUserContent }]
            : []),
        ],
        extras: [
          { role: "system", content: projectDoc.content },
          ...(declaration.context === undefined || mode === "plan" ? [] : [declaration.context]),
          ...(memoryEnabled && memorySection !== undefined
            ? [{ role: "system" as const, content: memorySection }]
            : []),
          ...(deps.skillMessagesAreCurrent() ? skillMessages : []),
        ],
        tools: toolsForPermissionMode(declaration.tools, mode),
      });
      if (prepared.adopted) continuation = undefined;
      if (prepared.adopted || !prepared.historyComplete) memoryEvidence?.disqualify();
      const view = prepared.view;
      deps.observeSkillRequest(view.request.messages);
      declaration = adoptMcpRound(declaration, view.request.tools);
      if (bound.wire === "openai-chat-completions")
        outputProtection = mcpOutputGuard(
          bound,
          declaration,
          unsubscribeOutput === undefined ? (deps.outputProjections?.() ?? []) : [],
          view.request.tools,
          outputProtection,
          unsubscribeOutput === undefined ? deps.outputProjections : undefined,
        );
      const messages = await hydrateImageMessages(
        view.request.messages,
        taskId,
        deps.imageDirectory,
        {
          files: deps.imageFiles,
          scope: deps.imageScope,
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        },
      );
      deps.assertCurrent();
      const reportGitUnavailable = gitUnavailable && !reportedGitUnavailable;
      if (reportGitUnavailable) {
        emitter.emit("model/started", { gitContextUnavailable: true });
        pendingReportedGitModel = true;
        reportedGitUnavailable = true;
        deps.assertCurrent();
      }
      const hostedRequest =
        deps.caste === "worker" && hasWireHostedSearch(bound, view.request.tools);
      // An absent optional input in a later request does not unteach earlier responses.
      delegationInputsClean &&=
        !hostedRequest &&
        continuation === undefined &&
        gitContext === undefined &&
        declaration.context === undefined &&
        skillMessages.length === 0 &&
        history.filter((message) => message.role === "user").length === 1;
      if (hostedRequest || messages.some((message) => readAntMailProjection(message) !== undefined))
        memoryEvidence?.disqualify();
      if (options.projectMemoryRead === true && !delegationInputsClean)
        memoryEvidence?.disqualify();
      const originalRequest: ModelRequest = {
        ...view.request,
        messages,
        ...(deps.caste === "worker" && continuation !== undefined
          ? { nativeSearchContinuation: continuation }
          : {}),
      };
      const hostedAuthorization = hostedRequest
        ? await deps.tools.authorizeHostedSearch(
            bound,
            originalRequest,
            { kind: "task", id: taskId },
            taskId,
            generation,
          )
        : undefined;
      let physicalSends = 0;
      let partialRecorded = false;
      let dispatchMarkerRecorded = false;
      let replayed: TaskSearchSettlement[] = [];
      const markDispatchUnconfirmed = (source?: ZhipuSearchObservation): void => {
        if (
          !audited ||
          !hostedRequest ||
          physicalSends === 0 ||
          partialRecorded ||
          dispatchMarkerRecorded
        )
          return;
        const marker: NeutralMessage = {
          role: "system",
          content: "联网模型请求可能已发送，远端搜索状态未确认。",
        };
        if (source !== undefined) {
          try {
            attachZhipuSearchObservation(marker, withheldZhipuSearchObservation(source));
          } catch {
            // The existing host dispatch marker remains even if source metadata is invalid.
          }
        }
        history.push(marker);
        options.observations?.set(marker, { kind: "hosted-search-dispatch-unconfirmed" });
        dispatchMarkerRecorded = true;
      };
      const recordSettlements = (
        observation: WorkerTaskObservation,
        partial: Pick<Awaited<ReturnType<typeof adapter.complete>>, "searchCalls" | "nativeSearch">,
      ): void => {
        const native = partial.nativeSearch;
        if (
          physicalSends !== 1 ||
          bound.wire !== "anthropic-messages" ||
          native?.wire !== bound.wire
        )
          return;
        const links: TaskSearchSettlement[] = [];
        for (const candidate of replayed) {
          const previous = candidate.source.searchCalls?.filter(
            (call) => call.wire === native.wire && call.callId === candidate.callId,
          );
          const current = partial.searchCalls?.filter(
            (call) => call.wire === native.wire && call.callId === candidate.callId,
          );
          const results = native.blocks.filter(
            (block) =>
              block.type === "web_search_tool_result" && block.tool_use_id === candidate.callId,
          );
          if (
            previous?.length !== 1 ||
            previous[0]?.status === "completed" ||
            previous[0]?.status === "failed" ||
            current?.length !== 1 ||
            (current[0]?.status !== "completed" && current[0]?.status !== "failed") ||
            results.length !== 1 ||
            native.blocks.some(
              (block) => block.type === "server_tool_use" && block.id === candidate.callId,
            ) ||
            !legalAnthropicContent(results, undefined, new Map([[candidate.callId, true]]))
          )
            continue;
          links.push(candidate);
        }
        recordTaskSearchSettlements(observation, links);
      };
      const onNativeSearchFailure: NonNullable<ModelRequest["onNativeSearchFailure"]> = (
        partial,
      ) => {
        const safePartial =
          outputProtection?.active && partial.zhipuSearchObservation !== undefined
            ? {
                ...partial,
                zhipuSearchObservation: withheldZhipuSearchObservation(
                  partial.zhipuSearchObservation,
                ),
              }
            : partial;
        registerMcpCalls(safePartial.toolCalls, declaration);
        if (!audited) recordFailedModelStep(safePartial, history, "原生搜索响应未成功结束。");
        else {
          if (
            safePartial.zhipuSearchObservation !== undefined &&
            safePartial.text.length === 0 &&
            safePartial.toolCalls.length === 0 &&
            (safePartial.searchCalls?.length ?? 0) === 0 &&
            safePartial.nativeSearch === undefined
          ) {
            recordFailedModelStep(safePartial, history, "原生搜索响应未成功结束。");
            const marker = history.at(-1);
            if (marker?.role === "system") {
              options.observations?.set(marker, { kind: "hosted-search-dispatch-unconfirmed" });
              partialRecorded = true;
            }
            return;
          }
          appendModelStep(safePartial, history);
          const message = history.at(-1);
          if (message !== undefined) {
            const observation: WorkerTaskObservation = {
              kind: "model-partial",
              ...(hostedRequest && physicalSends > 0 ? { hostedDispatchUnconfirmed: true } : {}),
            };
            recordSettlements(observation, safePartial);
            options.observations?.set(message, observation);
            partialRecorded = true;
          }
          const beforePairing = history.length;
          recordFailedModelStep(safePartial, history, "原生搜索响应未成功结束。", false);
          if (message?.role === "assistant") {
            for (const paired of history.slice(beforePairing)) {
              if (paired.role !== "tool") continue;
              const calls = safePartial.toolCalls.filter(
                (call) => call.callId === paired.toolCallId && call.name === paired.name,
              );
              if (calls.length !== 1) continue;
              const observation: WorkerTaskObservation = {
                kind: "tool-not-dispatched",
                callId: paired.toolCallId,
                name: paired.name,
              };
              recordTaskUnsentTool(observation, {
                source: message,
                callId: paired.toolCallId,
                name: paired.name,
              });
              options.observations?.set(paired, observation);
            }
          }
        }
      };
      const request: ModelRequest = {
        ...originalRequest,
        ...(hostedAuthorization === undefined ? {} : { tools: hostedAuthorization.tools }),
        assertBeforeSend: () => {
          deps.assertCurrent();
          if (memoryEnabled && !memoryReadingEnabled(deps.memory))
            throw new ConfigError("记忆读取已关闭；未发送该模型请求，原工具结果保留。");
          hostedAuthorization?.assertBeforeSend();
        },
        onImagesPrepared: desktopImagesPrepared(
          history,
          view.request.messages,
          messages,
          bound.model,
        ),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(hostedRequest
          ? {
              onPhysicalSend: () => {
                physicalSends += 1;
              },
              onHostedSearchReplay: (entries) => {
                replayed = entries.flatMap(({ message, callId }) => {
                  const source = projectedSources.get(message);
                  return source?.role === "assistant" && history.includes(source)
                    ? [{ source, callId }]
                    : [];
                });
              },
            }
          : {}),
        onNativeSearchFailure,
      };
      const streamSearch =
        deps.caste === "worker" &&
        request.tools?.some(
          (tool) =>
            "type" in tool &&
            tool.type === "web_search" &&
            ((bound.wire === "openai-responses" && tool.vendor === "openai") ||
              (bound.wire === "anthropic-messages" && tool.vendor === "anthropic")),
        ) === true;
      let result: Awaited<ReturnType<typeof adapter.complete>>;
      try {
        result = streamSearch
          ? await collectStream(
              adapter.stream(bound, { ...request, maxStreamBytes: 32 * 1024 * 1024 }),
              emitter,
              bound.model,
              undefined,
              (call) => registerMcpCalls([call], declaration),
              undefined,
              {
                wire:
                  bound.wire === "anthropic-messages" ? "anthropic-messages" : "openai-responses",
                assertCurrent: deps.assertCurrent,
                onPartialFailure: onNativeSearchFailure,
              },
            )
          : await adapter.complete(bound, request);
      } catch (error) {
        markDispatchUnconfirmed();
        if (outputProtection?.active && error instanceof ModelFailure && !deps.signal?.aborted)
          throw safeMcpModelFailure(error, outputProtection.wasEmitted);
        if (
          outputProtection?.active &&
          !deps.signal?.aborted &&
          !(error instanceof BusStorageError)
        )
          throw new ModelFailure(
            "TRANSPORT",
            outputProtection.wasEmitted
              ? MCP_OUTPUT_EXPOSED_FAILURE
              : "模型响应未能安全完成；本次新本地工具未派发。",
          );
        throw error;
      }
      try {
        registerMcpCalls(result.toolCalls, declaration);
      } catch (error) {
        markDispatchUnconfirmed(result.zhipuSearchObservation);
        throw error;
      }
      outputProtection?.recordDelta(result.text);
      if (result.reasoning !== undefined) outputProtection?.recordDelta(result.reasoning);
      if (result.chatReasoning !== undefined)
        outputProtection?.recordDelta(result.chatReasoning.content);
      const assertOutputSafe = (): void => {
        if (outputProtection?.active) outputProtection.assertSafe(result);
      };
      const notePendingBatch = (): void => {
        const source = history.at(-1);
        if (
          source?.role === "assistant" &&
          source.toolCalls === result.toolCalls &&
          result.toolCalls.length > 0
        )
          pendingBatch = { source, calls: result.toolCalls, next: 0, started: false };
      };
      if (outputProtection?.active) {
        try {
          outputProtection.assertSafe(result);
        } catch (error) {
          markDispatchUnconfirmed(result.zhipuSearchObservation);
          history.push({
            role: "system",
            content: `本轮未完成：${error instanceof McpOutputFailure ? error.message : MCP_OUTPUT_FAILURE}`,
          });
          await options.persistHistory?.();
          throw error;
        }
      }
      assertOutputSafe();
      try {
        context.observe(result, prepared.historyComplete);
        assertOutputSafe();
      } catch (error) {
        markDispatchUnconfirmed(result.zhipuSearchObservation);
        throw error;
      }
      const spawn = result.toolCalls.length === 1 ? result.toolCalls[0] : undefined;
      const delegationScope =
        delegationInputsClean &&
        taskId === deps.rootTaskId &&
        audited &&
        spawn?.name === "spawn_ant" &&
        result.finishReason === "tool_use" &&
        result.nativeSearch === undefined &&
        result.zhipuSearchObservation === undefined &&
        !result.searchCalls?.length
          ? memoryEvidence?.confirmedScope()
          : undefined;
      if (audited) {
        assertOutputSafe();
        if (
          result.nativeSearch !== undefined ||
          result.zhipuSearchObservation !== undefined ||
          result.searchCalls?.length ||
          result.toolCalls.some(
            (call) =>
              !isMemoryReadTool(call.name) &&
              !(options.projectMemoryRead === true && call.name === "read_file"),
          )
        )
          memoryEvidence?.disqualify();
        try {
          appendModelStep(result, history);
          notePendingBatch();
        } catch (error) {
          markDispatchUnconfirmed(result.zhipuSearchObservation);
          throw error;
        }
        const message = history.at(-1);
        if (message !== undefined) {
          const observation: WorkerTaskObservation = {
            kind: "model-result",
            finishReason: result.finishReason,
            usage: { ...result.usage },
            model: result.model,
            ...(result.reasoning === undefined ? {} : { reasoning: result.reasoning }),
            ...(result.reportedModel === undefined ? {} : { reportedModel: result.reportedModel }),
            ...(hostedRequest && physicalSends > 1 ? { hostedDispatchUnconfirmed: true } : {}),
          };
          recordSettlements(observation, result);
          options.observations?.set(message, observation);
          if (
            result.finishReason === "stop" &&
            result.toolCalls.length === 0 &&
            result.text.trim().length > 0
          ) {
            memoryEvidence?.finish(message);
            options.confirmProjectMemory?.(message);
          }
        }
        outputProtection?.markEmitted();
        await options.persistHistory?.();
        assertOutputSafe();
      }
      const roleFailure = scoutSearchFailure(deps.caste, result, history, audited);
      if (roleFailure !== undefined) {
        await options.persistHistory?.();
        throw roleFailure;
      }
      try {
        deps.assertCurrent();
      } catch (error) {
        if (!audited && (continuation !== undefined || result.finishReason === "pause"))
          recordFailedModelStep(result, history, "暂停续接时执行权已失效或本轮已取消。");
        throw error;
      }
      if (audited && hasMcpNativeRedactionConflict(result)) {
        recordFailedModelStep(result, history, MCP_NATIVE_REDACTION_FAILURE, false);
        await options.persistHistory?.();
      }
      assertModelStep(result, history, true, deps.caste === "worker", !audited);
      if (audited) {
        await deps.mailbox?.confirmSubmitted(deps.mailboxPath, messages, { taskId, generation });
        assertOutputSafe();
        deps.assertCurrent();
      }
      if (result.finishReason === "pause" && remaining === 0) {
        const reason = `超过最大模型轮次 ${deps.limits.maxTurns}，暂停续接未完成。`;
        if (!audited) recordFailedModelStep(result, history, reason);
        else {
          history.push({ role: "system", content: `本轮未完成：${reason}` });
          await options.persistHistory?.();
        }
        completeReportedGitModel();
        return { kind: "exhausted", reason, history, hadToolActivity: true };
      }
      deps.assertCurrent();
      if (!audited) await receipt?.();
      assertOutputSafe();
      deps.depositSkillTrail(taskId, generation);
      const captured = audited || continuation !== undefined || result.finishReason === "pause";
      if (captured && !audited) {
        appendModelStep(result, history);
        notePendingBatch();
      }
      if (deps.caste === "worker" && result.finishReason === "pause")
        continuation = JSON.parse(JSON.stringify(result.nativeSearch)) as NativeSearchPayload;
      if (result.toolCalls.length > 0 || (result.searchCalls?.length ?? 0) > 0)
        hadToolActivity = true;
      if (
        privateUrgency === undefined &&
        (hasPrivateToolTurn(result.toolCalls) ||
          (result.finishReason === "pause" &&
            result.nativeSearch !== undefined &&
            hasPrivateNativeTurn(result.nativeSearch)))
      ) {
        privateUrgency = urgency;
        privateContext = {
          git: gitContext === undefined ? undefined : { ...gitContext },
          memoryEnabled,
          memory: memorySection,
          antibody: antibodyNote,
        };
      }
      if (result.toolCalls.length > 0) {
        assertOutputSafe();
        continuation = undefined;
        if (!captured) {
          appendModelStep(result, history);
          notePendingBatch();
        }
        completeReportedGitModel();
        for (const [callIndex, call] of result.toolCalls.entries()) {
          if (pendingBatch !== undefined) pendingBatch.next = callIndex;
          deps.assertCurrent();
          assertOutputSafe();
          const planSource = options.persistHistory ? planSourceFor(call, history) : undefined;
          let acquired = false;
          let acquiredMessage: Extract<NeutralMessage, { role: "tool" }> | undefined;
          const mcpSelection = declaration.selections.get(call.name);
          const mcpProjection = declaration.projections.get(call.name);
          const capture: TaskToolCapture | undefined =
            !audited &&
            !call.name.startsWith("mcp__") &&
            !isDesktopTool(call.name) &&
            !isSkillTool(call.name) &&
            !isSkillPackageTool(call.name) &&
            !["write_file", "edit_file", "apply_patch"].includes(call.name) &&
            planSource === undefined
              ? undefined
              : {
                  durable: options.persistHistory !== undefined,
                  invocation: { callId: call.callId, turnId: emitter.turnId },
                  ...(options.projectMemoryRead === true &&
                  deps.hooksEnabled === false &&
                  call.name === "read_file"
                    ? { projectMemoryRead: true }
                    : {}),
                  ...(call === spawn &&
                  delegationScope !== undefined &&
                  options.execution !== undefined
                    ? {
                        projectMemoryDelegation: captureProjectMemoryDelegation(
                          delegationScope,
                          call,
                          options.execution,
                        ),
                      }
                    : {}),
                  ...(planSource === undefined ? {} : { planSource }),
                  ...(mcpSelection === undefined ? {} : { mcpSelection }),
                  ...(mcpProjection === undefined ? {} : { mcpProjection }),
                  ...(call.name.startsWith("mcp__") ? { mcpCallId: call.callId } : {}),
                  capture: (output) => {
                    if (acquired) return;
                    if (
                      options.projectMemoryRead === true &&
                      call.name === "read_file" &&
                      output.projectMemoryRead === undefined
                    )
                      memoryEvidence?.disqualify();
                    const message: Extract<NeutralMessage, { role: "tool" }> = {
                      role: "tool",
                      toolCallId: call.callId,
                      name: call.name,
                      content: output.output,
                    };
                    if (output.mcpAudit !== undefined) attachMcpAudit(message, output.mcpAudit);
                    if (output.desktopReceipt !== undefined)
                      attachDesktopReceipt(message, output.desktopReceipt);
                    if (planSource !== undefined) {
                      messageOfEnvelope({
                        id: planSource.recordId,
                        createdAt: planSource.createdAt,
                        source: "tool",
                        message,
                      });
                      if (output.planFact !== undefined)
                        attachPlanFact(message, output.planFact, planSource);
                    }
                    history.push(message);
                    const version = output.version;
                    options.observations?.set(message, {
                      kind: "tool-result",
                      ...(output.mcpAudit === undefined
                        ? {}
                        : {
                            mcp: {
                              actionId: output.mcpAudit.actionId,
                              outcome: output.mcpAudit.outcome,
                              ...(output.mcpAudit.requestId === undefined
                                ? {}
                                : { requestId: output.mcpAudit.requestId }),
                              ...(output.mcpAudit.projectionUnconfirmed === undefined
                                ? {}
                                : { projectionUnconfirmed: output.mcpAudit.projectionUnconfirmed }),
                            },
                          }),
                      ...(output.isError === undefined ? {} : { isError: output.isError }),
                      ...(output.mtimeMs === undefined ? {} : { mtimeMs: output.mtimeMs }),
                      ...(output.doubt === undefined ? {} : { doubt: output.doubt }),
                      ...(output.projectMemoryRead === undefined
                        ? {}
                        : {
                            projectMemoryRead: {
                              ...output.projectMemoryRead,
                              version: 1,
                              argumentsSHA256: createHash("sha256")
                                .update(call.arguments)
                                .digest("hex"),
                              outputSHA256: createHash("sha256")
                                .update(output.output)
                                .digest("hex"),
                            },
                          }),
                      ...(version === undefined
                        ? {}
                        : {
                            version: {
                              dev: String(version.dev),
                              ino: String(version.ino),
                              size: String(version.size),
                              mtimeNs: String(version.mtimeNs),
                              ctimeNs: String(version.ctimeNs),
                              bytes: version.bytes,
                              digest: version.digest,
                            },
                          }),
                      ...(output.readFailure === undefined
                        ? {}
                        : {
                            readFailure: {
                              kind: output.readFailure.kind,
                              cause: String(output.readFailure.cause),
                            },
                          }),
                    });
                    acquiredMessage = message;
                    acquired = true;
                  },
                  captureHook: (content) => {
                    history.push(
                      createPostToolHook(
                        call,
                        content,
                        history.at(-1) === acquiredMessage ? acquiredMessage : undefined,
                      ),
                    );
                  },
                  persist: async () => {
                    if (acquiredMessage !== undefined) {
                      await storeMcpImageRefs(acquiredMessage, taskId, deps.imageDirectory, {
                        files: deps.imageFiles,
                        scope: deps.imageScope,
                        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                      });
                      await storeDesktopImageRefs(acquiredMessage, taskId, deps.imageDirectory, {
                        files: deps.imageFiles,
                        scope: deps.imageScope,
                        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                      });
                    }
                    await options.persistHistory?.();
                  },
                };
          await runToolStep(
            call,
            history,
            () => {
              assertOutputSafe();
              if (pendingBatch !== undefined) pendingBatch.next = callIndex + 1;
              return deps.executeTool(call.name, call.arguments, taskId, generation, capture);
            },
            () => deps.assertCurrent(),
            emitter,
            capture,
          );
          assertOutputSafe();
        }
        pendingBatch = undefined;
        continue;
      }
      assertOutputSafe();
      if (!captured) appendModelStep(result, history);
      completeReportedGitModel();
      assertOutputSafe();
      if (result.finishReason === "pause") continue;
      privateUrgency = undefined;
      privateContext = undefined;
      if (deps.mailboxPath !== undefined && deps.mailbox?.hasTrigger(deps.mailboxPath)) continue;
      return { kind: "answer", reply: result.text, history, hadToolActivity };
    }
    return {
      kind: "exhausted",
      reason: `超过最大轮次 ${deps.limits.maxTurns}`,
      history,
      hadToolActivity,
    };
  } catch (error) {
    if (error instanceof McpOutputFailure) {
      await recordTaskOutputFailure(error, pendingBatch, outputProtection, history, options);
    }
    if (continuation !== undefined) {
      const last = history.at(-1);
      if (last?.role !== "system" || !last.content.startsWith("本轮未完成："))
        history.push({
          role: "system",
          content: "本轮未完成：暂停续接的后续模型步失败。",
        });
    }
    const publication =
      error instanceof FilePublicationUnconfirmed
        ? error
        : error instanceof BusStorageError &&
            error.cause instanceof AggregateError &&
            (error.cause.cause instanceof FilePublicationUnconfirmed ||
              error.cause.cause instanceof FileStorageFailureNotice)
          ? error.cause.cause
          : undefined;
    if (publication !== undefined) {
      try {
        emitter.emit("turn/failed", { error: publication.message });
      } catch {
        // Keep the original publication and storage failures if the observer also fails.
      }
    } else if (pendingReportedGitModel) {
      try {
        emitter.emit("turn/failed", { error: "本轮未完成；任务当前状态请查询。" });
      } catch {
        // Preserve the original task failure when the display observer also fails.
      }
    }
    throw error;
  } finally {
    unsubscribeOutput?.();
    outputProtection?.close();
    releaseModelSteps(history);
  }
}
