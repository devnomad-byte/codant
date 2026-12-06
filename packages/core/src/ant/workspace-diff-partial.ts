import { relative, resolve, sep } from "node:path";

import { contains } from "./read-boundary.js";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffManifest,
  WorkspaceDiffReason,
} from "./workspace-diff-types.js";
import type { WorkspaceDiffIndexFlags } from "./workspace-diff-index-flags.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";

/** Cold original index metadata, with no source object, executable, FD or read capability. */
export interface WorkspaceDiffKnownIndex {
  readonly workspaceRoot: string;
  readonly repositoryRoot: string;
  readonly path: string | undefined;
  readonly excludedRoots: readonly string[];
  readonly captureDirectory: string;
  readonly head: WorkspaceDiffManifest["head"];
  readonly stageGraphSHA256: string;
  readonly stages: readonly Readonly<{
    path: string;
    mode: string;
    oid: string;
    stage: 0 | 1 | 2 | 3;
    skipWorktree: boolean;
    assumeUnchanged: boolean;
    intentToAdd: boolean;
    sparseInherited: boolean;
  }>[];
}
export function freezeWorkspaceDiffKnownIndex(
  workspaceRoot: string,
  repositoryRoot: string,
  path: string | undefined,
  excludedRoots: readonly string[],
  captureDirectory: string,
  objects: GitObjectInputs,
  flags: WorkspaceDiffIndexFlags,
): WorkspaceDiffKnownIndex {
  objects.assert();
  return Object.freeze({
    workspaceRoot,
    repositoryRoot,
    path,
    excludedRoots: Object.freeze([...excludedRoots]),
    captureDirectory,
    head: Object.freeze(
      objects.head.kind === "commit"
        ? { kind: "commit", oid: objects.head.oid }
        : { kind: "unborn" },
    ),
    stageGraphSHA256: objects.stageGraphSHA256,
    stages: Object.freeze(
      flags.stages.map((value) =>
        Object.freeze({
          path: value.stage.path,
          mode: value.stage.mode,
          oid: value.stage.oid,
          stage: value.stage.stage,
          skipWorktree: value.skipWorktree,
          assumeUnchanged: value.assumeUnchanged,
          intentToAdd: value.intentToAdd,
          sparseInherited: value.sparseInherited,
        }),
      ),
    ),
  });
}

/** A failed later admission cannot erase already issued index facts or invent HEAD/WIP truth. */
export function partialWorkspaceDiffManifest(
  known: WorkspaceDiffKnownIndex,
  records: Readonly<{ count: number; sha256: string }>,
  reason: WorkspaceDiffReason,
): WorkspaceDiffManifest {
  const files: WorkspaceDiffFile[] = [],
    paths = new Set<string>(),
    reasons = new Set<WorkspaceDiffReason>(["inventory", reason]);
  for (const entry of known.stages) {
    const absolute = resolve(known.repositoryRoot, ...entry.path.split("/"));
    if (!contains(known.workspaceRoot, absolute, false)) continue;
    const path = relative(known.workspaceRoot, absolute).split(sep).join("/");
    if (
      known.path !== undefined &&
      known.path !== path &&
      !(entry.mode === "160000" && known.path.startsWith(path + "/"))
    )
      continue;
    const excluded =
      known.excludedRoots.some((root) => contains(root, absolute, true)) ||
      contains(known.captureDirectory, absolute, true);
    const originalReason = excluded ? ("source-excluded" as const) : reason;
    reasons.add(originalReason);
    paths.add(path);
    const indexed = Object.freeze({
      kind: entry.mode === "160000" ? ("gitlink" as const) : ("blob" as const),
      mode: entry.mode,
      oid: entry.oid,
    });
    const unavailable = Object.freeze({ kind: "unsupported" as const });
    const base = {
      path,
      repositoryPath: entry.path,
      stage: entry.stage,
      conflicted: entry.stage !== 0,
      flags: Object.freeze({
        skipWorktree: entry.skipWorktree,
        assumeUnchanged: entry.assumeUnchanged,
        intentToAdd: entry.intentToAdd,
        sparseInherited: entry.sparseInherited,
      }),
      complete: false,
      status: "partial" as const,
      reason: originalReason,
    };
    files.push(
      Object.freeze({ ...base, view: "staged", from: unavailable, to: indexed }),
      Object.freeze({ ...base, view: "worktree", from: indexed, to: unavailable }),
    );
  }
  return Object.freeze({
    kind: "raw-bytes",
    complete: false,
    inventoryComplete: false,
    sourceVersionsConfirmed: false,
    head: known.head,
    files: Object.freeze(files),
    reasons: Object.freeze([...reasons]),
    counts: Object.freeze({
      paths: paths.size,
      records: files.length,
      compared: 0,
      equal: 0,
      changed: 0,
      partial: files.length,
    }),
    provenance: Object.freeze({
      stageGraphSHA256: known.stageGraphSHA256,
      sourceRecordCount: records.count,
      sourceRecordSHA256: records.sha256,
    }),
  });
}
