/**
 * /diff 的 api 侧封装（DDD30 D 组）：cli 经此调用 core workspaceDiff
 * （cli 不直连 core 的分层纪律；未来 daemon RPC 化预留同函数）。
 */
import { workspaceDiff } from "@codant/core/ant";
import type { WorkspaceDiffResult } from "@codant/core/ant";

export async function getWorkspaceDiff(
  workspaceRoot: string,
  opts: { path?: string } = {},
): Promise<WorkspaceDiffResult> {
  return workspaceDiff(workspaceRoot, opts);
}
