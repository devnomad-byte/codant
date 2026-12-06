import type { RefObject } from "react";
import type { TaskEventNotification } from "@codant/api/task-observe-protocol";
import type { BusEvent, TuiDaemonClient } from "./connection.js";
import type { TaskPlanSource } from "./task-plans.js";

/** One original socket and PlanClient for all pages and exactly this Task observation. */
export function taskPlanSource(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  taskId: string,
  releaseFailed: (taskId: string, error: unknown) => void,
): TaskPlanSource {
  const owner = clientRef.current;
  if (!owner?.connected) throw new Error("Task 计划连接不可用；请按原任务 ID 重新读取。");
  const plans = owner.plans;
  const socketCurrent = (): boolean =>
    clientRef.current === owner && owner.connected && plans.supportsTaskPlan;
  let closed = false,
    started = false;
  let observation: Promise<boolean> | undefined;
  let receive: ((event: TaskEventNotification) => void) | undefined;
  let receiveBus: ((event: BusEvent) => void) | undefined;
  let stateChanged: ((status: string) => void) | undefined;
  const detach = (): void => {
    if (receive !== undefined) owner.off("taskEvent", receive);
    if (receiveBus !== undefined) owner.off("busEvent", receiveBus);
    if (stateChanged !== undefined) owner.off("stateChange", stateChanged);
    receive = undefined;
    receiveBus = undefined;
    stateChanged = undefined;
  };
  return {
    supportsSearchStatusEvents: owner.supportsSearchStatusEvents,
    get supported() {
      return plans.supportsTaskPlan;
    },
    current: () => !closed && socketCurrent(),
    read: (cursor) =>
      plans.task({ taskId, limit: 64, ...(cursor === undefined ? {} : { cursor }) }),
    observe(onEvent, disconnected, taskEnded) {
      if (closed) return Promise.reject(new Error("原 Task 观察已关闭。"));
      observation ??= (async () => {
        receive = (notification) => {
          if (!closed && socketCurrent() && notification.taskId === taskId)
            onEvent(notification.event);
        };
        if (taskEnded !== undefined) {
          receiveBus = (event) => {
            if (closed || !socketCurrent() || event.taskId !== taskId) return;
            if (
              event.kind === "task/cancelled" ||
              (event.kind === "task/statusChanged" &&
                (event.status === "completed" ||
                  event.status === "failed" ||
                  event.status === "cancelled"))
            )
              taskEnded();
          };
          owner.on("busEvent", receiveBus);
        }
        stateChanged = (status) => {
          if (!closed && status !== "connected") disconnected();
        };
        owner.on("taskEvent", receive);
        owner.on("stateChange", stateChanged);
        if (!plans.supportsTaskObservation) return false;
        started = true;
        await plans.observe({ taskId });
        return true;
      })();
      return observation;
    },
    async close() {
      if (closed) return;
      closed = true;
      detach();
      let observeFailure: unknown;
      try {
        await observation;
      } catch (error) {
        observeFailure = error;
      }
      if (!started || !socketCurrent() || !plans.supportsTaskObservation) return;
      try {
        await plans.unobserve({ taskId });
      } catch (error) {
        const cause =
          observeFailure === undefined
            ? error
            : new AggregateError([observeFailure, error], "原任务观察与释放均未确认", {
                cause: observeFailure,
              });
        releaseFailed(taskId, cause);
        throw cause;
      }
    },
  };
}
