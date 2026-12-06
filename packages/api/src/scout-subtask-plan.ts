import { realpathSync } from "node:fs";
import type { DelegateBridge, PermissionMode } from "@codant/core/ant";
import type { ResolvedConfig } from "@codant/core/model";

import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import type { ScoutParentSource } from "./scout-source-parent.js";

type Input = Parameters<DelegateBridge["spawnSubtask"]>[0];
type Selection = Readonly<{
  version: 1;
  source: "subtask-check-selection";
  parentTaskId: string;
  parentKind: ScoutParentSource["kind"];
  selection: "inherited" | "explicit" | "answer";
  semanticRoot: string;
  configSource: string | null;
  deliverable: "workspace" | "answer";
  checkIds: readonly string[];
  parentCheckIds: readonly string[] | null;
  permissionCeiling: PermissionMode;
}>;
const selections = new WeakMap<HuntAcceptedTaskPlan, Selection>();

/** Selection records metadata only. The original frozen checker plan still authorizes every execution. */
export async function selectSubtaskPlan(
  input: Input,
  source: ScoutParentSource,
  permissionCeiling: PermissionMode,
  readConfig: () => Promise<ResolvedConfig>,
): Promise<{ plan: HuntAcceptedTaskPlan } | { reason: string }> {
  source.assertCurrent();
  const supplied = input.checkIds;
  if (
    supplied !== undefined &&
    (!Array.isArray(supplied) ||
      supplied.length < 1 ||
      supplied.length > 32 ||
      supplied.some(
        (id) => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(id),
      ) ||
      new Set(supplied).size !== supplied.length)
  )
    return { reason: "checkIds须为1至32个不同的可信检查ID" };
  const parent = source.huntPlan;
  if (parent !== undefined) HuntAcceptedTaskPlan.assert(parent);
  const answer = input.caste === "scout";
  const ids =
    supplied === undefined ? (answer ? [] : [...(parent?.checkIds ?? [])]) : [...supplied];
  if (source.kind === "hunt" && ids.length > 0 && parent === undefined)
    return { reason: "原围猎父没有品牌检查选择，不能补造子任务授权；保留原任务按ID核查" };
  if (parent !== undefined && supplied?.some((id) => !parent.checkIds.includes(id)))
    return { reason: "子任务checkIds不能超出原围猎父已选择集合；父最终整体检查保持不变" };
  let configSource: string | null = null;
  if (ids.length > 0 || !answer) {
    const config = await readConfig();
    source.assertCurrent();
    configSource = config.configSource;
    const root = realpathSync.native(source.semanticRoot);
    source.assertCurrent();
    const definitions = config.huntChecks ?? [];
    const authorized = (roots: readonly string[]): boolean => {
      for (const path of roots) {
        const project = realpathSync.native(path);
        source.assertCurrent();
        if (project === root) return true;
      }
      return false;
    };
    if (ids.length === 0) {
      if (source.kind === "hunt")
        return { reason: "原围猎父没有已选择检查；写子任务不能以零检查完成或补造选择" };
      const entries: string[] = [];
      let matching = 0;
      for (const definition of definitions) {
        if (!authorized(definition.project_roots)) continue;
        matching += 1;
        const entry = `${definition.id}:${definition.checker}`;
        if (Buffer.byteLength(entries.concat(entry).join(",")) <= 700) entries.push(entry);
      }
      return {
        reason: `写子任务缺少checkIds；请明确选择当前项目可信ID。可选(id:checker)：${entries.join(",") || "无"}；省略${matching - entries.length}项。配置hunt_checks只定义检查，不会自动选择或批准执行。`,
      };
    }
    for (const id of ids) {
      const definition = definitions.find((entry) => entry.id === id);
      if (definition === undefined || !authorized(definition.project_roots))
        return { reason: `检查ID ${id} 不存在或未授权当前语义项目根；未创建子任务依赖` };
    }
  }
  source.assertCurrent();
  const plan = HuntAcceptedTaskPlan.accept(
    {
      title: input.task,
      real: true,
      cwd: source.semanticRoot,
      deliverable: answer ? "answer" : "workspace",
      ...(ids.length === 0 ? {} : { checkIds: ids }),
    },
    permissionCeiling,
  );
  selections.set(
    plan,
    Object.freeze({
      version: 1,
      source: "subtask-check-selection",
      parentTaskId: source.taskId,
      parentKind: source.kind,
      selection: supplied === undefined ? (answer ? "answer" : "inherited") : "explicit",
      semanticRoot: source.semanticRoot,
      configSource,
      deliverable: plan.deliverable,
      checkIds: plan.checkIds,
      parentCheckIds: parent?.checkIds ?? null,
      permissionCeiling,
    }),
  );
  assertSubtaskPlanSource(plan, source, permissionCeiling);
  return { plan };
}

/** Recheck the original selection when the same active parent admits or retries its child. */
export function assertSubtaskPlanSource(
  plan: HuntAcceptedTaskPlan,
  source: ScoutParentSource,
  permissionCeiling: PermissionMode,
): void {
  source.assertCurrent();
  const selection = subtaskPlanEvidence(plan);
  if (
    selection.parentTaskId !== source.taskId ||
    selection.semanticRoot !== source.semanticRoot ||
    selection.permissionCeiling !== permissionCeiling
  )
    throw new Error("子任务计划不是同原父来源和权限上限");
}

export function subtaskPlanEvidence(plan: HuntAcceptedTaskPlan): Selection {
  HuntAcceptedTaskPlan.assert(plan);
  const source = selections.get(plan);
  if (source === undefined) throw new Error("子任务检查计划缺原选择来源，不能重新签发");
  return source;
}
