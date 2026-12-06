import { randomUUID } from "node:crypto";
import { useCallback, useRef } from "react";
import {
  sessionSendV6ParamsSchema,
  sessionTaskAcceptedNotificationSchema,
} from "@codant/api/protocol";
import { sessionSendV13ParamsSchema } from "@codant/api/daily-input-protocol";
import { SessionImageClientError } from "@codant/api/session-image-client";
import {
  SESSION_OUTPUT_NOTICE,
  SESSION_OUTPUT_UNAVAILABLE_CODE,
} from "@codant/api/session-output-protocol";

import { TuiRpcError, type TuiDaemonClient } from "./connection.js";
import type { DaemonHook, PendingHistoryRequest, RenderedTurn } from "./daemon-types.js";
import { VolatileInputWarnings } from "./daemon-sender-state.js";
import type {
  SendInput,
  SenderOptions,
  QueuedInput,
  HeldQueue,
  DaemonSenderState,
} from "./daemon-sender-state.js";
import {
  asciiSubmissionDetail,
  receiveSubmission,
  reportHeldSubmission,
  submissionLookup,
} from "./daemon-submission.js";
import { TuiNotSentError } from "./connection-frame.js";
import type { SubmissionFeedback } from "./daemon-types.js";
import { TuiQueueSubmissions } from "./queue-submissions.js";
import { useDaemonSubmit } from "./daemon-submit.js";

