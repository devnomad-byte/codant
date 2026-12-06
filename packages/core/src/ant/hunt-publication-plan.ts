import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

import { filesystemPathKey } from "../platform.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
import type { HuntTreeEntry } from "./hunt-snapshot-retained.js";
import type { HuntPublicationParent } from "./hunt-publication-target.js";

export type HuntPublicationOperation = Readonly<{
  ordinal: number;
  kind: "add" | "update" | "delete" | "mode" | "type";
  path: string;
  backupPath: string | null;
  stagingPath: string | null;
  original: HuntTreeEntry | null;
  next: HuntMergeNode | null;
}>;

/** Full immutable preview data. Authority comes from its original Artifact/approval/action owner. */
export type HuntPublicationPlan = Readonly<{
  publicationId: string;
  semanticRoot: string;
  backupRoot: string;
  backupParent: Readonly<{
    path: string;
    version: Readonly<Record<string, string>>;
    namesSHA256: string;
  }>;
  candidate: HuntMergeCandidate;
  checkPlanSHA256: string;
  targetFactsSHA256: string;
  operations: readonly HuntPublicationOperation[];
  fingerprint: string;
}>;

export type HuntPublicationData = Readonly<{
  kind: "hunt-publication";
  version: 1;
  source: "hunt-publication";
  phase:
    "planned" | "operation-started" | "operation-confirmed" | "complete" | "failed" | "unknown";
  publicationId: string;
  taskId: string;
  rootTaskId: string;
  parentTaskId: string | null;
  agentId: string;
  generation: number;
  artifactId: string;
  semanticRoot: string;
  candidateSHA256: string;
  checkPlanSHA256: string;
  actionId: string;
  fingerprint: string;
  backupRoot: string;
  ordinal?: number;
  plan?: Readonly<{
    targetFactsSHA256: string;
    backupParent: HuntPublicationPlan["backupParent"];
    operations: number;
  }>;
  operation?: Readonly<{
    kind: HuntPublicationOperation["kind"];
    path: string;
    backupPath?: string;
    originalVersion?: unknown;
    finalVersion?: unknown;
    next?: Readonly<{
      type: string;
      mode: string;
      bytes: number;
      sha256: string | null;
      targetBytes: string | null;
    }>;
  }>;
  resourcesClosed: boolean;
  outcome: "succeeded" | "failed" | "unknown";
}>;

