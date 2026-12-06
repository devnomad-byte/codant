import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import type { ActionPermit, ActionReceipt } from "../bus/action-commands.js";
import { BusStorageError } from "../bus/command-draft.js";
import { skillPackageContext } from "../context/skill-package-context.js";
import { skillAssetDigest, SkillPackageError } from "../skills/bundle.js";
import {
  assertSkillPackageSnapshot,
  readSkillPackage,
  readSkillPackageFile,
} from "../skills/bundle-read.js";
import type { SkillPackageSnapshot } from "../skills/bundle-read.js";
import {
  GithubSkillImportInputSchema,
  GithubSkillImportManifestSchema,
  GithubSkillImportReceiptSchema,
  skillImportProxy,
} from "../skills/github-package.js";
import { getSkillGithubImportCommand } from "../skills/github-import-command.js";
import type { SkillGithubImporterHost } from "../skills/github-import-command.js";
import type { SkillPackageSource } from "../skills/package-tools.js";
import { assertSkillRead, SkillReadInterruption } from "../skills/read.js";
import type { SkillReadContext } from "../skills/read.js";
import type { CommandActionDeps } from "./command-action.js";
import { checkPermission } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { ToolReadFailure } from "./tool-read.js";
import type { ToolResult } from "./tools.js";

type ImportedPackage = {
  snapshot: SkillPackageSnapshot;
  commit: string;
  importStage: string;
  actionId: string;
};
type ImportDeps = Omit<CommandActionDeps, "grants"> & {
  readonly skillGithubImporterHost?: SkillGithubImporterHost;
};

