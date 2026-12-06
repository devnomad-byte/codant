import { resolve } from "node:path";

import { skillPackageContext } from "../context/skill-package-context.js";
import { filesystemPathKey } from "../platform.js";
import type { SkillsRuntimeConfig } from "../skills/index.js";
import type { SkillPublicationObserver } from "../skills/publication-state.js";
import { skillPackageSourceSchema, skillPublishInputSchema } from "../skills/package-tools.js";
import type { SkillPackageTools } from "../skills/package-tools.js";
import type { SkillGithubImporterHost } from "../skills/github-import-command.js";
import type { CommandActionDeps } from "./command-action.js";
import { checkPermission } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { executeSkillImportAction } from "./skill-import-action.js";
import { executeSkillPublishAction } from "./skill-publish-action.js";
import type { ToolResult } from "./tools.js";
import type { TaskToolCapture } from "./tool-step.js";

export interface SkillPackageActionDeps extends Omit<CommandActionDeps, "grants"> {
  readonly packages?: SkillPackageTools;
  readonly projectRoot: string;
  readonly dataDirectory?: string;
  readonly observer?: SkillPublicationObserver;
  readonly skillGithubImporterHost?: SkillGithubImporterHost;
  readonly getConfig: () => SkillsRuntimeConfig | undefined;
}

/** The exact two tools borrow original capabilities; unknown names receive no alias. */
export async function preflightSkillPackageAction(
  deps: SkillPackageActionDeps,
  name: string,
  args: string,
  taskId: string,
  mode: PermissionMode,
  isHumanTurn: boolean,
): Promise<ToolResult | undefined> {
  const refuse = (note: string): ToolResult => ({
    output: skillPackageContext({ status: "refused", note }),
    isError: true,
  });
  if (deps.packages === undefined) return refuse("当前技能管理工具不可用。");
  const rejected = await deps.packages.preflight(name, args);
  if (rejected !== undefined) return rejected;
  if (name === "publish_skill") {
    const input = skillPublishInputSchema.parse(JSON.parse(args));
    if (checkPermission(mode, "write_file") === "deny") return refuse("计划模式不允许发布技能。");
    if (deps.observer === undefined) return refuse("缺少同一宿主的发布观察器，未受理。");
    if (input.scope === "user") {
      const task = deps.bus.taskGet(taskId).task;
      if (
        !isHumanTurn ||
        task.parentTaskId !== undefined ||
        task.rootTaskId !== taskId ||
        deps.authority.modelContext(taskId) !== undefined ||
        deps.dataDirectory === undefined
      )
        return refuse("用户级发布仅当前用户根任务可审批；子任务和邮箱不能借用此授权。");
      if (deps.approvalHandler === undefined) return refuse("用户级发布需要当前原产品审批处理者。");
    } else {
      if (
        filesystemPathKey(resolve(deps.workspaceRoot)) !==
        filesystemPathKey(resolve(deps.projectRoot))
      )
        return refuse("执行工作区与语义项目根不同，不能跨工作树发布项目技能。");
      if (deps.authority.declarationGate(deps.workspaceRoot, [], true) !== undefined)
        return refuse("原任务声明不允许完整目录发布。");
    }
  } else {
    const source = skillPackageSourceSchema.parse(JSON.parse(args).source);
    if (
      source.kind === "github" &&
      (checkPermission(mode, "bash") === "deny" ||
        checkPermission(mode, "web_fetch") === "deny" ||
        deps.authority.declarationGate(deps.workspaceRoot, [], true) !== undefined)
    )
      return refuse("原模式或任务声明不允许固定联网导入。");
  }
  return undefined;
}

export async function executeSkillPackageAction(
  deps: SkillPackageActionDeps,
  name: string,
  args: string,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  isHumanTurn: boolean,
  capture: TaskToolCapture,
): Promise<ToolResult> {
  const rejected = await preflightSkillPackageAction(deps, name, args, taskId, mode, isHumanTurn);
  if (rejected !== undefined) return rejected;
  return deps.packages!.execute(name, args, {
    importGithub: (source, context, adopt) =>
      executeSkillImportAction(deps, source, taskId, generation, mode, context, adopt, (result) =>
        capture.capture(result),
      ),
    publish: (input, draft, baseline, context) =>
      executeSkillPublishAction(
        { ...deps, isHumanTurn },
        input,
        draft,
        baseline,
        taskId,
        generation,
        mode,
        context,
        (result) => capture.capture(result),
      ),
  });
}
