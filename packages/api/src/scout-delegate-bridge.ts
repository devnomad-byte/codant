import type { DelegateBridge } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { ScoutSubtasks } from "./scout-subtasks.js";

/** The actual Task and Session bridges preserve host ancestry and surface storage failure. */
export function createScoutDelegateBridge(
  subtasks: ScoutSubtasks,
  bus: PheromoneBus,
  sessionMode: (id: string) => string | undefined,
  onError: (error: unknown) => void,
): DelegateBridge {
  const sessionRoot = (id: string): string | undefined => {
    const root = bus.taskGet(id).task.rootTaskId;
    return sessionMode(root) === undefined ? undefined : root;
  };
  return {
    subtaskTurnLimit: () => subtasks.subtaskTurnLimit(),
    spawnSubtask: async (input) => {
      try {
        return await subtasks.spawnSubtask(input, sessionRoot(input.parentTaskId));
      } catch (error) {
        onError(error);
        throw error;
      }
    },
    waitSubtasks: (...args) => subtasks.waitSubtasks(...args),
    consumeSafeAnswerCoordination: (receipt, context) =>
      subtasks.consumeSafeAnswerCoordination(receipt, context),
    retrySubtask: async (input, context) => {
      try {
        return await subtasks.retrySubtask(input, context, sessionRoot(context.parentTaskId));
      } catch (error) {
        onError(error);
        throw error;
      }
    },
    abandonSubtask: async (input, context) => {
      try {
        return await subtasks.abandonSubtask(input, context);
      } catch (error) {
        onError(error);
        throw error;
      }
    },
  };
}
