import { constrainPermissionMode, HuntRetainedArtifactLoader } from "@codant/core/ant";
import type { HuntColdArtifactInput, PermissionMode } from "@codant/core/ant";
import { huntSubmitParamsSchema } from "./hunt-protocol.js";
import type { HuntSubmitParams } from "./hunt-protocol.js";

/** Host-owned immutable request selection; original execution and artifact issuers still authorize IO. */
export class HuntAcceptedTaskPlan {
  static readonly #issued = new WeakSet<HuntAcceptedTaskPlan>();
  static readonly #reuse = new WeakMap<HuntAcceptedTaskPlan, HuntColdArtifactInput>();
  readonly source = "accepted-hunt-request";
  readonly version = 1;
  readonly deliverable: "workspace" | "answer";
  readonly checkIds: readonly string[];
  readonly fromTaskId?: string;
  readonly fromArtifactId?: string;
  declare readonly permissionCeiling?: PermissionMode;

  private constructor(input: HuntSubmitParams, permissionCeiling?: PermissionMode) {
    if (permissionCeiling !== undefined)
      this.permissionCeiling = constrainPermissionMode(permissionCeiling, permissionCeiling);
    this.deliverable = input.deliverable ?? "workspace";
    this.checkIds = Object.freeze([...(input.checkIds ?? [])]);
    if (input.fromTaskId !== undefined) this.fromTaskId = input.fromTaskId;
    if (input.fromArtifactId !== undefined) this.fromArtifactId = input.fromArtifactId;
    HuntAcceptedTaskPlan.#issued.add(this);
    Object.freeze(this);
  }

  static assert(plan: HuntAcceptedTaskPlan): void {
    if (!this.#issued.has(plan)) throw new Error("围猎计划缺原宿主受理来源");
  }

  static bindReuse(plan: HuntAcceptedTaskPlan, input: HuntColdArtifactInput): void {
    this.assert(plan);
    HuntRetainedArtifactLoader.assert(input);
    if (
      plan.fromTaskId !== input.origin.taskId ||
      (plan.fromArtifactId !== undefined && plan.fromArtifactId !== input.origin.artifactId) ||
      this.#reuse.has(plan)
    )
      throw new Error("冷输入不能替换原显式计划选择");
    this.#reuse.set(plan, input);
  }
  static reuse(plan: HuntAcceptedTaskPlan): HuntColdArtifactInput | undefined {
    this.assert(plan);
    const input = this.#reuse.get(plan);
    if (plan.fromTaskId !== undefined && input === undefined)
      throw new Error("显式冷成果选择尚未完整读取，未执行任务");
    if (input !== undefined) HuntRetainedArtifactLoader.assert(input);
    return input;
  }
  static accept(input: HuntSubmitParams, permissionCeiling?: PermissionMode): HuntAcceptedTaskPlan {
    return new HuntAcceptedTaskPlan(huntSubmitParamsSchema.parse(input), permissionCeiling);
  }
}
