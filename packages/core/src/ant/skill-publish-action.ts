import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";

import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ActionIdentity, ActionPermit } from "../bus/action-commands.js";
import { skillPackageContext } from "../context/skill-package-context.js";
import type { SkillPackageContext } from "../context/skill-package-context.js";
import { filesystemPathKey } from "../platform.js";
import { assertSkillPackageSnapshot, skillPackagePath } from "../skills/bundle-read.js";
import type { SkillPackageSnapshot } from "../skills/bundle-read.js";
import {
  makeSkillBundle,
  mergeSkillBundle,
  skillBundleDocument,
  SkillPackageError,
} from "../skills/bundle.js";
import { discoverSkills } from "../skills/discovery.js";
import type { SkillsRuntimeConfig } from "../skills/index.js";
import { projectSkillsDir, userSkillsDir } from "../skills/model.js";
import { readPublishedSkillPackage } from "../skills/publication-state.js";
import { skillPublishInputSchema } from "../skills/package-tools.js";
import type {
  SkillPackageBaseline,
  SkillPackageDraft,
  SkillPublishInput,
} from "../skills/package-tools.js";
import type { SkillPublicationObserver } from "../skills/publication-state.js";
import { assertSkillRead, SkillReadInterruption } from "../skills/read.js";
import type { SkillReadContext } from "../skills/read.js";
import { checkPermission } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { SkillPublicationTransaction, skillPublishPaths } from "./skill-publish-state.js";
import type { SkillPublishPaths } from "./skill-publish-state.js";
import { ToolReadFailure } from "./tool-read.js";
import type { ToolResult } from "./tools.js";
import type { ApprovalHandler } from "./worker.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";

export interface SkillPublishActionDeps {
  readonly bus: PheromoneBus;
  readonly id: string;
  readonly workspaceRoot: string;
  readonly projectRoot: string;
  readonly dataDirectory?: string;
  readonly observer?: SkillPublicationObserver;
  readonly authority: WorkerWriteAuthority;
  readonly activity?: number;
  readonly signal: AbortSignal | undefined;
  readonly approvalHandler: ApprovalHandler | undefined;
  readonly isHumanTurn: boolean;
  readonly getConfig: () => SkillsRuntimeConfig | undefined;
}

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function publishedStatus(
  deps: SkillPublishActionDeps,
  input: SkillPublishInput,
  draft: SkillPackageDraft,
  paths: SkillPublishPaths,
  context: SkillReadContext,
): Promise<SkillPackageContext["status"]> {
  const cfg = deps.getConfig();
  const discovery = await discoverSkills(deps.projectRoot, {
    enabled: true,
    ...(cfg?.disabled === undefined ? {} : { disabled: cfg.disabled }),
    ...(deps.dataDirectory === undefined ? {} : { dataDirectory: deps.dataDirectory }),
    readContext: context,
  });
  assertSkillRead(context);
  const own = discovery.all.find(
    (entry) =>
      entry.name === draft.name &&
      entry.scope === input.scope &&
      entry.source !== undefined &&
      filesystemPathKey(entry.source.skillRoot) === filesystemPathKey(paths.target),
  );
  if (
    own === undefined ||
    discovery.diagnostics.some((entry) => entry.name === draft.name && entry.scope === input.scope)
  )
    return "published-unconfirmed";
  if (cfg?.enabled !== true || (cfg.disabled ?? []).includes(draft.name))
    return "published-disabled";
  const winner = discovery.skills.find((entry) => entry.name === draft.name);
  if (winner === undefined) return "published-unconfirmed";
  return winner.scope === input.scope &&
    winner.source !== undefined &&
    filesystemPathKey(winner.source.skillRoot) === filesystemPathKey(paths.target)
    ? "published-available"
    : "published-overridden";
}

