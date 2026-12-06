import { useCallback, type RefObject } from "react";
import { GIT_CONTEXT_UNAVAILABLE_SUMMARY, type SessionEventWire } from "@codant/api/protocol";
import { SESSION_OUTPUT_UNAVAILABLE } from "@codant/api/session-output-protocol";

import type { TuiDaemonClient } from "./connection.js";
import type { ShownCompactionWarning } from "./daemon-context.js";
import type { RecoveryState } from "./daemon-recovery.js";
import { nextPhase } from "./daemon-state.js";
import type { RenderedTurn, TuiDaemonEvent } from "./daemon-types.js";

interface SessionEventHandlers {
  readonly ascii: boolean;
  readonly clientRef: RefObject<TuiDaemonClient | undefined>;
  readonly onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  readonly planTurnEpochRef: RefObject<number>;
  readonly activeTurnRef: RefObject<string | undefined>;
  readonly finishedTurnsRef: RefObject<Set<string>>;
  readonly lastSeqRef: RefObject<Map<string, number>>;
  readonly seqGapNotedRef: RefObject<Set<string>>;
  readonly seenAntsRef: RefObject<Set<string>>;
  readonly renderedTurnRef: RefObject<RenderedTurn | undefined>;
  readonly compactingRef: RefObject<boolean>;
  readonly compactionWarningRef: RefObject<ShownCompactionWarning | undefined>;
  readonly recoveryRef: RefObject<RecoveryState | undefined>;
  readonly requestInFlightRef: RefObject<boolean>;
  readonly flushDelta: () => void;
  readonly queueDelta: (turnId: string, delta: string) => void;
  readonly setBusy: (phase: string | undefined) => void;
}

