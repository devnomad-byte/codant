import type { ExecutionControl } from "./execution-state.js";
import type { OriginalDelegation, RetryAttempt } from "./delegation-facts.js";
import type { SessionSubmission } from "./session-submission.js";
import type { TaskPermissionCeiling } from "./task-permission-ceiling.js";

/** 任务卡与状态机（DDD 04 §4.1/§4.7）。 */
export const TASK_STATUSES = [
  "pending",
  "claimed",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export interface TaskLease {
  agentId: string;
  generation: number;
  expiresAt: number;
}

export interface TaskCard {
  readonly id: string;
  readonly rootTaskId: string;
  readonly parentTaskId?: string;
  /** Host creation provenance; never patched or exposed by TaskPublicView. */
  readonly originalDelegation?: OriginalDelegation;
  readonly retryAttempt?: RetryAttempt;
  readonly sessionSubmission?: SessionSubmission;
  /** Original root creation bound; descendants use the same root, never a mutable task view. */
  readonly permissionCeiling?: TaskPermissionCeiling;
  title: string;
  acceptance: string;
  status: TaskStatus;
  dependencies: string[];
  acceptanceMet: boolean;
  acceptanceEvidence?: string;
  acceptanceGeneration?: number;
  execution?: ExecutionControl;
  failure?: string;
  readonly createdAt: number;
  updatedAt: number;
  /** 内部：当前租约与世代计数（api 视图单独投影，不入 TaskCard 公共面）。 */
  lease?: TaskLease;
  nextGeneration: number;
}