/** A package capability never authorizes ordinary tools outside their original workspace. */
export async function executeSkillPublishAction(
  deps: SkillPublishActionDeps,
  input: SkillPublishInput,
  draft: SkillPackageDraft,
  baseline: SkillPackageBaseline | undefined,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  context: SkillReadContext,
  capture?: (result: ToolResult) => void,
): Promise<ToolResult> {
  let identity: ActionIdentity | undefined;
  let paths: SkillPublishPaths | undefined;
  let transaction: SkillPublicationTransaction | undefined;
  let began = false;
  let scopeReady = false;
  let outcome: "succeeded" | "failed" | "unknown" = "failed";
  let primary: unknown;
  let propagate = false;
  let result: ToolResult | undefined;
  let bundle = draft.bundle;
  const cfg = deps.getConfig();
  const metadata = (status: SkillPackageContext["status"], note: string): string =>
    skillPackageContext({
      status,
      note,
      name: draft.name,
      packageId: draft.id,
      scope: input.scope,
      bundleVersion: bundle.version,
      entries: bundle.entries.length,
      bytes: bundle.bytes,
      origin: draft.origin,
      ...(identity === undefined ? {} : { actionId: identity.actionId }),
      phase: transaction?.phase ?? "not-dispatched",
      ...(paths === undefined
        ? {}
        : {
            locations: {
              target: paths.target,
              stage: paths.stage,
              history: paths.history,
              ...(draft.importStage === undefined ? {} : { importStage: draft.importStage }),
            },
          }),
    });
  try {
    skillPublishInputSchema.parse(input);
    assertSkillRead(context);
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    if (mode === "plan" || checkPermission(mode, "write_file") === "deny")
      throw new SkillPackageError("plan-write-denied");
    if (deps.observer === undefined) throw new SkillPackageError("publication-observer-required");
    const task = deps.bus.taskGet(taskId).task;
    if (input.scope === "user") {
      if (
        !deps.isHumanTurn ||
        task.parentTaskId !== undefined ||
        task.rootTaskId !== taskId ||
        deps.authority.modelContext(taskId) !== undefined
      )
        throw new SkillPackageError("user-root-human-required");
      if (deps.dataDirectory === undefined)
        throw new SkillPackageError("host-data-directory-unavailable");
    } else {
      if (
        filesystemPathKey(resolve(deps.workspaceRoot)) !==
        filesystemPathKey(resolve(deps.projectRoot))
      )
        throw new SkillPackageError("project-execution-root-required");
      const denied = deps.authority.declarationGate(deps.workspaceRoot, [], true);
      if (denied !== undefined) throw new SkillPackageError("project-directory-declaration-denied");
    }
    const anchor = resolve(input.scope === "project" ? deps.projectRoot : deps.dataDirectory!);
    const physical = await skillPackagePath(anchor, anchor, context);
    assertSkillRead(context);
    const anchorInfo = await lstat(anchor, { bigint: true });
    assertSkillRead(context);
    if (!anchorInfo.isDirectory() || anchorInfo.isSymbolicLink())
      throw new SkillPackageError("publication-anchor-invalid");
    const namespace =
      input.scope === "project" ? projectSkillsDir(physical) : userSkillsDir(physical);
    const actionId = randomUUID();
    paths = skillPublishPaths(physical, namespace, draft.name, actionId);
    const incoming = makeSkillBundle(draft.bundle.entries);
    const document = skillBundleDocument(incoming);
    if (
      incoming.version !== draft.bundle.version ||
      !document.ok ||
      document.value.name !== draft.name
    )
      throw new SkillPackageError("publication-draft-invalid");
    const guarded: SkillReadContext = {
      ...context,
      assertCurrent: () => {
        assertSkillRead(context);
        deps.signal?.throwIfAborted();
        if (deps.getConfig() !== cfg) throw new SkillPackageError("publication-config-changed");
        if (identity !== undefined && began) deps.bus.assertAction(taskId, identity);
        else deps.bus.assertExecution(taskId, deps.id, generation);
        const now = lstatSync(anchor, { bigint: true });
        if (
          !now.isDirectory() ||
          now.isSymbolicLink() ||
          now.dev !== anchorInfo.dev ||
          now.ino !== anchorInfo.ino ||
          filesystemPathKey(realpathSync(anchor)) !== filesystemPathKey(physical)
        )
          throw new SkillPackageError("publication-anchor-changed");
        if (input.scope === "project") {
          const denied = scopeReady
            ? deps.authority.scopeGate(taskId, generation, deps.workspaceRoot, [], true)
            : deps.authority.declarationGate(deps.workspaceRoot, [], true);
          if (denied !== undefined) throw new SkillPackageError("project-write-scope-denied");
        } else if (
          !deps.isHumanTurn ||
          deps.authority.modelContext(taskId) !== undefined ||
          deps.bus.taskGet(taskId).task.parentTaskId !== undefined ||
          deps.bus.taskGet(taskId).task.rootTaskId !== taskId
        )
          throw new SkillPackageError("user-root-human-required");
      },
    };
    let old: SkillPackageSnapshot | undefined;
    if (input.operation === "update") {
      if (
        baseline === undefined ||
        baseline.version !== input.expectedBundleVersion ||
        filesystemPathKey(baseline.root) !== filesystemPathKey(paths.target) ||
        filesystemPathKey(baseline.anchor) !== filesystemPathKey(anchor)
      )
        throw new SkillPackageError("publication-baseline-required");
      old = await readPublishedSkillPackage(physical, paths.namespace, draft.name, guarded);
      if (old.bundle.version !== baseline.version)
        throw new SkillPackageError("publication-version-conflict");
      await assertSkillPackageSnapshot(baseline, guarded);
      bundle = mergeSkillBundle(old.bundle, incoming);
    } else {
      assertSkillRead(guarded);
      try {
        await lstat(paths.target, { bigint: true });
        assertSkillRead(guarded);
        throw new SkillPackageError("publication-target-exists");
      } catch (error) {
        if (!absent(error)) throw error;
        assertSkillRead(guarded);
      }
      bundle = incoming;
    }
    const logicalNamespace =
      input.scope === "project" ? projectSkillsDir(anchor) : userSkillsDir(anchor);
    const logical = skillPublishPaths(anchor, logicalNamespace, draft.name, actionId);
    const resources = [
      ...new Set(
        [
          paths.target,
          paths.stage,
          paths.history,
          paths.action,
          paths.pointer,
          logical.target,
          logical.stage,
          logical.history,
          logical.action,
          logical.pointer,
        ].map(filesystemPathKey),
      ),
    ];
    identity = {
      actionId,
      agentId: deps.id,
      generation,
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify([
            "publish_skill",
            input.scope,
            input.operation,
            logical.target,
            paths.target,
            incoming.version,
            bundle.version,
            baseline?.version ?? null,
            generation,
          ]),
        )
        .digest("hex"),
    };
    const intent = Buffer.from(
      JSON.stringify({
        version: 1,
        ...identity,
        taskId,
        scope: input.scope,
        operation: input.operation,
        name: draft.name,
        target: logical.target,
        physicalTarget: paths.target,
        sourceBundleVersion: incoming.version,
        bundleVersion: bundle.version,
        baselineVersion: baseline?.version ?? null,
        origin: draft.origin,
      }) + "\n",
    );
    if (intent.length > 8192) throw new SkillPackageError("publication-intent-limit");
    const permission = input.scope === "user" ? "ask" : checkPermission(mode, "write_file");
    let permit: ActionPermit = { kind: "policy" };
    if (permission === "ask") {
      if (deps.approvalHandler === undefined)
        throw new SkillPackageError("publication-approval-required");
      const approvalId = randomUUID();
      const decision = await deps.approvalHandler({
        approvalId,
        tool: "publish_skill",
        path: logical.target,
        preview: JSON.stringify({
          scope: input.scope,
          operation: input.operation,
          name: draft.name,
          origin: draft.origin,
          target: logical.target,
          physicalTarget: paths.target,
          sourceBundleVersion: incoming.version,
          bundleVersion: bundle.version,
          baselineVersion: baseline?.version ?? null,
          entries: bundle.entries.length,
          bytes: bundle.bytes,
          paths: bundle.entries.slice(0, 16).map((entry) => entry.path),
          pathsTruncated: bundle.entries.length > 16,
          note: "仅本次完整包发布；旧版本和未覆盖资源保留，不自动启用或授予普通工具跨工作区权限。",
        }),
        execution: {
          ...identity,
          taskId,
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        },
      });
      if (decision === "denied") throw new SkillPackageError("publication-denied");
      if (decision === "abort")
        throw new SkillReadInterruption(new Error("技能发布审批已中止（Abort，来源未确认）"));
      permit = { kind: "approval", approvalId };
    }
    scopeReady = true;
    assertSkillRead(guarded);
    if (old !== undefined) await assertSkillPackageSnapshot(old, guarded);
    deps.bus.beginAction(
      taskId,
      {
        ...identity,
        kind: "file",
        resources: resources.map((key) => ({
          kind: "path",
          key,
          scope:
            key === filesystemPathKey(paths!.pointer) || key === filesystemPathKey(logical.pointer)
              ? "file"
              : "tree",
        })),
      },
      permit,
    );
    began = true;
    transaction = new SkillPublicationTransaction(
      paths,
      actionId,
      draft.name,
      guarded,
      deps.observer,
    );
    deps.authority.recordEffect(
      taskId,
      generation,
      "skill-publish",
      identity.actionId,
      deps.activity,
    );
    const stage = await transaction.prepare(bundle, intent);
    if (old !== undefined) await assertSkillPackageSnapshot(old, guarded);
    await assertSkillPackageSnapshot(stage, guarded);
    await transaction.pending();
    await assertSkillPackageSnapshot(stage, guarded);
    await transaction.commit(bundle, old);
    let status: SkillPackageContext["status"];
    try {
      status = await publishedStatus(deps, input, draft, paths, guarded);
    } catch (error) {
      if (
        error instanceof ToolReadFailure ||
        error instanceof SkillReadInterruption ||
        error instanceof BusStorageError
      )
        throw error;
      status = "published-unconfirmed";
    }
    outcome = "succeeded";
    result = {
      output: metadata(
        status,
        status === "published-available"
          ? "完整技能已发布并由真实发现取得；原审批不授予其它目录权限。"
          : status === "published-disabled"
            ? "完整技能已发布，当前全局或本名禁用；未自动启用。"
            : status === "published-overridden"
              ? "完整技能已发布，真实发现由更高scope同名技能覆盖。"
              : "完整目标与complete已确认，但重新发现可用性未确认；保留材料，不要盲目重试。",
      ),
      isError: status === "published-unconfirmed",
    };
  } catch (error) {
    primary = error;
    propagate = error instanceof BusStorageError || error instanceof SkillReadInterruption;
    outcome =
      error instanceof SkillPackageError ||
      (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST"
        ? "failed"
        : "unknown";
    const published = transaction?.complete === true;
    result = {
      output: metadata(
        published
          ? "published-unconfirmed"
          : began
            ? outcome === "unknown"
              ? "unknown"
              : "failed"
            : "refused",
        published
          ? "完整发布事实已确认，后续IO或执行权未确认；保留原材料，请勿重试。"
          : "技能发布未完整确认；现存stage/history/target材料保留，位置仅供核查，不证明全部已创建。请勿盲目重试。",
      ),
      isError: true,
      ...(error instanceof ToolReadFailure
        ? {
            readFailure: {
              kind:
                error.confirmClose === undefined
                  ? ("unavailable" as const)
                  : ("unconfirmed" as const),
              cause: error.cause,
              ...(error.confirmClose === undefined ? {} : { confirmClose: error.confirmClose }),
            },
          }
        : {}),
    };
  }
  if (result === undefined) throw new Error("技能发布未生成最终回执");
  let captureFailure: unknown;
  let captureFailed = false;
  try {
    capture?.(result);
  } catch (error) {
    captureFailed = true;
    captureFailure = error;
  }
  if (began && identity !== undefined) {
    try {
      deps.authority.recordEffectOutcome(identity.actionId, outcome);
      deps.bus.settleAction(taskId, {
        ...identity,
        outcome,
        message: "Skill publication " + (transaction?.phase ?? "unconfirmed"),
      });
    } catch (storage) {
      throw new BusStorageError(
        primary === undefined && !captureFailed
          ? storage
          : new AggregateError(
              [
                ...(primary === undefined ? [] : [primary]),
                ...(captureFailed ? [captureFailure] : []),
                storage,
              ],
              "技能发布原失败及动作结算未确认",
              { cause: primary ?? captureFailure },
            ),
      );
    }
  }
  if (captureFailed)
    throw new SkillReadInterruption(
      primary === undefined
        ? captureFailure
        : new AggregateError([primary, captureFailure], "技能发布及原结果保存未确认", {
            cause: primary,
          }),
    );
  if (propagate) throw primary;
  return result;
}
