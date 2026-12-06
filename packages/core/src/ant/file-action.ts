import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import {
  executeEditFile,
  executeWriteFile,
  FilePublicationFailure,
  FilePublicationUnconfirmed,
  FileStorageFailureNotice,
  recordChange,
} from "./edit-tools.js";
import { FileVersionCloseFailure } from "./file-version.js";
import type { WriteToolContext } from "./edit-tools.js";
import type { PermissionMode } from "./permission.js";
import { checkPermission, constrainPermissionMode } from "./permission.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";
import type { ApprovalHandler } from "./worker.js";
import type { ActionPermit } from "../bus/action-commands.js";
import { formatPatchParseError, parsePatch } from "./patch-format.js";
import { planPatch } from "./patch-plan.js";
import type { PatchPlan } from "./patch-plan.js";
import { commitPatch } from "./patch-commit.js";
import type { PatchResult } from "./patch-commit.js";
import type { ToolReadOwner } from "./tool-read.js";
import { toolReadObserverFailure } from "./tool-step.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { ToolResult } from "./tools.js";
import type { ExecutionLease } from "./execution-lease.js";
import { sessionInitialization } from "./session-init-owner.js";
import { TaskWriteChanges } from "./task-change-write.js";
import type { TaskChangeStore } from "./task-change-store.js";
import { escapedPathJson, normalizeToolPathArguments } from "./tool-path-encoding.js";

interface FileActionDeps {
  changes?: TaskChangeStore;
  semanticWorkspaceRoot?: string;
  bus: PheromoneBus;
  id: string;
  signal: AbortSignal | undefined;
  writeContext: WriteToolContext;
  authority: WorkerWriteAuthority;
  activity?: number;
  activityLease?: ExecutionLease;
  getExecution?: () => ExecutionLease | undefined;
  getExecutionPermissionMode: (execution: ExecutionLease) => PermissionMode;
  approvalHandler: ApprovalHandler | undefined;
  grants: Map<string, string>;
  readResources: ToolReadOwner;
  readScope: object;
}

/** Full acquired facts belong to audit; model preview alone may be shortened later. */
function patchOutput(result: PatchResult): string {
  const partial = result.outcomes.some(
    (outcome) => outcome.targetPublished || outcome.sourceRemoved,
  );
  const retainedLink = result.outcomes.find(
    (outcome) =>
      outcome.targetPublished &&
      outcome.targetPublicationUnknown !== true &&
      outcome.stagingState === "retained" &&
      outcome.stagingPath !== undefined,
  )?.stagingPath;
  const unconfirmedLink = result.outcomes.find(
    (outcome) =>
      (outcome.kind === "add" || outcome.kind === "move") &&
      outcome.targetPublished &&
      outcome.targetPublicationUnknown !== true &&
      outcome.hardLinkPublished === true &&
      outcome.stagingState === "unconfirmed" &&
      outcome.stagingPath !== undefined,
  )?.stagingPath;
  return [
    result.ok
      ? "补丁已完整应用。"
      : `补丁未完整应用。${partial ? "已发布/移除的成果保留，请先检查当前文件。" : "没有已确认发布或移除的目标文件改动。"}`,
    ...(retainedLink === undefined
      ? []
      : [
          "发布时暂存与目标为硬链接；删除目标不会删除暂存，数据可能仍保留。暂存不是独立备份。",
          `暂存名（目标同目录）：${escapedPathJson(basename(retainedLink))}；完整清单见操作详情。`,
        ]),
    ...(unconfirmedLink === undefined
      ? []
      : [
          ...(retainedLink === undefined
            ? ["发布时暂存与目标为硬链接；删除目标后数据可能仍保留。暂存不是独立备份。"]
            : []),
          `原暂存名（位置未知）：${escapedPathJson(basename(unconfirmedLink))}；完整清单见操作详情。`,
        ]),
    ...result.summary,
    ...result.failures.map(
      (f) =>
        `- 操作 ${f.hunkIndex + 1} ${f.file}${f.line === undefined ? "" : `:${f.line}`}：${f.reason}`,
    ),
    `完整逐操作事实：${JSON.stringify(result.outcomes).replace(/[\u007f-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}`,
  ].join("\n");
}

