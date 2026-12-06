import { useCallback, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";

/** Preserve original session initialization and scheduler authorization before any submission. */
export function useDaemonParallelSubmit(options: {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  initializeSession: () => Promise<{
    readonly client: TuiDaemonClient;
    readonly sessionId: string;
  }>;
  submit: DaemonHook["submit"];
}): DaemonHook["submitParallel"] {
  const { clientRef, sessionIdRef, sessionChangeRef, onEventRef, initializeSession, submit } =
    options;
  return useCallback(
    async (...args: Parameters<DaemonHook["submit"]>): Promise<void> => {
      const client = clientRef.current;
      let submissionStarted = false;
      const deliveryCurrent = (): boolean => args[7]?.current?.() ?? true;
      if (!deliveryCurrent()) {
        args[4]?.({ phase: "refused", reason: "恢复稿的原会话或工作区已变化；原稿未转交。" });
        return;
      }
      if (args[6] !== undefined) {
        args[4]?.({ phase: "refused", reason: "初始化只能作为普通会话提交，内容未发送。" });
        return;
      }
      if (!client?.connected || !client.supportsSubmissions) {
        args[4]?.({ phase: "refused", reason: "并行任务未发送，请检查原会话连接和受理能力。" });
        onEventRef.current({
          kind: "system",
          text: "并行任务需要连接支持受理回执的 daemon；草稿已保留，请升级后重新连接。",
        });
        return;
      }
      try {
        const created = await initializeSession();
        if (
          created.client !== client ||
          sessionIdRef.current !== created.sessionId ||
          sessionChangeRef.current !== undefined ||
          !deliveryCurrent()
        )
          throw new Error("首次创建或恢复会话的原归属已变化，内容未发送。");
        const originalSession = created.sessionId,
          originalScene = sessionChangeRef.current;
        const status = await client.scheduler.status();
        if (clientRef.current !== client || !client.connected) {
          args[4]?.({ phase: "refused", reason: "原并行任务尚未发送，连接已变化，草稿保留。" });
          return;
        }
        if (
          sessionIdRef.current !== originalSession ||
          sessionChangeRef.current !== originalScene ||
          !deliveryCurrent()
        )
          throw new Error("原会话现场已变化，未将旧任务提交到新现场。");
        if (!status.enabled || status.maxParallelAnts === 0 || status.stopped || status.failed)
          throw new Error(status.failure ?? "调度器已关闭、并发为0或已停止，后台未受理并行任务。");
        if (
          clientRef.current !== client ||
          !client.connected ||
          sessionIdRef.current === undefined ||
          !deliveryCurrent()
        )
          throw new Error("原会话尚未确认，内容未发送，草稿已保留。");
        submissionStarted = true;
        await submit(
          args[0],
          args[1],
          args[2],
          "parallel",
          args[4],
          args[5],
          undefined,
          args[7],
          args[8],
          args[9],
          args[10],
        );
      } catch (error) {
        args[4]?.({
          phase: submissionStarted ? "unconfirmed" : "refused",
          reason: error instanceof Error ? error.message : "并行任务未提交",
        });
        if (clientRef.current !== client || !client.connected) return;
        onEventRef.current({
          kind: "system",
          text:
            "并行任务未提交：" +
            (error instanceof Error ? error.message : "未知错误") +
            " 草稿已保留。",
        });
      }
    },
    [initializeSession, submit],
  );
}
