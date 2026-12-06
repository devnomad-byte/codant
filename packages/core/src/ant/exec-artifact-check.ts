import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";

import { parseUserConfig } from "../model/config.js";
import type { ResolvedConfig } from "../model/config.js";
import { ConfigError } from "../model/types.js";
import type { HuntCheckDefinition } from "../model/hunt-check-config.js";
import { filesystemPathKey } from "../platform.js";
import { matchesHuntArtifact } from "./hunt-check-artifact.js";
import { assertHuntCheckVersion } from "./hunt-check-files.js";
import type { HuntCheckFiles, HuntCheckInput } from "./hunt-check-files.js";
import type { ExecutionLease } from "./execution-lease.js";
import type {
  SessionHeadlessCompletion,
  SessionHeadlessUnverifiedReason,
} from "./session-types.js";
import type { TaskWriteReview } from "./task-change-query.js";
import { captureWriteRoot } from "./write-domain.js";
import type { WriteRoot } from "./write-domain.js";
import { observeExecWrites } from "./exec-write-observation.js";

type ArtifactCheck = Extract<HuntCheckDefinition, { checker: "artifact" }>;
const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

/** An expected selection failure whose message is safe to return before admission. */
export class ExecArtifactSelectionError extends ConfigError {}

/** Host-only selection from the daemon's trusted config, scoped to one new exec submission. */
export class ExecArtifactPlan {
  private constructor(
    private readonly config: HuntCheckInput,
    private readonly root: WriteRoot,
    private readonly checks: readonly ArtifactCheck[],
    readonly submissionId: string,
    readonly sha256: string,
  ) {}

