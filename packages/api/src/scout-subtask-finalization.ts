import type { ThresholdTable } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { appendScoutEvidence } from "./scout-evidence.js";
import type { ScoutThresholdState } from "./scout-threshold-state.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";
import type { SubtaskParentOwner } from "./scout-subtask-authority.js";

/** Original result-observation body; all lifecycle reads and callbacks retain the same ScoutSubtasks. */
export async function finalizeSubtask(
  taskId: string,
  meta: SubtaskMeta,
  isCurrent: () => boolean,
  deps: {
    closed: () => boolean;
    bus: PheromoneBus;
    thresholdState: ScoutThresholdState;
    parentOwner: ((id: string) => SubtaskParentOwner | undefined) | undefined;
    ensureThresholds: () => Promise<ThresholdTable>;
    drainPending: () => void;
    persistThresholds: () => Promise<void>;
    handleSubtaskFailure: (id: string, meta: SubtaskMeta) => Promise<void>;
    throwFailures: (errors: unknown[], message: string) => void;
  },
): Promise<void> {
  if (deps.closed() || !isCurrent()) return;
  const { task } = deps.bus.taskGet(taskId);
  if (task.status !== "completed" && task.status !== "failed") return;
  const success = task.status === "completed";
  const type = success ? "trail" : "doubt";
  const amount = success ? 2 : 4;
  const fact = {
    version: 1,
    source: "subtask-result",
    taskId,
    status: task.status,
    title: task.title,
    ...(task.failure === undefined ? {} : { failure: task.failure }),
  };
  const failures: { source: string; error: unknown }[] = [];
  const attempt = async (source: string, action: () => unknown): Promise<void> => {
    try {
      if (deps.closed() || !isCurrent()) return;
      const current = deps.bus.taskGet(taskId).task;
      if (current.status !== task.status) return;
      await action();
    } catch (error) {
      failures.push({ source, error });
    }
  };
  await attempt("threshold", async () => {
    await deps.ensureThresholds();
    if (deps.closed() || !isCurrent()) return;
    const current = deps.bus.taskGet(taskId).task;
    if (current.status !== task.status) return;
    deps.thresholdState.reinforce(meta.caste, meta.kind, success);
    deps.drainPending();
    await deps.persistThresholds();
  });
  await attempt("child-signal", () =>
    deps.bus.depositExternal(
      taskId,
      "scheduler",
      type,
      amount,
      success ? "子任务成功" : "子任务失败，待决策",
    ),
  );
  await attempt("parent-fact", () =>
    appendScoutEvidence(
      deps.bus,
      meta.parentTaskId,
      JSON.stringify({ ...fact, thresholdState: deps.thresholdState.status }),
    ),
  );
  await attempt("parent-signal", () => {
    const parent = deps.bus.executionSnapshot(meta.parentTaskId);
    const lease = parent.lease;
    const note = (success ? "子任务完成：" : "子任务失败：") + task.title.slice(0, 60);
    if (lease === undefined) {
      deps.bus.depositExternal(meta.parentTaskId, "scheduler", type, amount, note);
      return;
    }
    const owner = deps.parentOwner?.(meta.parentTaskId);
    const identity = owner?.identity;
    if (
      owner === undefined ||
      owner.controller.signal.aborted ||
      identity === undefined ||
      identity.agentId !== lease.agentId ||
      identity.generation !== lease.generation ||
      parent.execution?.cancel !== undefined ||
      parent.execution?.blocked !== undefined
    )
      return;
    deps.bus.deposit(meta.parentTaskId, identity.agentId, lease.generation, type, amount, note);
  });
  if (!success) {
    await attempt("failure-policy", () => deps.handleSubtaskFailure(taskId, meta));
  }
  if (failures.length === 0) return;
  try {
    appendScoutEvidence(
      deps.bus,
      taskId,
      JSON.stringify({
        version: 1,
        source: "subtask-observation-failures",
        resultStatus: task.status,
        failures: failures.map(({ source, error }) => ({ source, error: String(error) })),
      }),
    );
  } catch (error) {
    failures.push({ source: "failure-fact", error });
  }
  deps.throwFailures(
    failures.map(({ error }) => error),
    "子结果已发生，后置观察未确认",
  );
}
