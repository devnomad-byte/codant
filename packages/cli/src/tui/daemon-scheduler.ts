import { useMemo, type RefObject } from "react";

import type { TuiDaemonClient } from "./connection.js";
import type { TaskQueryTransport } from "./task-browser.js";
import type { TuiDaemonEvent } from "./daemon-types.js";
import { taskPlanSource } from "./connection-task-plans.js";

/** Query ownership is the exact connection, independent of the current Session. */
export function useDaemonScheduler(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>,
): TaskQueryTransport {
  return useMemo(() => {
    const current = (owner?: TuiDaemonClient): TuiDaemonClient => {
      const client = clientRef.current;
      if (!client?.connected || (owner !== undefined && owner !== client))
        throw new Error("查询连接已变化；上次成功页保留，请重连后按原 ID 查询。");
      return client;
    };
    return {
      changeList: async (params) => {
        const owner = current(),
          value = await owner.taskChanges.list(params);
        current(owner);
        return value;
      },
      changeRead: async (params) => {
        const owner = current(),
          value = await owner.taskChanges.read(params);
        current(owner);
        return value;
      },
      catalog: async (params) => {
        const owner = current(),
          value = await owner.taskHistory.catalog(params);
        current(owner);
        return value;
      },
      history: async (params) => {
        const owner = current(),
          value = await owner.taskHistory.history(params);
        current(owner);
        return value;
      },
      planSource: (taskId) =>
        taskPlanSource(clientRef, taskId, (id, error) => {
          onEventRef.current({
            kind: "system",
            text:
              "任务 " +
              id +
              " 的原观察释放未确认：" +
              (error instanceof Error ? error.message : String(error)),
          });
        }),
      status: async () => {
        const owner = current(),
          value = await owner.scheduler.status();
        current(owner);
        return value;
      },
      inspect: async (params) => {
        const owner = current(),
          value = await owner.scheduler.inspect(params);
        current(owner);
        return value;
      },
      evidence: async (params) => {
        const owner = current(),
          value = await owner.scheduler.evidence(params);
        current(owner);
        return value;
      },
      captureEvidence: () => {
        const owner = current(),
          reader = owner.scheduler;
        return async (params) => {
          current(owner);
          const value = await reader.evidence(params);
          current(owner);
          return value;
        };
      },
    };
  }, [clientRef, onEventRef]);
}
