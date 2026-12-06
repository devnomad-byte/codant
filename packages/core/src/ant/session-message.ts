import { ConfigError } from "../model/types.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { NeutralMessage } from "../model/types.js";
import type { SessionEntry, SessionManagerDeps, SessionSendOptions } from "./session-types.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { PermissionMode } from "./permission.js";
import type { SessionSubmission } from "../bus/session-submission.js";
import type { WorkerMessageInput, WorkerMessageResult } from "./worker-types.js";
import type { DesktopTurnTools } from "../desktop/turn.js";
import { appendSessionHistory } from "./history-manager.js";
import { sessionsDir } from "./session-history.js";
import { MICROCOMPACT_RATIO } from "./context-budget.js";
import { storeUserImageMessage } from "./image-history.js";
import type { ImageFiles } from "./image-files.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { SessionFileReadContext } from "./session-file-reader.js";
import type { SessionCompaction } from "./session-compaction.js";
import { antMailTask, hasAntMailData } from "../context/ant-mail-context.js";
import { parallelSessionTask } from "../context/parallel-session-task.js";
import { isNonInitialUserMessage } from "../context/session-guidance-schema.js";
import { beginSessionInitialization } from "./session-init-owner.js";
import type { SessionInitOwner } from "./session-init-owner.js";
import type { SessionGuidanceChannel } from "./session-guidance.js";
import { currentSessionGuidanceText } from "./session-guidance-history.js";
import { getSessionModelTarget } from "./session-model-selection.js";
import { markSessionHistoryCompleted, sessionHistoryIdentity } from "./session-history-identity.js";
import { ProjectMemoryEvidence } from "../memory/project-evidence.js";
import type { SessionEvent, TurnEventSink } from "./events.js";
import { TurnInterrupted } from "./interrupt.js";

export type SessionMessageInput = [
  sessionId: string,
  text: string,
  options: SessionSendOptions,
  entry: SessionEntry,
  execution: ExecutionLease,
  mailboxOnly?: boolean,
  parallelSubmission?: SessionSubmission,
  acceptedSubmission?: SessionSubmission,
];
interface SessionMessageHost {
  readonly deps: Pick<SessionManagerDeps, "bus" | "registry" | "createSink" | "getMode">;
  readonly compaction: SessionCompaction;
  readonly shutdown: AbortSignal;
  readonly imageFiles: ImageFiles;
  readonly toolReads: ToolReadOwner | undefined;
  readonly captureTask: SessionTurnSupervisor["captureTask"];
  readonly executionMode: (entry: SessionEntry, execution: ExecutionLease) => PermissionMode;
  readonly guidance: (
    entry: SessionEntry,
    execution: ExecutionLease,
  ) => SessionGuidanceChannel | undefined;
  readonly recordUserFiles: (
    entry: SessionEntry,
    user: Extract<NeutralMessage, { role: "user" }>,
    directory: string,
    context: SessionFileReadContext,
  ) => Promise<string>;
  readonly rethrowStorageFailure: (error: unknown) => undefined;
}

