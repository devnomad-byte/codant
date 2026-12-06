import { join } from "node:path";

/** Legacy shape retained for callers; it cannot carry the current hunt authority. */
export interface HuntWorktree {
  readonly taskId: string;
  readonly dir: string;
  readonly baseSha: string;
  readonly rootWorkspace: string;
}

export interface MergeBackResult {
  readonly ok: boolean;
  readonly conflicts: readonly string[];
  readonly diffBytes: number;
}

/** Location of legacy artifacts, retained for read-only inventory and compatibility. */
export function worktreeRoot(dataDir: string): string {
  return join(dataDir, "worktrees");
}

/** @deprecated Use the original Scout preparation with its issued snapshot and execution lease. */
export function prepareWorktree(
  taskId: string,
  rootWorkspace: string,
  dataDir: string,
): Promise<HuntWorktree | undefined> {
  void taskId;
  void rootWorkspace;
  void dataDir;
  return Promise.reject(new Error("旧worktree入口缺原执行权与完整基线；请使用围猎正式准备入口"));
}

/** @deprecated Integration requires the issued candidate, current action and explicit approval. */
export function mergeBack(wt: HuntWorktree): Promise<MergeBackResult> {
  void wt;
  return Promise.reject(new Error("旧载归入口缺原候选、动作与审批；成果保留，未修改用户现场"));
}

/** History is retained; this compatibility entry never dispatches filesystem or Git IO. */
export function cleanupWorktree(wt: HuntWorktree): Promise<void> {
  void wt;
  return Promise.reject(new Error("禁止自动清理围猎成果；请按原任务ID查询保留工件"));
}

/** Startup inventory is read-only; legacy directories never establish removal authority. */
export function cleanupOrphanWorktrees(
  rootWorkspace: string | undefined,
  dataDir: string,
): Promise<number> {
  void rootWorkspace;
  void dataDir;
  return Promise.reject(new Error("禁止启动时删除历史成果；请查询原任务及只读工件库存"));
}