/** The fixed importer is dispatched only through the original policy, approval and OS sandbox. */
export async function executeSkillImportAction(
  deps: ImportDeps,
  source: Extract<SkillPackageSource, { kind: "github" }>,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  context: SkillReadContext,
  adopt: (imported: ImportedPackage) => ToolResult,
  capture?: (result: ToolResult) => void,
): Promise<ToolResult> {
  const refused = (note: string): ToolResult => ({
    output: skillPackageContext({ status: "refused", note, origin: source }),
    isError: true,
  });
  const network = deps.network;
  const assertCurrent = (): void => {
    assertSkillRead(context);
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    network?.assertCurrent();
  };
  assertCurrent();
  if (network?.policy.mode === "off") return refused("当前网络政策为 off，技能导入未派发。");
  if (checkPermission(mode, "bash") === "deny" || checkPermission(mode, "web_fetch") === "deny")
    return refused("当前权限禁止联网技能导入，未派发。");
  const declared = deps.authority.declarationGate(deps.workspaceRoot, [], true);
  if (declared !== undefined) return refused("原任务声明不允许目录写入及固定导入器执行。");
  const command = getSkillGithubImportCommand(deps.skillGithubImporterHost);
  if (command === undefined) return refused("当前宿主缺少已核固定技能导入入口。");
  const proxyEnv = Object.fromEntries(
    Object.entries(
      network === undefined ? (deps.proxyEnv ?? {}) : network.binding.environment,
    ).filter(([key]) => /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)),
  );
  try {
    if (network?.policy.mode !== "full") skillImportProxy(proxyEnv);
  } catch {
    return refused("原受限网络代理不可用；未派发或改用宿主网络。");
  }
  const root = resolve(deps.workspaceRoot),
    physical = realpathSync(root),
    actionId = randomUUID();
  const input = GithubSkillImportInputSchema.parse({
    version: 1,
    actionId,
    workspaceRoot: physical,
    repo: source.repo,
    ref: source.ref,
    path: source.path,
    ...(network === undefined
      ? {}
      : {
          network: {
            mode: network.policy.mode,
            ownerId: network.ownerId,
            policyId: network.policyId,
          },
        }),
    ...((process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN) === undefined
      ? {}
      : { token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN }),
  });
  const identity = {
    actionId,
    agentId: deps.id,
    generation,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(["skill-import", command.argv, root, physical, input, proxyEnv]))
      .digest("hex"),
  };
  const policy = await deps.bashPolicy();
  assertCurrent();
  const verdict = policy.checkArgv(command.argv, mode);
  if (verdict.decision === "forbidden") return refused("固定技能导入器被原命令策略拒绝。");
  let permit: ActionPermit = { kind: "policy" };
  if (
    checkPermission(mode, "bash") === "ask" ||
    checkPermission(mode, "web_fetch") === "ask" ||
    verdict.requiresApproval
  ) {
    if (deps.approvalHandler === undefined) return refused("固定联网导入需要原审批处理者。");
    const approvalId = randomUUID();
    assertCurrent();
    const decision = await deps.approvalHandler({
      approvalId,
      tool: "inspect_skill_package",
      path: `${source.repo}@${source.ref}/${source.path}`,
      preview:
        "仅GitHub官方API HTTPS GET，固定提交完整目录进入本工作区专用导入材料；不安装或启用。",
      execution: {
        ...identity,
        taskId,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
    });
    assertCurrent();
    if (decision !== "approved" && decision !== "approved_for_session")
      return refused("技能导入审批未通过，未派发；不要绕过或盲目重试。");
    permit = { kind: "approval", approvalId };
  }
  assertCurrent();
  const scoped = deps.authority.scopeGate(taskId, generation, root, [], true);
  if (scoped !== undefined) return refused("原工作区写域有冲突，未派发。");
  deps.bus.beginAction(
    taskId,
    {
      ...identity,
      kind: "bash",
      resources: [
        ...new Set([root, physical].map((path) => path.replaceAll(sep, "/").toLowerCase())),
      ].map((key) => ({ kind: "path" as const, key, scope: "tree" as const })),
    },
    permit,
  );
  let phase = "authorized",
    entered = false,
    guardFailed = false;
  let outcome: "succeeded" | "failed" | "unknown" = "failed";
  let processReceipt: ActionReceipt["process"];
  let failure: unknown;
  let result: ToolResult;
  const importStage = join(physical, ".codant-skill-imports", actionId, "package");
  const ioContext: SkillReadContext = {
    ...context,
    assertCurrent: () => {
      context.assertCurrent();
      deps.signal?.throwIfAborted();
      deps.bus.assertAction(taskId, identity);
      network?.assertCurrent();
      if (realpathSync(root) !== physical) throw new SkillPackageError("import-root-changed");
    },
  };
  try {
    let sandbox: ReturnType<ImportDeps["sandbox"]> | undefined = undefined;
    const beforeSpawn = (): void => {
      try {
        assertSkillRead(ioContext);
        if (sandbox !== undefined && sandbox.workspaceRoot !== physical)
          throw new SkillPackageError("import-sandbox-root");
        const scoped = deps.authority.scopeGate(taskId, generation, root, [], true);
        if (scoped !== undefined) throw new SkillPackageError("import-scope-changed");
      } catch (error) {
        guardFailed = true;
        throw error;
      }
    };
    beforeSpawn();
    sandbox = deps.sandbox();
    beforeSpawn();
    phase = "dispatching";
    entered = true;
    const receipt = await sandbox.execute(command.argv, {
      mode: "workspace-write",
      cwd: physical,
      timeoutMs: 120_000,
      maxOutputBytes: 65_536,
      proxyEnv,
      ...(network === undefined ? {} : { network: network.binding }),
      beforeSpawn: () => {
        beforeSpawn();
        deps.authority.recordEffect(
          taskId,
          generation,
          "skill-import",
          identity.actionId,
          deps.activity,
        );
      },
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      hookInput: { stdin: JSON.stringify(input), event: "skill-import", sessionId: taskId },
    });
    processReceipt = {
      exitCode: receipt.exitCode,
      timedOut: receipt.timedOut,
      denied: receipt.denied,
      assemblyFailure: receipt.assemblyFailure,
    };
    outcome = receipt.outcome;
    if (
      outcome !== "succeeded" ||
      receipt.isError ||
      receipt.exitCode !== 0 ||
      receipt.timedOut ||
      receipt.denied ||
      receipt.assemblyFailure
    )
      throw new SkillPackageError("import-process-unconfirmed");
    assertSkillRead(ioContext);
    phase = "checking-material";
    if (Buffer.byteLength(receipt.stdout) > 8192)
      throw new SkillPackageError("import-receipt-limit");
    const manifestReceipt = GithubSkillImportReceiptSchema.parse(JSON.parse(receipt.stdout));
    if (manifestReceipt.actionId !== actionId)
      throw new SkillPackageError("import-receipt-identity");
    const manifestFile = await readSkillPackageFile(
      physical,
      join(physical, ".codant-skill-imports", actionId, "manifest.json"),
      ioContext,
      { remainingBytes: 512 * 1024 },
      512 * 1024,
    );
    if (skillAssetDigest(manifestFile.content) !== manifestReceipt.manifestDigest)
      throw new SkillPackageError("import-manifest-digest");
    const manifest = GithubSkillImportManifestSchema.parse(
      JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(manifestFile.content)),
    );
    if (
      manifest.actionId !== actionId ||
      manifest.repo !== source.repo ||
      manifest.ref !== source.ref ||
      manifest.path !== source.path ||
      manifest.commit !== manifestReceipt.commit
    )
      throw new SkillPackageError("import-manifest-identity");
    const snapshot = await readSkillPackage(
      physical,
      importStage,
      ioContext,
      undefined,
      manifest.entries.filter((entry) => entry.kind === "file"),
    );
    if (
      snapshot.bundle.version !== manifest.bundleVersion ||
      snapshot.bundle.entries.length !== manifestReceipt.count ||
      snapshot.bundle.bytes !== manifestReceipt.bytes ||
      manifest.entries.length !== snapshot.bundle.entries.length
    )
      throw new SkillPackageError("import-bundle-version");
    for (const entry of snapshot.bundle.entries) {
      const proof = manifest.entries.find((proof) => proof.path === entry.path);
      if (proof === undefined || proof.kind !== entry.kind)
        throw new SkillPackageError("import-entry-identity");
      if (entry.kind === "file" && proof.kind === "file") {
        const gitSha = createHash("sha1")
          .update(`blob ${entry.content.length}\0`)
          .update(entry.content)
          .digest("hex");
        if (
          proof.bytes !== entry.content.length ||
          proof.digest !== skillAssetDigest(entry.content) ||
          proof.executable !== entry.executable ||
          proof.gitSha !== gitSha
        )
          throw new SkillPackageError("import-entry-bytes");
      }
    }
    await assertSkillPackageSnapshot(snapshot, ioContext);
    assertSkillRead(ioContext);
    phase = "material-confirmed";
    outcome = "succeeded";
    result = adopt({ snapshot, commit: manifest.commit, importStage, actionId });
  } catch (error) {
    failure = error;
    if (outcome === "succeeded" || (entered && !guardFailed && processReceipt === undefined))
      outcome = "unknown";
    result = {
      output: skillPackageContext({
        status: outcome === "unknown" ? "unknown" : "failed",
        note: "固定技能导入未确认；保留原材料和动作，不自动重试。",
        actionId,
        phase,
        origin: source,
        locations: { importStage },
      }),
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
  try {
    capture?.(result);
  } finally {
    try {
      deps.authority.recordEffectOutcome(identity.actionId, outcome);
      deps.bus.settleAction(taskId, {
        ...identity,
        outcome,
        ...(processReceipt === undefined ? {} : { process: processReceipt }),
        ...(outcome === "unknown"
          ? { message: "Skill import unknown; original isolation and material retained" }
          : {}),
      });
    } catch (storage) {
      if (failure !== undefined)
        throw new BusStorageError(
          new AggregateError([failure, storage], "技能导入原失败与结算均未确认", {
            cause: failure,
          }),
        );
      throw storage;
    }
  }
  if (failure instanceof BusStorageError) throw failure;
  if (failure instanceof SkillReadInterruption) throw failure.cause;
  return result;
}