/** Project session events after the connection owner checks the client and session. */
export function useDaemonSessionEvents({
  ascii,
  clientRef,
  onEventRef,
  planTurnEpochRef,
  activeTurnRef,
  finishedTurnsRef,
  lastSeqRef,
  seqGapNotedRef,
  seenAntsRef,
  renderedTurnRef,
  compactingRef,
  compactionWarningRef,
  recoveryRef,
  requestInFlightRef,
  flushDelta,
  queueDelta,
  setBusy,
}: SessionEventHandlers): (event: SessionEventWire) => void {
  /** DDD09 §5.1 事件状态机：turn→model→tool 的文案随阶段变化（nextPhase 纯函数）。 */
  return useCallback(
    (event: SessionEventWire): void => {
      if (finishedTurnsRef.current.has(event.turnId)) return;
      const lastSeq = lastSeqRef.current.get(event.turnId) ?? 0;
      if (event.seq <= lastSeq) return;
      if (event.type === "turn/started" || event.type === "compact/started")
        planTurnEpochRef.current++;
      if (
        event.type === "turn/started" ||
        event.type === "model/started" ||
        event.type === "model/text-delta" ||
        event.type === "search/started" ||
        event.type === "tool/started"
      )
        activeTurnRef.current = event.turnId;
      if (event.seq > lastSeq + 1 && !seqGapNotedRef.current.has(event.turnId)) {
        seqGapNotedRef.current.add(event.turnId);
        onEventRef.current({
          kind: "system",
          text: "（部分过程事件未收到；请在任务结束后查看状态或会话历史）",
          asciiText:
            "Some activity events are missing. Check status or session history when the task ends.",
        });
      }
      lastSeqRef.current.set(event.turnId, event.seq);
      if (
        event.type === "model/started" ||
        event.type === "model/completed" ||
        event.type === "tool/started" ||
        event.type === "search/started" ||
        event.type === "search/completed" ||
        event.type === "turn/completed" ||
        event.type === "turn/interrupted" ||
        event.type === "turn/failed"
      ) {
        flushDelta();
      }
      if (event.type === "model/started") {
        if (event.summary === GIT_CONTEXT_UNAVAILABLE_SUMMARY)
          onEventRef.current({
            kind: "system",
            text: event.summary,
            asciiText:
              "Git status was unavailable for this turn. Workspace cleanliness is unknown.",
          });
        onEventRef.current({ kind: "assistant-step-start", turnId: event.turnId });
      }
      if (event.type === "model/text-delta" && event.delta !== undefined) {
        queueDelta(event.turnId, event.delta);
      }
      if (event.type === "tool/started") {
        // DDD17 E2：蚁归属（≥2 只蚁时显示 [蚁名]；单蚁省略防噪音）
        if (event.antId !== undefined) seenAntsRef.current.add(event.antId);
        const antLabel =
          event.antId !== undefined && seenAntsRef.current.size >= 2 ? event.antId : undefined;
        onEventRef.current({
          kind: "tool-start",
          turnId: event.turnId,
          tool: event.tool ?? "",
          ...(event.antId === undefined ? {} : { antId: event.antId }),
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
          ...(antLabel !== undefined ? { antLabel } : {}),
        });
      }
      if (event.type === "tool/completed") {
        if (event.antId !== undefined) seenAntsRef.current.add(event.antId);
        const antLabel =
          event.antId !== undefined && seenAntsRef.current.size >= 2 ? event.antId : undefined;
        onEventRef.current({
          kind: "tool-end",
          turnId: event.turnId,
          tool: event.tool ?? "",
          ...(event.antId === undefined ? {} : { antId: event.antId }),
          ...(event.preview !== undefined ? { preview: event.preview } : {}),
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(antLabel !== undefined ? { antLabel } : {}),
        });
      }
      if (event.type === "turn/completed") {
        if (event.reply !== undefined) {
          renderedTurnRef.current = { kind: "completed" };
          onEventRef.current({
            kind: "assistant-final",
            turnId: event.turnId,
            text: event.reply,
          });
        } else if (event.summary === SESSION_OUTPUT_UNAVAILABLE) {
          onEventRef.current({ kind: "assistant-output-unavailable", turnId: event.turnId });
        }
      }
      if (event.type === "turn/interrupted") {
        renderedTurnRef.current = {
          kind: "interrupted",
          ...(event.error !== undefined ? { error: event.error } : {}),
        };
        onEventRef.current({
          kind: "turn-interrupted",
          turnId: event.turnId,
        });
      }
      if (event.type === "turn/failed") {
        renderedTurnRef.current = { kind: "failed", error: event.error ?? "未知错误" };
        onEventRef.current({
          kind: "turn-failed",
          turnId: event.turnId,
          text: event.error ?? (ascii ? "Unknown error" : "未知错误"),
        });
      }
      if (
        event.type === "turn/completed" ||
        event.type === "turn/interrupted" ||
        event.type === "turn/failed"
      ) {
        finishedTurnsRef.current.add(event.turnId);
        lastSeqRef.current.delete(event.turnId);
        seqGapNotedRef.current.delete(event.turnId);
      }
      /* DDD18 §8.3：搜索事件行（hosted 起止；Kimi client 走普通工具行）。 */
      if (event.type === "search/started") {
        onEventRef.current({
          kind: "search-start",
          turnId: event.turnId,
          ...(event.query !== undefined ? { query: event.query } : {}),
        });
      }
      if (event.type === "search/completed") {
        const legacyFailure =
          event.searchStatus === "failed" && clientRef.current?.supportsSearchStatusEvents !== true;
        onEventRef.current({
          kind: "search-complete",
          turnId: event.turnId,
          ...(event.query !== undefined ? { query: event.query } : {}),
          ...(event.resultCount !== undefined ? { resultCount: event.resultCount } : {}),
          ...(!legacyFailure && event.searchStatus !== undefined
            ? { searchStatus: event.searchStatus }
            : {}),
          ...(legacyFailure
            ? {
                error: `旧版后台：失败或状态未确认${event.error === undefined ? "" : `；${event.error}`}`,
              }
            : event.error !== undefined
              ? { error: event.error }
              : {}),
        });
      }
      /* DDD17 §6.2/§6.3：压缩事件——排队原因标志 + 聊天流事件行。 */
      if (event.type === "compact/started") {
        compactingRef.current = true;
      }
      if (event.type === "compact/completed") {
        compactingRef.current = false;
        onEventRef.current({
          kind: "compact-done",
          ...(event.beforeMessages !== undefined ? { beforeMessages: event.beforeMessages } : {}),
          ...(event.keptMessages !== undefined ? { keptMessages: event.keptMessages } : {}),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          ...(event.summaryPreview !== undefined ? { summaryPreview: event.summaryPreview } : {}),
        });
        if (event.error !== undefined) {
          onEventRef.current({ kind: "system", text: event.error });
          const client = clientRef.current;
          if (client !== undefined)
            compactionWarningRef.current = {
              client,
              sessionId: event.sessionId,
              warning: event.error,
            };
        }
      }
      if (event.type === "compact/failed") {
        compactingRef.current = false;
        onEventRef.current({
          kind: "system",
          text: `上下文压缩失败（第 ${event.consecutiveFailures ?? 1} 次）：${event.error ?? "未知错误"}${
            event.circuitOpen === true ? "；自动压缩已禁用，建议 /new 开新会话" : ""
          }`,
        });
      }
      const recovery = recoveryRef.current;
      // A plan update is descriptive; it neither starts nor ends the original turn.
      if (event.type === "plan/updated") return;
      // An old completed notice must not replace a confirmed idle attachment.
      if (event.type === "compact/completed" && recovery?.status === "idle") return;
      const activeTurn = activeTurnRef.current;
      // Compaction is a separate step. Its failure does not finish an owned RPC or
      // an observed, unfinished turn from another client.
      if (
        event.type === "compact/failed" &&
        (requestInFlightRef.current ||
          (recovery?.status !== "idle" &&
            activeTurn !== undefined &&
            !finishedTurnsRef.current.has(activeTurn)))
      ) {
        setBusy("正在处理…");
        return;
      }
      const phase = nextPhase(event);
      if (phase !== undefined && recovery?.status === "idle") recovery.status = "busy";
      setBusy(phase);
      // The owning RPC drains its queue after cleanup, not during a completion event.
    },
    [ascii, flushDelta, queueDelta, requestInFlightRef, setBusy],
  );
}