export function useDaemonSender(options: SenderOptions): DaemonSenderState {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    recoveryRef,
    busyRef,
    activeTurnRef,
    finishedTurnsRef,
    compactingRef,
    renderedTurnRef,
    onEventRef,
    setBusy,
    flushDelta,
    updateState,
  } = options;
  const requestInFlightRef = useRef(false);
  const durableRef = useRef<TuiQueueSubmissions | undefined>(undefined);
  const durableInputs = (durableRef.current ??= new TuiQueueSubmissions(options.outbox));
  const requestTokenRef = useRef<PendingHistoryRequest | undefined>(undefined);
  const volatileRequestsRef = useRef(new VolatileInputWarnings());
  const heldOwnersRef = useRef(new WeakMap<TuiDaemonClient, Map<string, HeldQueue>>());
  /** 忙碌期间到达的输入排队（Claude Code 式）：当前轮完成自动发送下一条。 */
  const submitQueueRef = useRef<QueuedInput[]>([]);
  const sendNowRef = useRef<SendInput>(async () => undefined);
  const hasVolatileInputs = useCallback(
    (): boolean =>
      durableInputs.hasOriginals() ||
      submitQueueRef.current.length > 0 ||
      volatileRequestsRef.current.hasPending,
    [durableInputs],
  );
  const hasHeld = useCallback(
    (client: TuiDaemonClient, sessionId: string): boolean =>
      heldOwnersRef.current.get(client)?.has(sessionId) === true,
    [],
  );
  const getQueueHold = useCallback(
    (client: TuiDaemonClient, sessionId: string): object | undefined =>
      heldOwnersRef.current.get(client)?.get(sessionId),
    [],
  );
  const ensureQueueHold = useCallback(
    (client: TuiDaemonClient, sessionId: string, reason: string): object => {
      let owners = heldOwnersRef.current.get(client);
      if (owners === undefined) {
        owners = new Map();
        heldOwnersRef.current.set(client, owners);
      }
      const existing = owners.get(sessionId);
      if (existing !== undefined) return existing;
      const hold: HeldQueue = { reason };
      owners.set(sessionId, hold);
      return hold;
    },
    [],
  );
  const pauseQueue = useCallback<DaemonSenderState["pauseQueue"]>(
    (client, sessionId, reason, request) => {
      let owners = heldOwnersRef.current.get(client);
      if (owners === undefined) {
        owners = new Map();
        heldOwnersRef.current.set(client, owners);
      }
      const origin = request ?? owners.get(sessionId)?.request;
      owners.set(sessionId, {
        ...(typeof reason === "string" ? { reason } : reason),
        ...(origin !== undefined ? { request: origin } : {}),
      });
    },
    [],
  );
  const notifyHeld = useCallback((client: TuiDaemonClient, sessionId: string): void => {
    const hold = heldOwnersRef.current.get(client)?.get(sessionId);
    if (hold === undefined) return;
    const count = submitQueueRef.current.filter(
      (item) => item.client === client && item.sessionId === sessionId,
    ).length;
    reportHeldSubmission(hold, count, onEventRef.current);
  }, []);

  const resetSender = useCallback((): void => {
    durableInputs.invalidate();
    const request = requestTokenRef.current;
    const reason = sessionChangeRef.current === undefined ? "连接变化" : "会话变化";
    const asciiReason =
      sessionChangeRef.current === undefined ? "Connection changed." : "Session changed.";
    if (request !== undefined && !request.confirmed)
      pauseQueue(
        request.client,
        request.sessionId,
        {
          reason: reason + "，已尝试的输入结果未确认",
          asciiReason: asciiReason + " The attempted input result is unconfirmed.",
        },
        request,
      );
    if (request !== undefined && !request.confirmed)
      request.feedback?.({
        phase: "unconfirmed",
        reason,
        ...(request.submissionId ? { submissionId: request.submissionId } : {}),
        ...(request.receipt ? { receipt: request.receipt } : {}),
      });
    requestTokenRef.current = undefined;
    requestInFlightRef.current = false;
    activeTurnRef.current = undefined;
    renderedTurnRef.current = undefined;
    compactingRef.current = false;
    const pending = submitQueueRef.current.filter(
      (item) => item.client === clientRef.current && !item.paused,
    );
    for (const item of pending) item.paused = true;
    const client = clientRef.current,
      sessionId = sessionIdRef.current;
    if (client !== undefined && sessionId !== undefined && hasHeld(client, sessionId))
      notifyHeld(client, sessionId);
    else if (pending.length > 0)
      onEventRef.current({
        kind: "system",
        text: reason + "，已保留 " + pending.length + " 条未发送消息，等待会话恢复确认。",
        asciiText:
          asciiReason +
          " Unsent inputs kept: " +
          pending.length +
          ". Waiting for session recovery.",
      });
    setBusy(undefined);
  }, [setBusy, pauseQueue, hasHeld, notifyHeld, durableInputs]);

  const drainQueue = useCallback((): void => {
    if (busyRef.current || requestInFlightRef.current) return;
    const client = clientRef.current,
      sessionId = sessionIdRef.current;
    if (
      !client?.connected ||
      sessionId === undefined ||
      hasHeld(client, sessionId) ||
      (recoveryRef.current?.client === client &&
        recoveryRef.current.sessionId === sessionId &&
        recoveryRef.current.status !== "idle")
    )
      return;
    const index = submitQueueRef.current.findIndex(
      (item) => item.client === client && item.sessionId === sessionId,
    );
    const queued = submitQueueRef.current[index];
    if (queued !== undefined && !queued.paused) {
      submitQueueRef.current.splice(index, 1);
      void sendNowRef.current(
        queued.text,
        queued.images,
        undefined,
        queued.intent,
        queued.submissionId,
        queued.feedback,
        queued.files,
        queued.operation,
      );
    }
  }, [hasHeld]);

  const resumeQueue = useCallback((): void => {
    const client = clientRef.current,
      sessionId = sessionIdRef.current;
    if (client === undefined || sessionId === undefined || hasHeld(client, sessionId)) return;
    for (const item of submitQueueRef.current)
      if (item.client === client && item.sessionId === sessionId) item.paused = false;
    drainQueue();
  }, [drainQueue, hasHeld]);

  const releaseQueueHold = useCallback(
    (client: TuiDaemonClient, sessionId: string, expected: object): boolean => {
      if (!client.connected || clientRef.current !== client || sessionIdRef.current !== sessionId)
        return false;
      const owners = heldOwnersRef.current.get(client),
        hold = owners?.get(sessionId);
      if (hold === undefined || hold !== expected || hold.request !== undefined) return false;
      owners?.delete(sessionId);
      resumeQueue();
      return true;
    },
    [resumeQueue],
  );

  const sendNow = useCallback(
    async (
      text: string,
      images?: Parameters<DaemonHook["submit"]>[1],
      onAccepted?: () => void,
      intent: "message" | "parallel" = "message",
      submissionId?: string,
      feedback?: (value: SubmissionFeedback) => void,
      files?: Parameters<DaemonHook["submit"]>[5],
      operation?: Parameters<DaemonHook["submit"]>[6],
    ): Promise<void> => {
      const client = clientRef.current;
      const sessionId = sessionIdRef.current;
      if (client === undefined || !client.connected || sessionId === undefined) {
        feedback?.({ phase: "refused", reason: "daemon或会话未就绪，内容未发送" });
        onEventRef.current({
          kind: "system",
          text:
            client?.connected === true
              ? "会话尚未就绪，内容未发送，草稿已保留。"
              : "daemon 未连接，内容未发送，草稿已保留。",
          asciiText:
            client?.connected === true
              ? "Session is not ready. Message not sent. Draft kept."
              : "Daemon is disconnected. Message not sent. Draft kept.",
        });
        return;
      }
      if (intent === "parallel" && !client.supportsSubmissions) {
        onEventRef.current({
          kind: "system",
          text: "并行任务需要完整受理回执，请升级 daemon 并重新连接；草稿已保留。",
          asciiText: "Parallel tasks require daemon receipts. Update and reconnect. Draft kept.",
        });
        return;
      }
      if (files !== undefined && (!client.supportsSubmissions || !client.supportsFileInput)) {
        const reason = "文件引用需要原会话协议0.13文件受理能力；内容未发送，原草稿保留。";
        feedback?.({ phase: "refused", reason });
        onEventRef.current({
          kind: "system",
          text: reason,
          asciiText:
            "File references require protocol 0.13 file input support. Message not sent. Draft kept.",
        });
        return;
      }
      if (
        operation !== undefined &&
        (!client.supportsSubmissions || !client.supportsInit || intent !== "message")
      ) {
        const reason = "初始化需要原会话协议0.13的初始化及受理能力，且只能普通提交；内容未发送。";
        feedback?.({ phase: "refused", reason });
        onEventRef.current({
          kind: "system",
          text: reason,
          asciiText:
            "Initialization requires protocol 0.13 and a normal submission. Message not sent.",
        });
        return;
      }
      const correlated = client.supportsSubmissions;
      const input = correlated
        ? (files === undefined && operation === undefined
            ? sessionSendV6ParamsSchema
            : sessionSendV13ParamsSchema
          ).safeParse({
            sessionId,
            text,
            intent,
            submissionId: submissionId ?? randomUUID(),
            ...(images === undefined ? {} : { images }),
            ...(files === undefined ? {} : { files }),
            ...(operation === undefined ? {} : { operation }),
          })
        : undefined;
      if (input !== undefined && !input.success) {
        feedback?.({ phase: "refused", reason: "任务输入无效，内容未发送" });
        onEventRef.current({
          kind: "system",
          text: "任务输入无效，内容未发送，草稿已保留。",
          asciiText: "Invalid task input. Message not sent. Draft kept.",
        });
        return;
      }
      const request: PendingHistoryRequest = {
        client,
        sessionId,
        confirmed: false,
        text,
        ...(input?.success ? { submissionId: input.data.submissionId } : {}),
        ...(feedback ? { feedback } : {}),
      };
      const fallbackTurnId = "rpc-" + randomUUID();
      let clearVolatile: () => void;
      try {
        clearVolatile = volatileRequestsRef.current.hold(request, {
          text,
          images,
          files,
          operation,
          intent,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "本地原稿容量不足，未发送。";
        feedback?.({ phase: "refused", reason });
        onEventRef.current({
          kind: "system",
          text: reason,
          asciiText: "Local input storage is full. Message not sent. Draft kept.",
        });
        return;
      }
      requestTokenRef.current = request;
      const isCurrent = (): boolean =>
        requestTokenRef.current === request &&
        clientRef.current === client &&
        sessionIdRef.current === sessionId &&
        client.connected;
      renderedTurnRef.current = undefined;
      activeTurnRef.current = undefined;
      requestInFlightRef.current = true;
      setBusy(correlated ? "等待任务受理" : "蚁群工作中");
      let handedOff = false;
      const acknowledge = (): void => {
        if (!handedOff && isCurrent()) {
          handedOff = true;
          onAccepted?.();
        }
      };
      try {
        feedback?.({
          phase: "sending",
          ...(client.instanceId === undefined ? {} : { instanceId: client.instanceId }),
          sessionId,
          ...(input?.success ? { submissionId: input.data.submissionId } : {}),
        });
        if (input?.success)
          onEventRef.current({
            kind: "system",
            text: "等待后台受理\n提交：" + input.data.submissionId,
            asciiText: "Waiting for daemon acceptance.\nSubmission: " + input.data.submissionId,
          });
        const result = input?.success
          ? await client.sessionSendSubmission(input.data, (receipt) => {
              if (!isCurrent()) return;
              if (receiveSubmission(request, receipt, onEventRef.current)) {
                clearVolatile();
                acknowledge();
                feedback?.({ phase: "accepted", submissionId: receipt.submissionId, receipt });
              }
              setBusy("任务已受理，蚁群工作中");
            })
          : await client.sessionSend(
              sessionId,
              text,
              ...(images !== undefined ? [{ images }] : []),
            );
        if (!isCurrent()) return;
        if ("status" in result && result.status !== "completed") {
          if (result.status === "pending") {
            feedback?.({
              phase: "unconfirmed",
              submissionId: result.submissionId,
              reason: "原提交仍在后台队列等待受理，请按原UUID查询，不会重发",
              daemonPending: true,
            });
            pauseQueue(
              client,
              sessionId,
              {
                reason: "原提交仍在后台会话队列等待受理",
                asciiReason: "Original submission is waiting for daemon acceptance.",
                daemonPending: true,
              },
              request,
            );
            notifyHeld(client, sessionId);
          } else {
            request.confirmed = true;
            clearVolatile();
            acknowledge();
            onEventRef.current({
              kind: "system",
              text: "原提交已受理；本次没有再次执行。\n查看：" + submissionLookup(request),
              asciiText:
                "Original submission already accepted. No second run.\nView: " +
                submissionLookup(request),
            });
          }
          return;
        }
        request.confirmed = true;
        clearVolatile();
        acknowledge();
        if (result.pressure !== undefined) {
          updateState({ contextRatio: result.pressure.ratio });
        }
        const reply = { reply: result.reply };
        // 事件已渲染权威文本时跳过（终态去重）；事件缺失（旧 daemon）时兜底。
        if (!renderedTurnRef.current) {
          flushDelta();
          const turnId = activeTurnRef.current ?? fallbackTurnId;
          finishedTurnsRef.current.add(turnId);
          onEventRef.current({ kind: "assistant-final", turnId, text: reply.reply });
        }
      } catch (error) {
        if (error instanceof TuiNotSentError) {
          request.confirmed = true;
          clearVolatile();
          if (isCurrent()) {
            feedback?.({
              phase: "refused",
              reason: error.message,
              ...(request.submissionId ? { submissionId: request.submissionId } : {}),
            });
            onEventRef.current({
              kind: "system",
              text: error.message,
              asciiText:
                "Message not sent. Draft kept. Details: " + asciiSubmissionDetail(error.message),
            });
          }
          return;
        }
        const shared =
          error instanceof SessionImageClientError &&
          error.sessionId === request.sessionId &&
          error.submissionId === request.submissionId
            ? error
            : undefined;
        let underlying: unknown = shared?.cause ?? error;
        for (let depth = 0; depth < 2 && underlying instanceof AggregateError; depth += 1)
          if (underlying.cause !== undefined) underlying = underlying.cause;
        const rpcFailure = underlying instanceof TuiRpcError ? underlying : undefined;
        const rpcReceipt =
          rpcFailure !== undefined &&
          rpcFailure.data !== null &&
          typeof rpcFailure.data === "object" &&
          "receipt" in rpcFailure.data
            ? rpcFailure.data.receipt
            : undefined;
        const outputUnavailable =
          rpcFailure?.code === SESSION_OUTPUT_UNAVAILABLE_CODE &&
          rpcFailure.rawMessage === SESSION_OUTPUT_NOTICE;
        const outputReceipt = outputUnavailable
          ? sessionTaskAcceptedNotificationSchema.safeParse(rpcReceipt)
          : undefined;
        const previousReceipt = request.receipt ?? shared?.receipt;
        const completedWithoutReply =
          outputUnavailable &&
          (request.submissionId === undefined
            ? error === rpcFailure && rpcFailure.data === undefined
            : shared?.cause === rpcFailure &&
              outputReceipt?.success === true &&
              outputReceipt.data.sessionId === sessionId &&
              outputReceipt.data.submissionId === request.submissionId &&
              outputReceipt.data.taskId === outputReceipt.data.rootTaskId &&
              (previousReceipt === undefined ||
                JSON.stringify(previousReceipt) === JSON.stringify(outputReceipt.data)));
        const knownReceipt =
          completedWithoutReply && outputReceipt?.success
            ? outputReceipt.data
            : (shared?.receipt ?? (outputUnavailable ? undefined : rpcReceipt));
        if (
          isCurrent() &&
          knownReceipt !== undefined &&
          receiveSubmission(request, knownReceipt, onEventRef.current) &&
          request.receipt
        ) {
          clearVolatile();
          acknowledge();
          feedback?.({
            phase: "accepted",
            submissionId: request.receipt.submissionId,
            receipt: request.receipt,
          });
        }
        if (completedWithoutReply && isCurrent()) {
          request.confirmed = true;
          clearVolatile();
          acknowledge();
          const turnId = activeTurnRef.current ?? fallbackTurnId;
          if (!finishedTurnsRef.current.has(turnId)) {
            flushDelta();
            finishedTurnsRef.current.add(turnId);
            onEventRef.current({ kind: "assistant-output-unavailable", turnId });
          }
          return;
        }
        const acquired = shared?.acquired;
        if (
          isCurrent() &&
          acquired !== undefined &&
          acquired.status !== "pending" &&
          receiveSubmission(request, acquired.receipt, onEventRef.current)
        ) {
          clearVolatile();
          acknowledge();
          if (acquired.status === "completed") {
            if (acquired.pressure !== undefined)
              updateState({ contextRatio: acquired.pressure.ratio });
            if (!renderedTurnRef.current) {
              flushDelta();
              const turnId = activeTurnRef.current ?? fallbackTurnId;
              finishedTurnsRef.current.add(turnId);
              onEventRef.current({ kind: "assistant-final", turnId, text: acquired.reply });
            }
          }
          onEventRef.current({
            kind: "system",
            text: "后台回执已确认；原提交观察或传输收尾未确认，请按原UUID查询。",
            asciiText:
              "Receipt confirmed. Request cleanup is unconfirmed.\nView: " +
              submissionLookup(request),
          });
        }
        // Session events may update this ref while the RPC is awaited.
        const terminal = isCurrent()
          ? (renderedTurnRef.current as RenderedTurn | undefined)
          : undefined;
        const rawReason =
          rpcFailure !== undefined
            ? rpcFailure.rawMessage
            : error instanceof Error
              ? error.message
              : undefined;
        const sameTerminal =
          terminal !== undefined &&
          (shared === undefined || shared.cause === rpcFailure) &&
          terminal.kind !== "completed" &&
          terminal.error !== undefined &&
          (rawReason === terminal.error ||
            (rpcFailure !== undefined &&
              rpcFailure.code === -32603 &&
              rawReason === "Internal error: " + terminal.error));
        if (!sameTerminal && !request.confirmed) {
          feedback?.({
            phase: "unconfirmed",
            reason: rawReason ?? "发送结果未知",
            ...(request.submissionId ? { submissionId: request.submissionId } : {}),
            ...(request.receipt ? { receipt: request.receipt } : {}),
          });
          const holdReason = error instanceof Error ? error.message : "发送结果未知";
          pauseQueue(
            client,
            sessionId,
            {
              reason: holdReason,
              asciiReason:
                shared !== undefined || !(error instanceof Error)
                  ? "Original request or history completion is unconfirmed."
                  : "Original request or history completion is unconfirmed. Details: " +
                    asciiSubmissionDetail(holdReason),
            },
            request,
          );
          if (clientRef.current === client && sessionIdRef.current === sessionId) {
            flushDelta();
            notifyHeld(client, sessionId);
          }
        }
      } finally {
        if (request.receipt !== undefined) clearVolatile();
        if (isCurrent()) {
          requestTokenRef.current = undefined;
          activeTurnRef.current = undefined;
          renderedTurnRef.current = undefined;
          requestInFlightRef.current = false;
          setBusy(undefined);
          drainQueue();
        }
      }
    },
    [setBusy, flushDelta, drainQueue, pauseQueue, notifyHeld],
  );
  sendNowRef.current = sendNow;
  const submit = useDaemonSubmit({
    options,
    sendNow,
    hasHeld,
    durableInputs,
    volatileRequestsRef,
    submitQueueRef,
    requestInFlightRef,
  });

  return {
    durableInputs,
    hasVolatileInputs,
    closeInputs: () => durableInputs.close(),
    submit,
    requestInFlightRef,
    resetSender,
    drainQueue,
    resumeQueue,
    hasHeld,
    getQueueHold,
    ensureQueueHold,
    releaseQueueHold,
    pauseQueue,
    notifyHeld,
  };
}