/** Original Supervisor producer and history owner; host init constraints wrap its real worker. */
export async function runSessionMessage(
  host: SessionMessageHost,
  ...args: SessionMessageInput
): Promise<string> {
  const [
    sessionId,
    text,
    options,
    entry,
    execution,
    mailboxOnly = false,
    parallelSubmission,
    acceptedSubmission,
  ] = args;
  execution.assertCurrent();
  const original =
    options.operation === undefined && options.desktop === undefined
      ? undefined
      : host.captureTask(execution.taskId);
  let desktop: DesktopTurnTools | undefined;
  let turnFailure: unknown;
  let init: SessionInitOwner | undefined;
  let initCompletion:
    { event: SessionEvent; sink: TurnEventSink; session: SessionEntry["session"] } | undefined;
  if (options.operation !== undefined) {
    if (
      mailboxOnly ||
      original === undefined ||
      acceptedSubmission?.kind !== "message" ||
      host.deps.getMode?.() === "plan" ||
      host.executionMode(entry, execution) === "plan"
    )
      throw new ConfigError("初始化缺原普通会话执行 owner 或处于计划模式，未派模型");
    init = beginSessionInitialization(
      entry,
      execution,
      host.deps.bus,
      acceptedSubmission,
      original.assertSourceCurrent,
    );
  }
  const auditInit = (stage: string): void => {
    if (init === undefined) return;
    host.deps.bus.appendEvidence(
      execution.taskId,
      JSON.stringify({
        source: "session-init",
        version: 1,
        stage,
        sessionId,
        submissionId: entry.session.submissionId,
        taskId: execution.taskId,
        target: init.target,
        published: init.published,
        created: init.created,
      }),
    );
  };
  auditInit("started");
  await host.compaction.finishPendingPost(entry);
  execution.assertCurrent();
  entry.session.lastActivity = Date.now();
  entry.selectionActivityAt = Math.max(entry.selectionActivityAt ?? 0, entry.session.lastActivity);
  const incoming = options.images?.length
    ? [
        { type: "text" as const, text },
        ...options.images.map((image) => ({ type: "image" as const, ...image })),
      ]
    : text;
  const user = await storeUserImageMessage(
    {
      role: "user",
      content: incoming,
      ...(options.files === undefined ? {} : { files: options.files }),
    },
    sessionId,
    entry.session.historyDirectory ?? sessionsDir(),
    { files: host.imageFiles, scope: entry.scout, signal: execution.signal },
  );
  execution.assertCurrent();
  let recordedUserRecordId: string | undefined;
  if (options.files !== undefined) {
    const turn = host.captureTask(execution.taskId);
    if (mailboxOnly || turn === undefined || host.toolReads === undefined)
      throw new ConfigError("文件读取缺原宿主归属，未保存，未派模型");
    recordedUserRecordId = await host.recordUserFiles(
      entry,
      user,
      entry.session.historyDirectory ?? sessionsDir(),
      { turn, execution, readOwner: host.toolReads, scope: entry.scout },
    );
  }
  // DDD17：轮次忙闲上报（面板"当前动作"）；DDD20 A：轮起状态复位+中断信号
  if (entry.antId !== undefined) {
    host.deps.registry?.setStatus(entry.antId, "running");
    execution.assertCurrent();
    host.deps.registry?.setDetail(entry.antId, "思考中");
  }
  try {
    execution.assertCurrent();
    let compactAttempted = false;
    const guidance = init === undefined ? host.guidance(entry, execution) : undefined;
    if (
      options.desktop !== undefined &&
      init === undefined &&
      !mailboxOnly &&
      parallelSubmission === undefined &&
      entry.session.executionOrigin !== "exec"
    ) {
      const submission = acceptedSubmission;
      if (
        original === undefined ||
        submission?.kind !== "message" ||
        entry.scout.supportsDesktop !== true
      )
        throw new ConfigError("当前会话缺原宿主工具执行路径，未转移授权。");
      const scout = entry.scout;
      const context = Object.freeze({
        sessionId,
        submissionId: submission.submissionId,
        taskId: execution.taskId,
        agentId: scout.id,
        generation: execution.generation,
        execution,
        assertCurrent: () => {
          original.assertSourceCurrent();
          if (
            entry.execution !== execution ||
            entry.scout !== scout ||
            entry.session.id !== sessionId ||
            entry.session.submissionId !== submission.submissionId
          )
            throw new ConfigError("宿主能力不属于原主任务执行对象。");
          execution.assertCurrent();
        },
      });
      context.assertCurrent();
      desktop = options.desktop(context);
    }
    const modelTarget = getSessionModelTarget(entry);
    const originalSink = host.deps.createSink?.(sessionId);
    const originalSession = entry.session;
    const originalSubmissionId = originalSession.submissionId;
    const sink: TurnEventSink | undefined =
      originalSink === undefined
        ? undefined
        : {
            emit: (event) => {
              if (
                event.type === "turn/started" &&
                !mailboxOnly &&
                options.operation === undefined &&
                originalSession.executionOrigin !== "exec" &&
                originalSession.ephemeral !== true &&
                event.sessionId === sessionId &&
                entry.session === originalSession &&
                entry.execution === execution &&
                originalSession.taskId === execution.taskId &&
                originalSession.submissionId === originalSubmissionId
              ) {
                try {
                  originalSink.inputStarted?.({
                    sessionOwner: originalSession,
                    sessionId,
                    taskId: execution.taskId,
                    turnId: event.turnId,
                    generation: execution.generation,
                    ...(originalSubmissionId === undefined
                      ? {}
                      : { submissionId: originalSubmissionId }),
                    imageCount: options.images?.length ?? 0,
                    fileCount: options.files?.length ?? 0,
                    text,
                  });
                } catch {
                  // Observing the input cannot cancel or change the original task.
                }
              }
              if (event.type === "turn/completed" && event.sessionId === sessionId) {
                if (init !== undefined) {
                  initCompletion = { event, sink: originalSink, session: originalSession };
                  return;
                }
                originalSink.emit(event);
                markSessionHistoryCompleted(entry, execution);
                return;
              }
              if (
                (event.type === "turn/failed" || event.type === "turn/interrupted") &&
                initCompletion?.event.turnId === event.turnId &&
                initCompletion.event.sessionId === event.sessionId
              ) {
                const seq = initCompletion.event.seq;
                initCompletion = undefined;
                originalSink.emit({ ...event, seq });
                return;
              }
              originalSink.emit(event);
            },
            ...(originalSink.preflight === undefined
              ? {}
              : { preflight: (event) => originalSink.preflight?.(event) }),
          };
    const projectMemoryEvidence =
      !mailboxOnly &&
      parallelSubmission === undefined &&
      options.operation === undefined &&
      options.desktop === undefined &&
      entry.session.executionOrigin !== "exec"
        ? ProjectMemoryEvidence.begin(entry.session.workspaceRoot)
        : undefined;
    const input: WorkerMessageInput = {
      sessionId,
      taskId: execution.taskId,
      generation: entry.session.generation as number,
      ...(projectMemoryEvidence === undefined ? {} : { projectMemoryEvidence }),
      execution,
      ...(desktop === undefined ? {} : { desktop }),
      ...(entry.session.boundModel === undefined ? {} : { boundModel: entry.session.boundModel }),
      ...(modelTarget === undefined ? {} : { modelTarget }),
      signal: execution.signal,
      text,
      content: user.content,
      ...(recordedUserRecordId === undefined ? {} : { recordedUserRecordId }),
      ...(user.contentParts === undefined ? {} : { contentParts: user.contentParts }),
      projectDoc: entry.session.projectDoc,
      history: entry.session.history,
      ...(guidance === undefined ? {} : { guidance }),
      currentInstruction: () =>
        currentSessionGuidanceText(entry, execution.taskId, execution.generation) ?? text,
      ...(mailboxOnly
        ? {
            mailboxOnly: true as const,
            tasks: [antMailTask(host.deps.bus.taskGet(execution.taskId).task)],
          }
        : {}),
      ...(parallelSubmission === undefined
        ? {}
        : {
            tasks: [parallelSessionTask(execution.taskId, parallelSubmission.submissionId)],
          }),
      ...(entry.session.executionOrigin !== "exec"
        ? {}
        : {
            captureResult: (result: WorkerMessageResult, completed = true): void => {
              if (
                entry.execution !== execution ||
                entry.session.taskId !== input.taskId ||
                entry.session.generation !== input.generation
              )
                throw new ConfigError("已取得回答的原执行owner不符，未覆盖其它会话结果。");
              entry.headlessResult = {
                taskId: input.taskId,
                agentId: entry.scout.id,
                generation: input.generation,
                reply: result.reply,
                ...(acceptedSubmission?.kind === "message" &&
                acceptedSubmission.sessionId === sessionId &&
                acceptedSubmission.submissionId === entry.session.submissionId
                  ? {
                      reviewInput: Object.freeze({
                        sessionId,
                        submissionId: acceptedSubmission.submissionId,
                        text,
                      }),
                    }
                  : {}),
                answerCompleted: completed && result.reply.trim().length > 0,
                taskValidation: "unverified",
              };
            },
          }),
      persistMailbox: async () => {
        execution.assertCurrent();
        await appendSessionHistory(
          entry.session.historyDirectory ?? sessionsDir(),
          sessionId,
          entry,
          execution.signal,
        );
        execution.assertCurrent();
      },
      prepareContext: async (contextWindow, budget, boundModel) => {
        try {
          execution.assertCurrent();
          entry.session.contextWindow = contextWindow;
          // Request usage describes the projected request, not the whole current view.
          entry.session.lastUsageMessageCount = -1;
          const pressure = host.compaction.contextBreakdown(sessionId);
          // Make the original session discoverable even if its first model reply never returns.
          const persisted = entry.persistedMessages;
          const firstUserPending =
            entry.createdAsNewChat === true &&
            !mailboxOnly &&
            entry.session.history.findIndex(
              (message, index) =>
                message.role === "user" &&
                // Pending user text still needs storage even if it looks like mailbox JSON.
                (index >= persisted ||
                  (!hasAntMailData(message) && !isNonInitialUserMessage(message))),
            ) >= persisted;
          if (
            firstUserPending ||
            (pressure !== undefined &&
              pressure.usedTokens / Math.max(1, contextWindow) >= MICROCOMPACT_RATIO)
          ) {
            await appendSessionHistory(
              entry.session.historyDirectory ?? sessionsDir(),
              sessionId,
              entry,
              execution.signal,
            );
            execution.assertCurrent();
          }
          const managed = await host.compaction.manageBeforeModelStep(
            sessionId,
            contextWindow,
            !compactAttempted,
            budget,
            boundModel,
          );
          compactAttempted ||= managed.compactAttempted;
          if (managed.compactAttempted || managed.note !== undefined)
            projectMemoryEvidence?.disqualify();
          execution.assertCurrent();
          if (managed.note !== undefined)
            entry.session.history.push({ role: "system", content: `（${managed.note}）` });
          return entry.session.history;
        } finally {
          // Even a cancelled preparation may already have replaced the owner's view.
          input.history = entry.session.history;
        }
      },
      ...(sink === undefined ? {} : { sink }),
    };
    const turn = await entry.scout.runMessage(input);
    execution.assertCurrent();
    const terminal = entry.session.history.at(-1);
    if (
      projectMemoryEvidence !== undefined &&
      terminal?.role === "assistant" &&
      entry.persistedMessages < entry.session.history.length
    ) {
      const identity = sessionHistoryIdentity(entry, terminal);
      if (identity?.taskId === execution.taskId && identity.generation === execution.generation)
        projectMemoryEvidence.confirm(terminal, identity);
    }
    entry.session.lastActivity = Date.now();
    entry.selectionActivityAt = Math.max(
      entry.selectionActivityAt ?? 0,
      entry.session.lastActivity,
    );
    if (turn.usage !== undefined) {
      entry.session.lastUsage = turn.usage;
      entry.session.lastUsageMessageCount =
        turn.usageHistoryComplete === true ? entry.session.history.length : -1;
    }
    // 每条消息后增量追加持久化（DDD19：先落盘再返回——append 语义的持久化保证）
    await appendSessionHistory(
      entry.session.historyDirectory ?? sessionsDir(),
      sessionId,
      entry,
      host.shutdown,
    );
    execution.assertCurrent();
    auditInit("finished");
    if (init !== undefined && !init.created)
      throw new ConfigError(
        init.published
          ? "AGENTS.md 已发布但原创建或资源收尾未确认；回答已保存，初始化未报成功。"
          : "本轮没有确认创建 AGENTS.md；模型回答已保存，初始化未报成功。",
      );
    if (init !== undefined && !turn.reply.trim())
      throw new ConfigError(
        "AGENTS.md 已确认创建，但模型回答为空；原文件和历史保留，本轮回答未确认。",
      );
    if (init === undefined) return turn.reply;
    init.assertCurrent();
    const reply = "已生成 AGENTS.md（原文件创建与关闭已确认）。\n\n" + turn.reply;
    const completion = initCompletion;
    initCompletion = undefined;
    if (completion !== undefined) {
      completion.sink.emit({ ...completion.event, reply });
      markSessionHistoryCompleted(entry, execution);
    }
    return reply;
  } catch (error) {
    turnFailure = error;
    host.rethrowStorageFailure(error);
    try {
      auditInit("failed");
    } catch (storage) {
      throw new AggregateError([error, storage], "初始化原结果与审计保存均失败", { cause: error });
    }
    if (
      initCompletion !== undefined &&
      entry.execution === execution &&
      entry.session === initCompletion.session
    ) {
      const { event, sink } = initCompletion;
      const turnSignal = entry.turnController?.signal;
      const interrupted =
        error instanceof TurnInterrupted ||
        (turnSignal?.aborted === true &&
          (error === turnSignal.reason || (error instanceof Error && error.name === "AbortError")));
      try {
        sink.emit({
          sessionId: event.sessionId,
          turnId: event.turnId,
          seq: event.seq,
          at: event.at,
          type: interrupted ? "turn/interrupted" : "turn/failed",
          ...(event.antId === undefined ? {} : { antId: event.antId }),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
          error: interrupted ? "初始化已中断。" : "初始化未确认完成。请查看原会话和项目文件。",
        });
      } catch {
        // Publishing a diagnostic must preserve the actual initialization failure.
      }
    }
    throw error;
  } finally {
    if (desktop !== undefined) {
      try {
        await desktop.finish();
        desktop.assertSettled();
      } catch (close) {
        const failure =
          turnFailure === undefined
            ? close
            : new AggregateError([turnFailure, close], "主任务与原宿主资源收束均未完成。", {
                cause: turnFailure,
              });
        throw turnFailure instanceof BusStorageError || close instanceof BusStorageError
          ? new BusStorageError(failure)
          : failure;
      }
    }
  }
}
