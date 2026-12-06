import type { DelegateContext, SubtaskResult } from "@codant/core/ant";
import { TERMINAL_STATUSES } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";

import { scoutTaskFailure } from "./scout-task-owner.js";

/** Observe original owners; cancellation remains owned by ScoutCancellation. */
export async function waitForSubtasks(
  taskIds: string[],
  timeoutS: number,
  context: DelegateContext,
  deps: {
    bus: PheromoneBus;
    assertCurrent: () => void;
    assertChild: (taskId: string) => void;
    ownerOf: (taskId: string) => unknown;
    signals: readonly AbortSignal[];
    cancel: (taskId: string, reason: string) => Promise<unknown>;
    completedAnswer?: (taskId: string, generation: number) => SubtaskResult["answerPreview"];
    observeWithoutCancellation?: (results: SubtaskResult[]) => void;
  },
): Promise<SubtaskResult[]> {
  if (!Array.isArray(taskIds) || !taskIds.every((id) => typeof id === "string" && id.length > 0))
    throw new Error("wait_ants需要完整的taskIds字符串数组");
  const ids = [...new Set(taskIds)];
  if (ids.length === 0 || ids.length > 128) throw new Error("wait_ants需要1～128个不同子任务ID");
  if (!Number.isFinite(timeoutS) || timeoutS < 0 || timeoutS > 300)
    throw new Error("timeoutS必须是0～300的有限秒数");
  deps.assertCurrent();
  // Validate the entire batch before any cancellation, including the captured submission owner.
  for (const id of ids) {
    if (deps.bus.taskGet(id).task.parentTaskId !== context.parentTaskId)
      throw new Error(`任务 '${id}' 不是原父直属子任务`);
    deps.assertChild(id);
  }
  deps.assertCurrent();
  const snapshot = (): SubtaskResult[] => {
    deps.assertCurrent();
    const results = ids.map((id) => {
      deps.assertChild(id);
      const { task } = deps.bus.taskGet(id);
      const current = deps.bus.executionSnapshot(id);
      const control = current.execution;
      return {
        taskId: id,
        status: current.status,
        summary: (task.failure ?? task.acceptanceEvidence ?? "").slice(0, 300),
        resourcesSettled:
          deps.ownerOf(id) === undefined &&
          current.lease === undefined &&
          control?.activeAction === undefined &&
          control?.receipt?.outcome !== "unknown" &&
          control?.blocked?.reason !== "unknown",
        cancelRequested: control?.cancel !== undefined,
      };
    });
    deps.assertCurrent();
    return results;
  };
  const withAnswers = (results: SubtaskResult[]): SubtaskResult[] => {
    const completedAnswer = deps.completedAnswer;
    if (completedAnswer === undefined) return results;
    deps.assertCurrent();
    const projected = results.map((result) => {
      if (result.status !== "completed" || !result.resourcesSettled || result.cancelRequested)
        return result;
      deps.assertChild(result.taskId);
      const { task } = deps.bus.taskGet(result.taskId);
      // The completion commit already verifies acceptance against this terminal generation.
      const generation = deps.bus.terminalTaskGeneration(result.taskId);
      if (
        task.status !== "completed" ||
        task.acceptanceMet !== true ||
        generation === undefined ||
        generation === 0
      )
        return result;
      const answerPreview = completedAnswer(result.taskId, generation);
      return answerPreview === undefined ? result : { ...result, answerPreview };
    });
    deps.assertCurrent();
    return projected;
  };
  if (timeoutS === 0) {
    const results = withAnswers(snapshot());
    deps.observeWithoutCancellation?.(results);
    return results;
  }
  const deadline = performance.now() + timeoutS * 1000;
  for (;;) {
    const results = snapshot();
    if (
      results.every(
        (result) =>
          ["completed", "failed", "cancelled"].includes(result.status) && result.resourcesSettled,
      )
    ) {
      const observed = withAnswers(results);
      deps.observeWithoutCancellation?.(observed);
      return observed;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    deps.assertCurrent();
    await new Promise<void>((resolve, reject) => {
      // The abort callback closes over the timer before it is installed.
      // eslint-disable-next-line prefer-const
      let timer: ReturnType<typeof setTimeout> | undefined;
      const listeners = deps.signals.map((signal) => ({
        signal,
        abort: () => finish(signal.reason ?? new Error("原父已取消")),
      }));
      const finish = (error?: unknown): void => {
        if (timer !== undefined) clearTimeout(timer);
        for (const { signal, abort } of listeners) signal.removeEventListener("abort", abort);
        if (error === undefined) resolve();
        else reject(error);
      };
      for (const { signal, abort } of listeners)
        signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => finish(), Math.min(50, remaining));
      const aborted = listeners.find(({ signal }) => signal.aborted);
      aborted?.abort();
    });
    deps.assertCurrent();
  }
  const failures: unknown[] = [];
  for (const id of ids) {
    try {
      deps.assertCurrent();
      deps.assertChild(id);
      if (TERMINAL_STATUSES.has(deps.bus.executionSnapshot(id).status)) continue;
      deps.assertCurrent();
      await deps.cancel(id, "wait_ants等待超时，申请取消原子任务");
      deps.assertCurrent();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0)
    throw failures.reduce((primary, secondary) =>
      scoutTaskFailure(primary, secondary, "wait_ants取消请求存在未确认项"),
    );
  return withAnswers(snapshot());
}
