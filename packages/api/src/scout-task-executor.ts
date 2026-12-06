import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { AntRegistry, PermissionMode } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { ConfigError, loadProjectConfig } from "@codant/core/model";
import type { ModelClient } from "@codant/core/model";

import type { TaskExecutor } from "./connection-types.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { huntSubmitParamsSchema } from "./hunt-protocol.js";
import type { HuntSubmitParams } from "./hunt-protocol.js";
import type { ScoutRuntime } from "./scout.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import { scoutForeground } from "./scout-task-owner.js";

/** Admit the original host execution inside the initiating connection's approval context. */
export class ScoutTaskExecutor implements TaskExecutor {
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      runtime: ScoutRuntime;
      modelClient: ModelClient;
      registry: AntRegistry;
      history: ScoutTaskHistory;
    },
  ) {}

  get supportsPermissionCeiling(): boolean {
    return this.deps.runtime.supportsPermissionCeiling;
  }

  #assertAdmission(): void {
    this.deps.runtime.assertTaskAdmission();
    this.deps.history.assertReady();
    const capacity = this.deps.registry.capacityOf("worker");
    if (!capacity.totalFree || !capacity.slotsFree || !capacity.depthOk)
      throw new ConfigError("当前工蚁容量不足，任务未受理；请等待活动任务收束后重试。");
  }

  async submit(input: Parameters<TaskExecutor["submit"]>[0]): Promise<{
    taskId: string;
    rootTaskId: string;
  }> {
    this.#assertAdmission();
    const workspaceRoot = await realpath(resolve(input.cwd ?? process.cwd()));
    if (!(await stat(workspaceRoot)).isDirectory())
      throw new ConfigError("任务工作目录不是目录，任务未受理。");
    const project = await loadProjectConfig(join(workspaceRoot, "codant.toml"));
    const bound = await this.deps.modelClient.bind(project.castes?.worker);
    await this.deps.modelClient.resolveWebSearch(bound);
    this.#assertAdmission();
    const foreground = scoutForeground(this.deps.modelClient);
    try {
      const task = this.deps.bus.submit({
        title: input.title,
        ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
      });
      this.deps.runtime.runWorkerHunt(task.id, workspaceRoot, true);
      return { taskId: task.id, rootTaskId: task.rootTaskId };
    } finally {
      foreground.release();
    }
  }

  /** Admit an original strict host plan; retained input is never silently ignored. */
  async submitHunt(
    input: HuntSubmitParams,
    permissionCeiling?: PermissionMode,
  ): Promise<{ taskId: string; rootTaskId: string }> {
    const request = Object.freeze(huntSubmitParamsSchema.parse(input));
    if (request.checkIds !== undefined) Object.freeze(request.checkIds);
    const plan = HuntAcceptedTaskPlan.accept(request, permissionCeiling);
    HuntAcceptedTaskPlan.assert(plan);
    this.#assertAdmission();
    const workspaceRoot = await realpath(resolve(request.cwd ?? process.cwd()));
    if (!(await stat(workspaceRoot)).isDirectory())
      throw new ConfigError("任务工作目录不是目录，任务未受理。");
    const project = await loadProjectConfig(join(workspaceRoot, "codant.toml"));
    const bound = await this.deps.modelClient.bind(project.castes?.worker);
    await this.deps.modelClient.resolveWebSearch(bound);
    await this.deps.runtime.prepareHuntReuse(plan, workspaceRoot);
    const retained = HuntAcceptedTaskPlan.reuse(plan);
    try {
      this.#assertAdmission();
      HuntAcceptedTaskPlan.assert(plan);
      const foreground = scoutForeground(this.deps.modelClient);
      try {
        const task = this.deps.bus.submit({
          title: request.title,
          ...(request.acceptance === undefined ? {} : { acceptance: request.acceptance }),
          ...(plan.permissionCeiling === undefined
            ? {}
            : { permissionCeiling: plan.permissionCeiling }),
        });
        this.deps.runtime.runWorkerHunt(task.id, workspaceRoot, true, plan);
        return { taskId: task.id, rootTaskId: task.rootTaskId };
      } finally {
        foreground.release();
      }
    } catch (error) {
      if (retained !== undefined)
        try {
          await retained.finish();
        } catch (close) {
          throw new AggregateError([error, close], "新任务受理与原冷输入关闭均失败", {
            cause: error,
          });
        }
      throw error;
    }
  }
}
