import { TERMINAL_STATUSES } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";
import { scoutTaskFailure } from "./scout-task-owner.js";

/** The same actual bus tree and original submission holders feed close/completion supervision. */
export function subtaskDescendants(
  taskId: string,
  bus: PheromoneBus,
  meta: ReadonlyMap<string, { parentTaskId: string }>,
): string[] {
  const tasks = bus.state(bus.taskGet(taskId).task.rootTaskId).tasks;
  const ids = new Set([taskId]);
  let size: number;
  do {
    size = ids.size;
    for (const task of tasks)
      if (task.parentTaskId !== undefined && ids.has(task.parentTaskId)) ids.add(task.id);
    for (const [id, original] of meta) if (ids.has(original.parentTaskId)) ids.add(id);
  } while (size !== ids.size);
  return [...ids].filter((id) => id !== taskId);
}

/** Necessary results use dependencies; every historical physical descendant remains supervised. */
export async function subtaskCompletionGate(
  rootTaskId: string,
  assertCurrent: () => void,
  deps: {
    bus: PheromoneBus;
    closed: () => boolean;
    descendants: (id: string) => string[];
    ownerOf:
      | ((id: string) =>
          | {
              readonly returned?: boolean;
              readonly identity?: { readonly agentId: string; readonly generation?: number };
            }
          | undefined)
      | undefined;
    cancel: (id: string, reason: string) => Promise<unknown>;
    onRequiredFailure?: (id: string) => void;
  },
): Promise<boolean> {
  const active = (): string[] => {
    const physical = deps.descendants(rootTaskId);
    if (physical.length > 0 && deps.ownerOf === undefined)
      throw new Error("后代物理监督未装配，不能提交父任务成功");
    const required = new Set<string>();
    const visit = [...deps.bus.taskGet(rootTaskId).task.dependencies];
    while (visit.length > 0) {
      const id = visit.pop();
      if (id === undefined) throw new Error("必要依赖队列缺原任务ID");
      if (id === rootTaskId) throw new Error("必要依赖循环，不能提交父成功");
      if (required.has(id)) continue;
      required.add(id);
      visit.push(...deps.bus.taskGet(id).task.dependencies);
    }
    return [...new Set([...physical, ...required])].filter((id) => {
      const { task, lease, signals } = deps.bus.taskGet(id);
      const snapshot = deps.bus.executionSnapshot(id);
      const control = snapshot.execution;
      if (signals.some((signal) => signal.type === "alarm" && signal.resolved === undefined))
        throw new Error(`原物理后代 '${id}' 有未真实 resolved 的 alarm，依赖替换不能隐藏`);
      if (control?.receipt?.outcome === "unknown" || control?.blocked !== undefined)
        throw new Error(`原物理后代 '${id}' 的执行动作未确认，不能提交父成功`);
      if (control?.activeAction !== undefined) {
        const action = control.activeAction,
          owner = deps.ownerOf?.(id),
          identity = owner?.identity,
          currentLease = snapshot.lease;
        if (
          TERMINAL_STATUSES.has(snapshot.status) ||
          owner?.returned !== false ||
          identity === undefined ||
          currentLease === undefined ||
          identity.agentId !== currentLease.agentId ||
          identity.generation !== currentLease.generation ||
          action.agentId !== currentLease.agentId ||
          action.generation !== currentLease.generation
        )
          throw new Error(`原物理后代 '${id}' 的执行动作未确认，不能提交父成功`);
        deps.bus.assertExecution(id, currentLease.agentId, currentLease.generation);
        if (deps.ownerOf?.(id) !== owner || owner.returned !== false)
          throw new Error(`原物理后代 '${id}' 的执行动作未确认，不能提交父成功`);
        return true;
      }
      if (required.has(id) && (task.status === "failed" || task.status === "cancelled")) {
        deps.onRequiredFailure?.(id);
        throw new Error(`必要子任务 '${id}' ${task.status}：${task.failure ?? "未完成必要依赖"}`);
      }
      if (!TERMINAL_STATUSES.has(task.status) || lease !== undefined) return true;
      const owner = deps.ownerOf?.(id);
      if (owner === undefined) return false;
      if (owner.returned !== false)
        throw new Error(`原后代 '${id}' 已返回但物理资源未收束，不能提交父成功`);
      return true;
    });
  };
  assertCurrent();
  if (deps.closed()) return false;
  let pending = active();
  assertCurrent();
  const deadline = Date.now() + 120_000;
  while (pending.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertCurrent();
    if (deps.closed()) return false;
    pending = active();
    assertCurrent();
  }
  if (pending.length === 0) return true;
  const errors: unknown[] = [];
  let accepted = 0;
  for (const id of pending) {
    try {
      assertCurrent();
      await deps.cancel(id, "根任务完成门超时——残余子任务取消");
      accepted += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    assertCurrent();
    deps.bus.appendEvidence(
      rootTaskId,
      `完成门：${pending.length} 个残余子任务超时，取消请求受理 ${accepted}/${pending.length}（${pending.map((id) => id.slice(0, 8)).join("、")}）`,
    );
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0)
    throw errors.reduce((a, b) => scoutTaskFailure(a, b, "完成门残余取消请求存在未确认项"));
  return false;
}