/** Ordered physical operations include descendants re-created after a directory type replacement. */
export function createHuntPublicationPlan(
  candidate: HuntMergeCandidate,
  checkPlanSHA256: string,
  originalParent: HuntPublicationParent,
  targetFactsSHA256: string,
): HuntPublicationPlan {
  candidate.assertCurrent();
  if (
    !candidate.complete ||
    candidate.status !== "clean" ||
    filesystemPathKey(candidate.ours.sourceRoot) !== filesystemPathKey(candidate.semanticRoot) ||
    !/^[a-f0-9]{64}$/u.test(checkPlanSHA256) ||
    !/^[a-f0-9]{64}$/u.test(targetFactsSHA256)
  )
    throw new Error("发布计划缺同已验证完整候选/原用户现场/冻结检查指纹");
  const publicationId = randomUUID();
  if (
    filesystemPathKey(originalParent.path) !== filesystemPathKey(dirname(candidate.semanticRoot)) ||
    !/^[a-f0-9]{64}$/u.test(originalParent.namesSHA256)
  )
    throw new Error("发布计划缺同原备份父目录完整版本");
  const backupRoot = join(originalParent.path, ".codant-publication-" + publicationId);
  if (basename(backupRoot) === basename(candidate.semanticRoot))
    throw new Error("发布保留目录不能替代原业务根");
  const backupParent = Object.freeze({
    path: originalParent.path,
    version: Object.freeze({ ...originalParent.version }),
    namesSHA256: originalParent.namesSHA256,
  });
  const ours = new Map(candidate.ours.entries.map((entry) => [entry.path, entry]));
  const next = new Map(candidate.nodes.map((node) => [node.path, node]));
  const changed = new Set(candidate.changedPaths);
  const depth = (path: string): number => (path === "." ? 0 : path.split("/").length);
  const replaced: string[] = [];
  for (const path of [...changed].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))) {
    const old = ours.get(path),
      node = next.get(path);
    if (path === "." && (old?.type !== "directory" || node?.type !== "directory"))
      throw new Error("完整发布不能替换原用户工作区根实体");
    if (replaced.some((parent) => path.startsWith(parent + "/"))) continue;
    if (old?.type === "directory" && node?.type !== "directory") replaced.push(path);
  }
  // A replaced directory retains its complete old subtree in one physical operation.
  for (const path of [...changed])
    if (replaced.some((parent) => path.startsWith(parent + "/"))) changed.delete(path);
  for (const node of candidate.nodes)
    if (replaced.some((parent) => node.path.startsWith(parent + "/"))) changed.add(node.path);
  const rows = [...changed]
    .map((path) => {
      const replacedAncestor = replaced.some((parent) => path.startsWith(parent + "/"));
      const original = replacedAncestor ? null : (ours.get(path) ?? null);
      const node = next.get(path) ?? null;
      const kind: HuntPublicationOperation["kind"] =
        original === null
          ? "add"
          : node === null
            ? "delete"
            : original.type !== node.type
              ? "type"
              : original.type === "directory" || original.comparisonSHA256 === node.comparisonSHA256
                ? "mode"
                : "update";
      if (original === null && node === null) throw new Error("发布变化没有原实体或实际新节点");
      return { path, kind, original, next: node };
    })
    .sort((a, b) => {
      const aDirectoryMode = a.kind === "mode" && a.next?.type === "directory";
      const bDirectoryMode = b.kind === "mode" && b.next?.type === "directory";
      if (aDirectoryMode !== bDirectoryMode) return aDirectoryMode ? 1 : -1;
      return (
        (aDirectoryMode ? depth(b.path) - depth(a.path) : depth(a.path) - depth(b.path)) ||
        a.path.localeCompare(b.path)
      );
    });
  const operations = Object.freeze(
    rows.map((row, ordinal): HuntPublicationOperation =>
      Object.freeze({
        ...row,
        ordinal,
        backupPath:
          row.original === null || (row.kind === "mode" && row.next?.type === "directory")
            ? null
            : join(backupRoot, String(ordinal) + ".entity"),
        stagingPath:
          row.next?.type === "file" ? join(backupRoot, String(ordinal) + ".stage") : null,
      }),
    ),
  );
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        kind: "hunt-publication-plan",
        publicationId,
        identity: candidate.identity,
        artifactId: candidate.artifactId,
        root: candidate.semanticRoot,
        backupRoot,
        backupParent,
        base: candidate.baseSHA256,
        ours: candidate.oursSHA256,
        theirs: candidate.theirsSHA256,
        candidate: candidate.sha256,
        checkPlanSHA256,
        targetFactsSHA256,
        operations: operations.map((op) => ({
          ordinal: op.ordinal,
          kind: op.kind,
          path: op.path,
          backupPath: op.backupPath,
          stagingPath: op.stagingPath,
          original: op.original,
          next:
            op.next === null
              ? null
              : {
                  path: op.next.path,
                  type: op.next.type,
                  mode: op.next.mode,
                  bytes: op.next.bytes,
                  sha256: op.next.sha256,
                  targetBytes: op.next.targetBytes,
                },
        })),
      }),
    )
    .digest("hex");
  return Object.freeze({
    publicationId,
    semanticRoot: candidate.semanticRoot,
    backupRoot,
    backupParent,
    candidate,
    checkPlanSHA256,
    targetFactsSHA256,
    operations,
    fingerprint,
  });
}
