import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { SessionUsageResponse } from "@codant/api/session-usage-protocol";
import type { TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";
import { formatUsageSnapshot, usageDetail } from "./usage-display.js";

type AvailableUsage = Extract<SessionUsageResponse, { status: "available" }>;
interface Observation {
  readonly baseline: number;
  readonly snapshot: AvailableUsage;
  readonly initial: boolean;
}
interface UsageOptions {
  ascii: boolean;
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  sessionOwner(): { owner: object; isCurrent(): boolean };
}

/** Explicit user query only; preserve original observation/time over reconnect, never count events. */
export function useDaemonUsage(options: UsageOptions): () => Promise<void> {
  const { ascii, clientRef, sessionIdRef, sessionChangeRef, onEventRef, sessionOwner } = options;
  const observations = useRef(new Map<string, Observation>());
  const pending = useRef(false);
  const disposed = useRef(false);
  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
    };
  }, []);
  return useCallback(async (): Promise<void> => {
    if (disposed.current) return;
    const id = sessionIdRef.current;
    const client = clientRef.current;
    const report = (text: string): void => onEventRef.current({ kind: "system", text });
    if (id === undefined) {
      report(
        ascii
          ? "No session usage snapshot is available. Input, output and quota are unknown."
          : "尚无会话的原用量快照；输入、输出和额度未知。",
      );
      return;
    }
    if (sessionChangeRef.current !== undefined) {
      report(
        ascii
          ? "Session switch is pending. Check usage once the session is confirmed."
          : "正在切换会话，请待原会话身份确认后查询用量。",
      );
      return;
    }
    const saved = observations.current.get(id);
    const retained = (reason: string): void =>
      report(
        reason +
          (saved === undefined
            ? ascii
              ? "\nNo usage snapshot was obtained. Input, output and quota are unknown."
              : "\n未取得原用量快照；输入、输出和额度未知。"
            : "\n" + formatUsageSnapshot(saved.snapshot, true, saved.initial, ascii)),
      );
    if (!client?.connected) {
      retained(
        ascii
          ? "Daemon disconnected. Current usage is unconfirmed."
          : "daemon已断开，当前用量未确认。",
      );
      return;
    }
    const usage = client.usage;
    if (!usage.supported) {
      retained(
        ascii
          ? "This daemon does not support usage tickets. Upgrade and reconnect."
          : "daemon未支持原票据用量，请升级并重新连接。",
      );
      return;
    }
    if (pending.current) {
      report(
        ascii
          ? "A usage query is still pending. Wait for the original request."
          : "原用量读取尚未结算，请等待原请求。",
      );
      return;
    }
    const scene = sessionOwner();
    const current = (): boolean =>
      !disposed.current &&
      scene.isCurrent() &&
      usage.supported &&
      clientRef.current === client &&
      sessionIdRef.current === id &&
      sessionChangeRef.current === undefined;
    if (!current()) return;
    pending.current = true;
    try {
      const value = await usage.read({
        sessionId: id,
        limit: 16,
        ...(saved === undefined ? {} : { observedAfterSeq: saved.baseline }),
      });
      if (!current()) return;
      if (value.status === "unsupported") {
        retained(
          ascii ? `Usage is unavailable: ${usageDetail(value.reason, ascii)}` : value.reason,
        );
        return;
      }
      const initial = saved === undefined;
      const baseline = saved?.baseline ?? value.prefix.throughSeq;
      if (observations.current.size >= 16 && !observations.current.has(id)) {
        const oldest = observations.current.keys().next().value;
        if (oldest !== undefined) observations.current.delete(oldest);
      }
      observations.current.set(id, { baseline, snapshot: value, initial });
      report(formatUsageSnapshot(value, false, initial, ascii));
    } catch (cause) {
      if (current()) {
        const reason =
          cause instanceof Error
            ? usageDetail(cause.message, ascii)
            : ascii
              ? "Reading the original source failed."
              : "原来源读取失败";
        retained(ascii ? `Current usage is unconfirmed: ${reason}` : `本次用量未确认：${reason}`);
      }
    } finally {
      pending.current = false;
    }
  }, [ascii, clientRef, sessionIdRef, sessionChangeRef, onEventRef, sessionOwner]);
}