  static async freeze(input: {
    config: ResolvedConfig;
    workspaceRoot: string;
    checkIds: readonly string[];
    submissionId: string;
    files: HuntCheckFiles;
    assertCurrent: () => void;
  }): Promise<ExecArtifactPlan> {
    const root = captureWriteRoot(input.workspaceRoot);
    const configured = resolve(input.config.configSource);
    const actual = await realpath(configured);
    input.assertCurrent();
    const rel = relative(root.physical, actual);
    if (
      filesystemPathKey(actual) !== filesystemPathKey(configured) ||
      rel === "" ||
      (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
    )
      throw new ExecArtifactSelectionError("exec 可信检查配置须是工作区外的原用户配置文件。");
    const { fact, bytes } = await input.files.capture(actual);
    if (fact.kind !== "file" || bytes === undefined)
      throw new Error("exec 可信检查缺少原用户配置。");
    const definitions = parseUserConfig(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      actual,
    ).hunt_checks;
    if (JSON.stringify(definitions ?? []) !== JSON.stringify(input.config.huntChecks ?? []))
      throw new Error("exec 受理期间可信检查配置变化。");
    const checks: ArtifactCheck[] = [];
    for (const id of input.checkIds) {
      const definition = definitions?.find((check) => check.id === id);
      if (definition === undefined)
        throw new ExecArtifactSelectionError(
          `用户配置中没有可信检查 ${id}，请核对 [[hunt_checks]]。`,
        );
      if (definition.checker !== "artifact")
        throw new ExecArtifactSelectionError(
          `检查 ${id} 需要围猎的沙箱检查器，exec 当前支持 artifact。`,
        );
      let authorized = false;
      for (const project of definition.project_roots) {
        const declared = captureWriteRoot(project);
        authorized =
          declared.key === root.key && declared.entity === root.entity && root.entity !== undefined;
        if (authorized) break;
      }
      if (!authorized)
        throw new ExecArtifactSelectionError(
          `检查 ${id} 未授权用于此工作区，请核对 project_roots。`,
        );
      checks.push(definition);
    }
    const plan = new ExecArtifactPlan(
      fact,
      root,
      checks,
      input.submissionId,
      digest([root.key, fact.sha256, input.submissionId, checks]),
    );
    plan.assertCurrent(input.workspaceRoot);
    return plan;
  }

  assertCurrent(workspaceRoot: string): void {
    const current = captureWriteRoot(workspaceRoot);
    if (current.key !== this.root.key || current.entity !== this.root.entity)
      throw new Error("exec 原检查工作区实体已变化。");
    assertHuntCheckVersion(this.config);
  }

  async verify(
    context: SessionHeadlessCompletion,
    source: TaskWriteReview,
  ): Promise<
    | { failure: SessionHeadlessUnverifiedReason }
    | { observationSHA256: string; checkIds: readonly string[]; assertVersions: () => void }
  > {
    const { entry, scout, execution, assertWorkspaceCurrent } = context;
    const workspaceRoot = entry.session.workspaceRoot;
    const covered = new Set(
      this.checks.flatMap((check) => check.conditions.map(({ path }) => path)),
    );
    const paths = new Set(source.files.map(({ path }) => path));
    const contentPaths = new Set(
      this.checks.flatMap((check) =>
        check.conditions
          .filter(({ kind }) => kind !== "absent" && kind !== "exists")
          .map(({ path }) => path),
      ),
    );
    const readResources = scout.readResources;
    if (
      readResources === undefined ||
      paths.size === 0 ||
      [...paths].some((path) => !covered.has(path)) ||
      [...covered].some((path) => !paths.has(path)) ||
      this.checks.some((check) => check.input_paths.some((path) => !paths.has(path)))
    )
      return { failure: "trusted_check_coverage_missing" };
    const readBytes = source.files.reduce(
      (bytes, file) => bytes + (contentPaths.has(file.path) ? (file.after?.bytes ?? 0) : 0),
      0,
    );
    if (readBytes > MAX_READ_BYTES) return { failure: "trusted_check_coverage_missing" };
    const assertCurrent = (): void => {
      assertWorkspaceCurrent();
      this.assertCurrent(workspaceRoot);
    };
    const observation = await observeExecWrites({
      workspaceRoot,
      files: source.files,
      signal: execution.signal,
      assertWorkspaceCurrent: assertCurrent,
      readResources,
      owner: scout,
      contentPaths,
    });
    if (!observation.matches) return { failure: "workspace_drift" };
    for (const check of this.checks) {
      const started = performance.now();
      let resumed = started;
      for (const condition of check.conditions) {
        if (performance.now() - resumed >= 12) {
          await setImmediate(undefined, { signal: execution.signal });
          assertCurrent();
          resumed = performance.now();
        }
        if (performance.now() - started >= check.timeout_ms)
          throw new ConfigError(`所选可信文件检查 ${check.id} 超时。`);
        const observed = observation.inputs.get(condition.path);
        if (condition.kind === "json" && (observed?.bytes?.length ?? 0) > MAX_JSON_BYTES)
          throw new ConfigError(`所选可信文件检查 ${check.id} 的单文件 JSON 超过 8 MiB。`);
        let matches = false;
        try {
          matches =
            observed !== undefined && matchesHuntArtifact(condition, observed.kind, observed.bytes);
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        }
        if (!matches) throw new ConfigError(`检查 ${check.id} 的 ${condition.kind} 条件失败。`);
      }
      if (performance.now() - started >= check.timeout_ms)
        throw new ConfigError(`所选可信文件检查 ${check.id} 超时。`);
    }
    const { assertVersions } = observation;
    const checkIds = this.checks.map(({ id }) => id);
    return { observationSHA256: observation.sha256, checkIds, assertVersions };
  }
}

/** A pass from file checks is usable only by the original execution and selection. */
export class ExecArtifactVerification {
  readonly #execution: ExecutionLease;
  readonly #plan: ExecArtifactPlan;
  readonly #assertVersions: () => void;
  private constructor(
    execution: ExecutionLease,
    plan: ExecArtifactPlan,
    assertVersions: () => void,
    readonly evidence: string,
  ) {
    this.#execution = execution;
    this.#plan = plan;
    this.#assertVersions = assertVersions;
    Object.freeze(this);
  }

  static async check(
    plan: ExecArtifactPlan,
    context: SessionHeadlessCompletion,
    source: TaskWriteReview,
  ): Promise<{ proof: ExecArtifactVerification } | { failure: SessionHeadlessUnverifiedReason }> {
    const activity = context.execution.activity;
    if (
      activity.effects.length !== 1 ||
      activity.effects[0] !== "file" ||
      activity.failedEffects !== 0 ||
      activity.unknownEffects !== 0 ||
      activity.unclassifiedCalls !== 0 ||
      activity.approvalDenied
    )
      return { failure: "trusted_check_coverage_missing" };
    const result = await plan.verify(context, source);
    if ("failure" in result) return result;
    return {
      proof: new ExecArtifactVerification(
        context.execution,
        plan,
        result.assertVersions,
        JSON.stringify({
          version: 1,
          source: "exec-artifact-check",
          taskId: context.task.id,
          agentId: context.scout.id,
          generation: context.execution.generation,
          checkIds: result.checkIds,
          planSHA256: plan.sha256,
          fileChangeSourceSHA256: source.sourceSHA256,
          observedFileSHA256: result.observationSHA256,
        }),
      ),
    };
  }

  static assertFor(
    proof: ExecArtifactVerification,
    execution: ExecutionLease,
    plan: ExecArtifactPlan,
  ): void {
    if (execution !== proof.#execution || plan !== proof.#plan)
      throw new Error("exec 检查凭据不属于本次原任务。");
    execution.assertCurrent();
    proof.#assertVersions();
  }
}