/** Transfer the original capability before any fallible result observer or action settlement. */
function retainReadFailure(deps: FileActionDeps, result: ToolResult): unknown {
  if (result.readFailure?.kind !== "unconfirmed") return undefined;
  try {
    deps.readResources.capture(deps.readScope, result.readFailure, result.output);
  } catch (error) {
    return error;
  }
}

function fileObserverFailure(failure: unknown, observer: unknown): unknown {
  const kept = toolReadObserverFailure(failure, observer);
  if (kept !== observer) return kept;
  const cause = new AggregateError([failure, observer], "文件动作结果与后续观察均失败", {
    cause: failure,
  });
  return failure instanceof BusStorageError || observer instanceof BusStorageError
    ? new BusStorageError(cause)
    : cause;
}

/** Preserve case for authorization; missing suffixes resolve from the nearest real ancestor. */
function physicalPath(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(current), ...tail);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Bound each field after escaping so an oversized old text cannot hide the new text. */
function previewText(text: string, budget = 1500): string {
  const quote = (value: string): string =>
    JSON.stringify(value).replace(
      /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    );
  if (text.length <= 1200) {
    const full = quote(text);
    if (full.length <= budget) return full;
  }
  let kept = Math.min(600, Math.floor(text.length / 2));
  for (;;) {
    const fragment = `${quote(text.slice(0, kept))}\n[省略 ${text.length - kept * 2} 个 UTF-16 单元]\n${quote(text.slice(text.length - kept))}`;
    if (fragment.length <= budget) return fragment;
    kept = Math.floor(kept / 2);
  }
}

