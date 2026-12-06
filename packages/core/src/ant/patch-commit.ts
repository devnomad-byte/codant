import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";

import { BusStorageError } from "../bus/command-draft.js";
import {
  atomicWrite,
  backupFile,
  FilePublicationFailure,
  recordChange,
  recordWrittenVersion,
} from "./edit-tools.js";
import type { WriteToolContext } from "./edit-tools.js";
import { assertFileVersion, FileVersionCloseFailure } from "./file-version.js";
import type { PatchFailure, PatchPlan, PlannedPatchOperation } from "./patch-plan.js";
import type { ToolResult } from "./tools.js";
import { displayToolPath, escapedPathJson } from "./tool-path-encoding.js";
import { assertPatchAncestor, captureWritableTargets } from "./write-domain.js";
import type { WriteTarget } from "./write-domain.js";

export interface PatchCommitOutcome {
  readonly hunkIndex: number;
  readonly kind: PlannedPatchOperation["kind"];
  readonly file: string;
  readonly target?: string;
  readonly status: "completed" | "failed";
  readonly targetPublished: boolean;
  readonly targetPublicationUnknown?: true;
  readonly sourceRemoved: boolean;
  readonly backupPath?: string;
  readonly backupAttemptPath?: string;
  readonly backupState?: "retained" | "not_created" | "unconfirmed";
  readonly stagingPath?: string;
  readonly stagingState?: "retained" | "not_created" | "unconfirmed";
  /** Set only when the original operation confirmed a hard-link publication. */
  readonly hardLinkPublished?: true;
}

export interface PatchResult {
  readonly ok: boolean;
  readonly summary: readonly string[];
  readonly failures: readonly PatchFailure[];
  readonly outcomes: readonly PatchCommitOutcome[];
  readonly readFailure?: ToolResult["readFailure"];
  /** Original storage error is propagated by the consumer after saving acquired facts. */
  readonly storageFailure?: BusStorageError;
  readonly publicationUnknown?: true;
}

function targets(operation: PlannedPatchOperation): readonly WriteTarget[] {
  return operation.kind === "add"
    ? [operation.target]
    : operation.kind === "delete"
      ? [operation.source]
      : operation.kind === "move"
        ? [operation.source, operation.target]
        : [operation.source];
}

function initialOutcome(operation: PlannedPatchOperation): PatchCommitOutcome {
  return {
    hunkIndex: operation.hunkIndex,
    kind: operation.kind,
    file: operation.hunk.path,
    ...(operation.kind === "delete"
      ? {}
      : {
          target:
            operation.kind === "move"
              ? (operation.hunk.movePath ?? operation.hunk.path)
              : operation.hunk.path,
        }),
    status: "failed",
    targetPublished: false,
    sourceRemoved: false,
  };
}

