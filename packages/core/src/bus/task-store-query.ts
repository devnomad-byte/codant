import type { TaskCard } from "./task.js";
import { validateDelegationTree } from "./delegation-facts.js";
import { BusError } from "./signals.js";
import type { Signal } from "./signals.js";
import type { TaskStore } from "./task-store.js";
import { taskView } from "./views.js";
import type { TaskPublicView } from "./views.js";

function compare(a: TaskCard, b: TaskCard): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/** Bounded candidates preserve the existing JS ordering without loading the full task history. */
export function taskListFromStore(
  store: TaskStore,
  cursor?: string,
  limit = 20,
): { data: TaskPublicView[]; nextCursor?: string } {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Invalid task list limit");
  if (cursor === "") return { data: [] };
  const anchor = cursor === undefined ? undefined : store.getProjection("task", cursor);
  if (cursor !== undefined && anchor?.kind !== "task") return { data: [] };
  const candidates: TaskCard[] = [];
  let afterRowid = 0;
  let seenCursor = false;
  for (;;) {
    const page = store.scanProjections("task", afterRowid, 128);
    for (const { rowid, projection } of page) {
      afterRowid = rowid;
      if (projection.kind !== "task") throw new Error("Invalid task projection kind");
      const task = projection.value;
      if (task.id === cursor) {
        seenCursor = true;
        continue;
      }
      if (anchor?.kind === "task") {
        const order = compare(task, anchor.value);
        // Equal collation keys still follow insertion order, including across scan pages.
        if (order < 0 || (order === 0 && !seenCursor)) continue;
      }
      const index = candidates.findIndex((candidate) => compare(task, candidate) < 0);
      if (index < 0) {
        if (candidates.length <= limit) candidates.push(task);
      } else {
        if (candidates.length > limit) candidates.pop();
        candidates.splice(index, 0, task);
      }
    }
    if (page.length < 128) break;
  }
  if (anchor !== undefined && !seenCursor)
    throw new Error("Task cursor missing from projection scan");
  const result: { data: TaskPublicView[]; nextCursor?: string } = {
    data: candidates.slice(0, limit).map(taskView),
  };
  const last = candidates[limit - 1];
  if (candidates.length > limit && last !== undefined) result.nextCursor = last.id;
  return result;
}

/** Validate the whole selected root before returning any cold task cards. */
export function taskTreeFromStore(store: TaskStore, taskId: string): TaskCard[] {
  const requested = taskId === "" ? undefined : store.getProjection("task", taskId);
  if (requested === undefined) throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
  if (requested.kind !== "task") throw new Error("Invalid task tree projection");
  const rootId = requested.value.rootTaskId;
  const root = store.getProjection("task", rootId);
  if (
    root?.kind !== "task" ||
    root.value.rootTaskId !== rootId ||
    root.value.parentTaskId !== undefined
  ) {
    throw new Error(`Invalid task tree root '${rootId}'`);
  }
  const tasks = new Map<string, TaskCard>();
  let afterRowid = 0;
  for (;;) {
    const page = store.scanProjections("task", afterRowid, 128);
    for (const { rowid, projection } of page) {
      afterRowid = rowid;
      if (projection.kind !== "task") throw new Error("Invalid task tree projection");
      if (projection.value.rootTaskId === rootId) tasks.set(projection.value.id, projection.value);
    }
    if (page.length < 128) break;
  }
  if (!tasks.has(rootId) || !tasks.has(taskId)) throw new Error("Incomplete task tree scan");
  validateDelegationTree(tasks);
  const children = new Map<string, string[]>();
  for (const task of tasks.values()) {
    if (task.id === rootId) continue;
    if (task.parentTaskId === undefined || !tasks.has(task.parentTaskId)) {
      throw new Error(`Invalid task tree parent for '${task.id}'`);
    }
    const siblings = children.get(task.parentTaskId) ?? [];
    siblings.push(task.id);
    children.set(task.parentTaskId, siblings);
  }
  const reached = new Set<string>();
  const pending = [rootId];
  for (const id of pending) {
    if (reached.has(id)) throw new Error("Cyclic task tree");
    reached.add(id);
    for (const child of children.get(id) ?? []) pending.push(child);
  }
  if (reached.size !== tasks.size) throw new Error("Disconnected or cyclic task tree");
  return [...tasks.values()];
}

/** One scan groups complete signal history for all requested tasks, without caching it. */
export function signalsFromStore(
  store: TaskStore,
  taskIds: ReadonlySet<string>,
): Map<string, Signal[]> {
  const signals = new Map<string, Signal[]>();
  for (const id of taskIds) signals.set(id, []);
  let afterRowid = 0;
  for (;;) {
    const page = store.scanProjections("signal", afterRowid, 128);
    for (const { rowid, projection } of page) {
      afterRowid = rowid;
      if (projection.kind !== "signal") throw new Error("Invalid signal projection kind");
      signals.get(projection.value.taskId)?.push(projection.value);
    }
    if (page.length < 128) break;
  }
  return signals;
}