/** Actual file tool dispatch: durable ownership surrounds all awaited filesystem operations. */
export async function executeFileActionResult(
  deps: FileActionDeps,
  name: "write_file" | "edit_file" | "apply_patch",
  rawArgs: string,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  capture?: (result: ToolResult) => void,
  invocation?: { readonly callId: string; readonly turnId: string },
  captureOwner?: Pick<TaskToolCapture, "persist" | "durable">,
): Promise<ToolResult> {
  deps.readResources.assertSettled(deps.readScope);
  const execution = deps.getExecution?.();
  if (execution === undefined) throw new Error("文件操作缺少原执行者，未继续写入");
  const currentMode = (): PermissionMode => {
    deps.signal?.throwIfAborted();
    if (deps.getExecution?.() !== execution)
      throw new Error("原文件操作的执行者已变化，未继续写入");
    execution.assertFor(deps.bus, taskId, deps.id, generation);
    return constrainPermissionMode(mode, deps.getExecutionPermissionMode(execution));
  };
  const originalMode = currentMode();
  const normalized = normalizeToolPathArguments(name, rawArgs);
  if (!normalized.ok) return { output: normalized.error, isError: true };
  const args = normalized.args;
  const init = sessionInitialization(execution);
  if (init !== undefined) {
    init.assertInvocation(taskId, generation, deps.writeContext.workspaceRoot);
    const rejected = init.reject(name, args);
    if (rejected !== undefined) return { output: rejected, isError: true };
  }
  const permission = checkPermission(originalMode, name);
  if (permission === "deny")
    return { output: "错误：当前处于计划模式（plan），写入工具已禁用。", isError: true };
  if (permission === "ask" && deps.approvalHandler === undefined)
    return { output: "错误：当前操作需要审批，但没有可用的审批处理者，未执行。", isError: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return { output: `错误：${name} 参数不是有效 JSON`, isError: true };
  }
  if (parsed === null || typeof parsed !== "object")
    return { output: `错误：${name} 参数需要对象`, isError: true };
  let input: Record<string, string | boolean>;
  let paths: string[], patchText: string | undefined;
  if (name === "apply_patch") {
    if (!("patch" in parsed) || typeof parsed.patch !== "string")
      return { output: "错误：apply_patch 需要 patch 参数", isError: true };
    patchText = parsed.patch;
    const patch = parsePatch(patchText);
    if ("error" in patch) {
      if (deps.activity !== undefined && deps.activityLease === execution)
        execution.recordRejectedPatch(deps.activity);
      return { output: formatPatchParseError(patch.error), isError: true };
    }
    paths = patch.hunks.flatMap((hunk) => [
      hunk.path,
      ...(hunk.kind === "update" && hunk.movePath !== undefined ? [hunk.movePath] : []),
    ]);
    input = { patch: patchText };
  } else {
    if (!("path" in parsed) || typeof parsed.path !== "string")
      return { output: `错误：${name} 需要 path 参数`, isError: true };
    paths = [parsed.path];
    if (name === "write_file") {
      if (!("content" in parsed) || typeof parsed.content !== "string")
        return { output: "错误：write_file 需要 content 参数", isError: true };
      input = { content: parsed.content };
    } else {
      if (
        !("old_string" in parsed) ||
        !("new_string" in parsed) ||
        typeof parsed.old_string !== "string" ||
        typeof parsed.new_string !== "string" ||
        parsed.old_string.length === 0
      )
        return {
          output: "错误：edit_file 需要非空 old_string 和字符串 new_string 参数",
          isError: true,
        };
      if (parsed.old_string === parsed.new_string)
        return { output: "错误：old_string 和 new_string 相同，无需编辑", isError: true };
      input = {
        old_string: parsed.old_string,
        new_string: parsed.new_string,
        replace_all: "replace_all" in parsed && parsed.replace_all === true,
      };
    }
  }
  const context: WriteToolContext =
    init === undefined ? deps.writeContext : { ...deps.writeContext, createOnly: true };
  const targets = [...new Set(paths.map((path) => resolve(context.workspaceRoot, path)))].sort();
  if (targets.some((target) => !within(context.workspaceRoot, target)))
    return { output: "错误：路径越出工作区", isError: true };
  const declared = deps.authority.declarationGate(context.workspaceRoot, targets, false);
  if (declared !== undefined) return { output: declared, isError: true };
  const fenced = deps.authority.fence(taskId, generation);
  if (fenced !== undefined) return { output: fenced, isError: true };
  const root = physicalPath(context.workspaceRoot);
  const locations = targets.map((target) => ({ target, physical: physicalPath(target) }));
  const approvedPhysicalTargets = new Map(
    locations.map(({ target, physical }) => [target, physical]),
  );
  const backup = physicalPath(context.backupDir);
  const workspaceBackup = within(root, backup);
  if (
    locations.some(({ physical }) => !within(root, physical)) ||
    (!workspaceBackup && !deps.authority.ownsHuntBackupDirectory(root, backup))
  )
    return { output: "错误：实际文件或备份路径越出工作区", isError: true };
  const keys = [
    ...new Set(
      locations
        .flatMap(({ target, physical }) => [target, physical])
        .map((path) => path.replaceAll(sep, "/").toLowerCase()),
    ),
  ];
  if (keys.length === 0 || keys.length > 256)
    return { output: "错误：单次文件动作须包含1至256个资源，请拆分补丁", isError: true };
  let patchPlan: PatchPlan | undefined;
  if (name === "apply_patch" && patchText !== undefined) {
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    const planningScope = deps.authority.scopeGate(
      taskId,
      generation,
      context.workspaceRoot,
      targets,
      false,
    );
    if (planningScope !== undefined) return { output: planningScope, isError: true };
    const planned = await planPatch(patchText, context);
    if (!planned.ok) {
      const result: ToolResult = {
        output: patchOutput({ ...planned, outcomes: [] }),
        isError: true,
        ...(planned.readFailure === undefined ? {} : { readFailure: planned.readFailure }),
      };
      const failure = retainReadFailure(deps, result);
      try {
        capture?.(result);
      } catch (observer) {
        throw failure === undefined ? observer : toolReadObserverFailure(failure, observer);
      }
      if (failure !== undefined) throw failure;
      return result;
    }
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    // Approval and native publication must refer to the same frozen physical paths.
    const plannedPaths = new Set<string>();
    const matchesApproval = (target: {
      readonly path: string;
      readonly physical: string;
    }): boolean => {
      plannedPaths.add(target.path);
      return approvedPhysicalTargets.get(target.path) === target.physical;
    };
    if (
      planned.plan.root.physical !== root ||
      planned.plan.operations.some((operation) =>
        operation.kind === "add"
          ? !matchesApproval(operation.target)
          : operation.kind === "delete"
            ? !matchesApproval(operation.source)
            : !matchesApproval(operation.source) || !matchesApproval(operation.target),
      ) ||
      plannedPaths.size !== locations.length
    )
      return { output: "错误：补丁规划的实际路径与原审批目标不一致，未继续写入", isError: true };
    patchPlan = planned.plan;
  }
  const identity = {
    actionId: randomUUID(),
    agentId: deps.id,
    generation,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([name, locations, input]))
      .digest("hex"),
  };
  let permit: ActionPermit = { kind: "policy" };
  let grant: { key: string; id: string } | undefined;
  if (permission === "ask" && deps.approvalHandler !== undefined) {
    const approvalId = randomUUID(),
      key = JSON.stringify([name, locations]);
    const grantId = deps.grants.get(key);
    const targetPath = name === "edit_file" ? paths[0] : undefined;
    const pathIdentity =
      targetPath !== undefined && /[^\x20-\x7e]/u.test(targetPath)
        ? escapedPathJson(targetPath)
        : undefined;
    const decision = await deps.approvalHandler({
      approvalId,
      tool: name,
      path: name === "apply_patch" ? targets.join("\n") : (paths[0] ?? ""),
      preview: [
        patchPlan === undefined
          ? "拟执行请求：尚未匹配或写入，不是完整文件 diff。"
          : "补丁只读规划已完成；批准后仅提交同一冻结计划，尚未写入。",
        ...(pathIdentity === undefined
          ? []
          : [
              `目标路径（JSON转义${pathIdentity.length > 1024 ? "，已截断" : ""}）：${pathIdentity.slice(0, 1024)}`,
            ]),
        `工作区：${previewText(root, 384)}`,
        "本次批准仅限本请求；本会话自动仅限同一工具与目标路径，后续内容可变化。",
        name === "write_file"
          ? `${context.createOnly === true ? "拟排他新建，不覆盖已有目标" : "拟写入/覆盖"}；新内容：\n${previewText(String(input["content"]))}`
          : name === "edit_file"
            ? `${input["replace_all"] === true ? "全部精确替换" : "按工具匹配规则单处替换"}（尚未匹配）\n查找文本：\n${previewText(String(input["old_string"]))}\n替换文本：\n${previewText(String(input["new_string"]))}`
            : `有序计划：${previewText(JSON.stringify(patchPlan?.operations.map((operation) => ({ index: operation.hunkIndex + 1, kind: operation.kind, path: operation.hunk.path, ...(operation.kind === "move" ? { movePath: operation.hunk.movePath } : {}), ...(operation.kind === "add" ? { targetWasMissing: true } : { sourceBytes: operation.snapshot.content.length }), ...(operation.kind === "delete" ? {} : { plannedBytes: operation.content.length }) }))))}\n拟应用补丁（请求片段，非完整 diff）：\n${previewText(patchText ?? "")}`,
      ].join("\n"),
      execution: {
        ...identity,
        taskId,
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...(grantId === undefined ? {} : { grantId }),
      },
    });
    if (decision === "denied")
      return { output: "操作被用户拒绝（Denied）。请调整方法，不要绕过此拒绝。", isError: true };
    if (decision === "abort") throw new Error("审批已中止（Abort，来源未确认）");
    if (decision === "approved_for_session") grant = { key, id: grantId ?? approvalId };
    permit = { kind: "approval", approvalId };
  }
  const restriction = (): string | undefined => {
    const current = checkPermission(constrainPermissionMode(originalMode, currentMode()), name);
    if (current === "deny") return "权限模式已收紧，原文件操作不能继续。";
    if (current === "ask" && permit.kind !== "approval")
      return "权限模式已收紧，原文件操作需要重新请求审批。";
    return undefined;
  };
  deps.signal?.throwIfAborted();
  deps.bus.assertExecution(taskId, deps.id, generation);
  const scoped = deps.authority.scopeGate(
    taskId,
    generation,
    context.workspaceRoot,
    targets,
    false,
  );
  if (scoped !== undefined) return { output: scoped, isError: true };
  const denied = restriction();
  if (denied !== undefined) return { output: denied, isError: true };
  deps.bus.beginAction(
    taskId,
    {
      ...identity,
      kind: name === "apply_patch" ? "patch" : "file",
      resources: keys.map((key) => ({ kind: "path", key, scope: "file" })),
    },
    permit,
  );
  if (grant) deps.grants.set(grant.key, grant.id);
  const changes =
    deps.changes === undefined
      ? undefined
      : new TaskWriteChanges(
          deps.changes,
          {
            taskId,
            rootTaskId: deps.bus.taskGet(taskId).task.rootTaskId,
            agentId: deps.id,
            generation,
            turnId: invocation?.turnId ?? null,
            callId: invocation?.callId ?? null,
            actionId: identity.actionId,
            workspaceRoot: deps.semanticWorkspaceRoot ?? context.workspaceRoot,
          },
          context.workspaceRoot,
          () => {
            deps.signal?.throwIfAborted();
            deps.bus.assertAction(taskId, identity);
          },
        );
  const changed = context.changed ?? new Map<string, { backupPath?: string }>();
  const previous = targets.map((target) => changed.get(target));
  let output: string, outcome: "succeeded" | "failed" | "unknown", message: string | undefined;
  let publicationCause: unknown;
  let readFailure: ToolResult["readFailure"], storageFailure: BusStorageError | undefined;
  let doubt = false;
  try {
    const guardedContext: WriteToolContext = {
      ...context,
      changed,
      approvedPhysicalTargets,
      ...(changes === undefined ? {} : { changes }),
      beforeWrite: () => {
        init?.assertWritable();
        deps.signal?.throwIfAborted();
        deps.bus.assertAction(taskId, identity);
        if (
          physicalPath(context.workspaceRoot) !== root ||
          locations.some(({ target, physical }) => physicalPath(target) !== physical) ||
          physicalPath(context.backupDir) !== backup ||
          (!workspaceBackup && !deps.authority.ownsHuntBackupDirectory(root, backup))
        )
          throw new Error("文件路径在执行期间发生变化，未继续写入");
        const scoped = deps.authority.scopeGate(
          taskId,
          generation,
          context.workspaceRoot,
          targets,
          false,
        );
        if (scoped !== undefined) throw new Error(scoped);
        const denied = restriction();
        if (denied !== undefined) throw new Error(denied);
        deps.authority.recordEffect(taskId, generation, "file", identity.actionId, deps.activity);
      },
    };
    if (name === "apply_patch" && patchPlan !== undefined) {
      const result = await commitPatch(patchPlan, guardedContext);
      outcome = result.ok ? "succeeded" : result.publicationUnknown ? "unknown" : "failed";
      output = patchOutput(result);
      const patchFailure = result.failures[0]?.cause;
      if (
        patchFailure instanceof FilePublicationFailure &&
        patchFailure.confirmClose !== undefined
      ) {
        const receipt = result.outcomes.at(-1);
        const target =
          receipt === undefined ? undefined : escapedPathJson(receipt.target ?? receipt.file);
        const shownTarget =
          target === undefined
            ? "未确认"
            : target.length <= 72
              ? target
              : `${target.slice(0, 29)}…${target.slice(-29)}（已截断）`;
        output = [
          `补丁${patchFailure.artifact === "backup" ? "备份" : "暂存"}关闭未确认；目标：${shownTarget}`,
          `${patchFailure.stagingState === "unconfirmed" ? `原${patchFailure.artifact === "backup" ? "备份" : "暂存"}名（位置未知）` : patchFailure.artifact === "backup" ? "备份文件（备份目录）" : "暂存文件（目标同目录）"}：${escapedPathJson(basename(patchFailure.stagingPath))}`,
          "完整恢复信息如已保存，可在原会话或任务历史查看。",
          output,
        ].join("\n");
      }
      if (result.publicationUnknown) {
        publicationCause = result.failures[0]?.cause;
        const unknown = result.outcomes.find((receipt) => receipt.targetPublicationUnknown);
        output = [
          "补丁发布结果未确认，请检查目标及暂存，勿重试。",
          ...(unknown === undefined
            ? []
            : [`目标：${escapedPathJson(unknown.target ?? unknown.file)}`]),
          ...(publicationCause instanceof FilePublicationFailure
            ? [
                `暂存 ${publicationCause.stagingState}：${escapedPathJson(publicationCause.stagingPath)}`,
              ]
            : []),
          output,
        ].join("\n");
        message = "File publication unconfirmed; inspect original targets and staging";
      }
      readFailure = result.readFailure;
      storageFailure = result.storageFailure;
      if (!result.ok) {
        const partial =
          result.outcomes.some((receipt) => receipt.targetPublished || receipt.sourceRemoved) ||
          targets.some((target, i) => changed.get(target) !== previous[i]);
        if (partial) message = "Partial file operation; completed changes retained";
      }
    } else {
      const execute = name === "write_file" ? executeWriteFile : executeEditFile;
      const result = await execute({ path: targets[0], ...input }, guardedContext);
      output = result.output;
      outcome = result.isError ? "failed" : "succeeded";
      doubt = result.doubt === true;
      if (!result.isError) init?.publishedFile();
    }
  } catch (error) {
    if (error instanceof BusStorageError) throw error;
    if (error instanceof FileVersionCloseFailure)
      readFailure = { kind: "unconfirmed", cause: error, confirmClose: error.confirmClose };
    if (error instanceof FilePublicationFailure) {
      if (error.confirmClose !== undefined)
        readFailure = { kind: "unconfirmed", cause: error, confirmClose: error.confirmClose };
      const cause = error.cause instanceof AggregateError ? error.cause.cause : error.cause;
      if (cause instanceof BusStorageError) storageFailure = cause;
      if (error.publication === "published" && targets[0] !== undefined)
        recordChange({ ...context, changed }, targets[0], {
          ...(error.backupPath === undefined ? {} : { backupPath: error.backupPath }),
        });
    }
    const committed = targets.some((target, i) => changed.get(target) !== previous[i]);
    if (committed) init?.publishedFile();
    outcome =
      error instanceof FilePublicationFailure && error.publication === "unknown"
        ? "unknown"
        : "failed";
    publicationCause = error;
    message =
      outcome === "unknown"
        ? "File publication unconfirmed; inspect original target and staging"
        : committed
          ? "File committed; post-write verification failed"
          : "File operation settled with failure";
    output =
      error instanceof FilePublicationFailure
        ? [
            error.publication === "unknown"
              ? "文件发布结果未确认，请检查目标及暂存，勿重试。"
              : committed
                ? "文件已写入，但后续验证未完成。"
                : "文件写入未完成。",
            ...(name === "write_file" &&
            error.publication === "published" &&
            error.hardLinkPublished
              ? ["发布时暂存与目标为硬链接；删除目标后数据可能仍保留。暂存不是独立备份。"]
              : []),
            `${error.stagingState === "unconfirmed" ? `原${error.artifact === "backup" ? "备份" : "暂存"}名（位置未知）` : error.artifact === "backup" ? "备份目录内文件" : error.publication === "published" ? "目标同目录的曾用暂存名（状态未确认）" : "目标文件同目录的暂存文件"}${error.stagingState === "retained" ? "（内容可能不完整，请核验）" : ""}：${escapedPathJson(basename(error.stagingPath))}`,
            "完整恢复信息如已保存，可在原会话或任务历史查看。",
            ...error.previousStaging.map(
              (item) =>
                `前次暂存 ${item.state}：${escapedPathJson(item.path)}${item.backupPath === undefined ? "" : `；备份：${escapedPathJson(item.backupPath)}`}`,
            ),
            `${error.artifact === "backup" ? "备份" : "暂存"} ${error.stagingState}${error.stagingState === "retained" ? "（内容可能不完整，请核验）" : ""}：${escapedPathJson(error.stagingPath)}`,
            ...(error.backupPath === undefined
              ? []
              : [`备份：${escapedPathJson(error.backupPath)}`]),
            `原因：${previewText(error.cause instanceof Error ? error.cause.message : String(error.cause), 768)}`,
          ].join("\n")
        : committed
          ? "文件已写入，但后续验证未完成。请检查当前文件后再决定下一步。"
          : `文件写入未完成：${error instanceof Error ? error.message : String(error)}`;
  }
  const review = changes?.observation();
  if (review !== undefined) {
    output += review.notice;
    readFailure ??= review.readFailure;
  }
  const result: ToolResult = {
    output,
    isError: outcome !== "succeeded",
    ...(readFailure === undefined ? {} : { readFailure }),
  };
  let failure = retainReadFailure(deps, result);
  const observeFailure = (observer: unknown): void => {
    failure = failure === undefined ? observer : fileObserverFailure(failure, observer);
  };
  try {
    deps.authority.recordEffectOutcome(identity.actionId, outcome);
  } catch (observer) {
    observeFailure(observer);
  }
  let historySaved = false;
  try {
    capture?.(result);
    if (
      (outcome === "unknown" || storageFailure !== undefined) &&
      capture !== undefined &&
      captureOwner !== undefined
    ) {
      await captureOwner.persist();
      historySaved = captureOwner.durable === true;
    }
  } catch (observer) {
    observeFailure(observer);
  } finally {
    try {
      deps.bus.settleAction(taskId, {
        ...identity,
        outcome,
        ...(message === undefined ? {} : { message }),
      });
    } catch (observer) {
      observeFailure(observer);
    }
  }
  if (outcome === "unknown") {
    const uncertain = new FilePublicationUnconfirmed(output, historySaved, publicationCause);
    if (storageFailure !== undefined || failure instanceof BusStorageError)
      throw new BusStorageError(
        new AggregateError(
          [
            uncertain,
            ...(storageFailure === undefined ? [] : [storageFailure]),
            ...(failure === undefined ? [] : [failure]),
          ],
          "文件发布未知及原存储失败",
          { cause: uncertain },
        ),
      );
    throw failure === undefined
      ? uncertain
      : new FilePublicationUnconfirmed(
          output,
          historySaved,
          new AggregateError([uncertain, failure], "文件发布未知及后续观察失败", {
            cause: uncertain,
          }),
        );
  }
  if (storageFailure !== undefined || failure instanceof BusStorageError) {
    const notice = new FileStorageFailureNotice(output, historySaved, publicationCause);
    throw new BusStorageError(
      new AggregateError(
        [
          notice,
          ...(storageFailure === undefined ? [] : [storageFailure]),
          ...(failure === undefined ? [] : [failure]),
        ],
        "文件结果与原存储失败",
        { cause: notice },
      ),
    );
  }
  if (failure !== undefined) throw failure;
  if (!result.isError) init?.confirmedFile();
  if (doubt) deps.bus.deposit(taskId, deps.id, generation, "doubt", 1, paths[0]);
  return result;
}

export async function executeFileAction(
  ...args: Parameters<typeof executeFileActionResult>
): Promise<string> {
  return (await executeFileActionResult(...args)).output;
}