/** The accepted plan is the only commit basis; an interrupted prefix is never replayed. */
export async function commitPatch(plan: PatchPlan, ctx: WriteToolContext): Promise<PatchResult> {
  const summary: string[] = [],
    outcomes: PatchCommitOutcome[] = [];
  let current: PlannedPatchOperation | undefined, receipt: PatchCommitOutcome | undefined;
  const assertTargets = (operation: PlannedPatchOperation, requireOriginalState = false): void => {
    for (const ancestor of operation.ancestors) assertPatchAncestor(ancestor);
    const originals = targets(operation);
    const now = captureWritableTargets(
      plan.root,
      originals.map((target) => target.path),
    );
    if (
      now.some(
        (target, i) =>
          target.key !== originals[i]?.key ||
          (requireOriginalState && target.missing !== originals[i]?.missing),
      )
    )
      throw new Error("补丁原 root/target 身份或原缺失条件已变化，未继续提交");
  };
  try {
    // Revalidate all owned buffers and complete source versions before the first mutation.
    for (const operation of plan.operations) {
      current = operation;
      assertTargets(operation, true);
      if (operation.kind !== "add") {
        const { content, version } = operation.snapshot;
        if (
          content.length !== version.bytes ||
          createHash("sha256").update(content).digest("hex") !== version.digest
        )
          throw new Error("补丁原 snapshot 字节已变化，不能提交");
        await assertFileVersion(operation.source.path, version, true);
      }
      if (
        operation.kind !== "delete" &&
        createHash("sha256").update(operation.content).digest("hex") !== operation.digest
      )
        throw new Error("补丁冻结规划内容已变化，不能提交");
    }
    for (const operation of plan.operations) {
      current = operation;
      receipt = initialOutcome(operation);
      outcomes.push(receipt);
      assertTargets(operation, true);
      const beforeWrite = (): void => {
        ctx.beforeWrite?.();
        assertTargets(operation);
      };
      const guarded: WriteToolContext = { ...ctx, beforeWrite };
      if (operation.kind !== "add")
        await assertFileVersion(operation.source.path, operation.snapshot.version, true);
      if (operation.kind === "delete" || operation.kind === "move") {
        const backupPath = await backupFile(
          operation.source.path,
          operation.snapshot.content,
          ctx.backupDir,
          beforeWrite,
        );
        receipt = { ...receipt, backupPath };
        outcomes[outcomes.length - 1] = receipt;
        summary.push(`已备份 ${operation.hunk.path}：${backupPath}`);
      }
      if (operation.kind !== "delete") {
        const originalReceipt = receipt;
        const written = await atomicWrite(
          operation.target.path,
          operation.content,
          ctx.backupDir,
          beforeWrite,
          operation.kind === "update" ? operation.snapshot : null,
          true,
          (backupPath) => {
            receipt = { ...originalReceipt, backupPath };
            outcomes[outcomes.length - 1] = receipt;
            summary.push(`已备份 ${operation.hunk.path}：${backupPath}`);
          },
          false,
          guarded.changes,
          operation.target.physical,
        );
        receipt = {
          ...receipt,
          ...(written.backupPath === undefined ? {} : { backupPath: written.backupPath }),
          ...(written.stagingPath === undefined
            ? {}
            : { stagingPath: written.stagingPath, stagingState: "retained" }),
          targetPublished: true,
        };
        outcomes[outcomes.length - 1] = receipt;
        recordChange(guarded, operation.target.path, written);
        summary.push(
          `已${operation.kind === "add" ? "新增" : operation.kind === "move" ? "发布移动目标" : "更新"} ${receipt.target}${written.stagingPath === undefined ? "" : `；保留 staging：${displayToolPath(written.stagingPath)}`}${written.backupPath === undefined ? "" : `；备份：${displayToolPath(written.backupPath)}`}`,
        );
        await recordWrittenVersion(guarded, operation.target.path, operation.content);
      }
      if (operation.kind === "delete" || operation.kind === "move") {
        await assertFileVersion(operation.source.path, operation.snapshot.version, true);
        const change = await guarded.changes?.prepare(
          operation.source.path,
          operation.snapshot,
          null,
          "delete",
        );
        await assertFileVersion(operation.source.path, operation.snapshot.version, true);
        beforeWrite();
        await unlink(operation.source.path);
        receipt = { ...receipt, sourceRemoved: true };
        outcomes[outcomes.length - 1] = receipt;
        recordChange(guarded, operation.source.path, receipt);
        await change?.confirm();
        summary.push(
          `已移除${operation.kind === "move" ? "移动源" : "文件"} ${operation.hunk.path}`,
        );
      }
      outcomes[outcomes.length - 1] = { ...receipt, status: "completed" };
      receipt = undefined;
    }
    return { ok: true, summary, failures: [], outcomes };
  } catch (error) {
    if (receipt === undefined && current !== undefined) {
      receipt = initialOutcome(current);
      outcomes.push(receipt);
    }
    if (error instanceof FilePublicationFailure && receipt !== undefined) {
      receipt = {
        ...receipt,
        ...(error.artifact === "backup"
          ? { backupAttemptPath: error.stagingPath, backupState: error.stagingState }
          : { stagingPath: error.stagingPath, stagingState: error.stagingState }),
        ...(error.backupPath === undefined ? {} : { backupPath: error.backupPath }),
        ...(error.publication === "published" ? { targetPublished: true } : {}),
        ...(error.publication === "published" && error.hardLinkPublished
          ? { hardLinkPublished: true as const }
          : {}),
        ...(error.publication === "unknown" ? { targetPublicationUnknown: true as const } : {}),
      };
      outcomes[outcomes.length - 1] = receipt;
      summary.push(
        `文件发布${error.publication === "unknown" ? "结果未确认" : error.publication === "published" ? "已完成，后续检查失败" : "未完成"}；${error.artifact === "backup" ? "备份" : "暂存"} ${error.stagingState}${error.stagingState === "retained" ? "（内容可能不完整，请核验）" : ""}：${escapedPathJson(error.stagingPath)}`,
      );
      if (error.publication === "published" && current !== undefined && current.kind !== "delete")
        recordChange(ctx, current.target.path, {
          ...(error.backupPath === undefined ? {} : { backupPath: error.backupPath }),
        });
    }
    const cause = error instanceof FilePublicationFailure ? error.cause : error;
    const storageCause = cause instanceof AggregateError ? cause.cause : cause;
    const reason =
      error instanceof FilePublicationFailure
        ? `${error.message}：${cause instanceof Error ? cause.message : String(cause)}`
        : error instanceof Error
          ? error.message
          : String(error);
    const confirmClose =
      error instanceof FileVersionCloseFailure || error instanceof FilePublicationFailure
        ? error.confirmClose
        : undefined;
    return {
      ok: false,
      summary,
      outcomes,
      failures: [
        {
          file: current?.hunk.path ?? "-",
          hunkIndex: current?.hunkIndex ?? 0,
          reason,
          cause: error,
        },
      ],
      ...(confirmClose !== undefined
        ? {
            readFailure: {
              kind: "unconfirmed",
              cause: error,
              confirmClose,
            },
          }
        : {}),
      ...(storageCause instanceof BusStorageError ? { storageFailure: storageCause } : {}),
      ...(error instanceof FilePublicationFailure && error.publication === "unknown"
        ? { publicationUnknown: true as const }
        : {}),
    };
  }
}
