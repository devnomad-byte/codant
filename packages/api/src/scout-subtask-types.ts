import type { AntKind, HuntWorktree, PermissionMode, WriteDomain } from "@codant/core/ant";
import type { ScoutParentSource } from "./scout-source-parent.js";
import type { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";

/** Original host decompose and isolated source. Not permission to publish memory. */
export type ChildProjectMemorySource = Readonly<{
  version: 1;
  scope: string;
  parentTaskId: string;
  parentAgentId: string;
  parentGeneration: number;
  parentArtifactId: string;
  childTaskId: string;
  intentId: string;
  callId: string;
  argumentsSHA256: string;
}>;

/** Actual Root/Queue/Cancel/Worker submission protocol retains the same original parent issuer. */
export type SubtaskMeta = {
  readonly turns: number;
  readonly parentAntId: string;
  parentTaskId: string;
  sessionRootTaskId?: string;
  caste: string;
  kind: AntKind;
  files: string[];
  workspaceRoot: string;
  readonly writeDomain: WriteDomain;
  readonly permissionCeiling: PermissionMode;
  readonly parentSource: ScoutParentSource;
  /** Legacy absent plans are queryable, never reconstructed as a new retry authorization. */
  readonly huntPlan?: HuntAcceptedTaskPlan;
  parentSignal: AbortSignal | undefined;
  /** 历史字段仅供来源兼容；真实派发不读取此字段或原地回退。 */
  worktree?: HuntWorktree;
};

export type SubtaskDispatch = (
  taskId: string,
  meta: SubtaskMeta,
  opts?: { initialMessage?: string },
) => Promise<void>;
export type SubtaskContext = { dispatch: SubtaskDispatch; assertCurrent: () => void };
