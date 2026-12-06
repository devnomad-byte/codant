import type { WorkspaceDiffConversionHints } from "../context/workspace-diff-schema.js";
import type { WorkspaceDiffRawComparison } from "./workspace-diff-compare.js";

export type WorkspaceDiffView = "staged" | "worktree" | "untracked";
export type WorkspaceDiffReason =
  | "inventory"
  | "capture-budget"
  | "git-budget"
  | "source-unavailable"
  | "source-excluded"
  | "source-changed"
  | "unsupported"
  | "opaque-repository"
  | "not-compared";
export interface WorkspaceDiffSide {
  readonly kind: "absent" | "blob" | "file" | "symlink" | "gitlink" | "unsupported";
  readonly mode?: string;
  readonly oid?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly version?: Readonly<Record<string, string>>;
  readonly linkOutside?: boolean;
}
export interface WorkspaceDiffFile {
  readonly path: string;
  readonly repositoryPath: string;
  readonly view: WorkspaceDiffView;
  readonly stage: 0 | 1 | 2 | 3;
  readonly conflicted: boolean;
  readonly flags: Readonly<{
    skipWorktree: boolean;
    assumeUnchanged: boolean;
    intentToAdd: boolean;
    sparseInherited: boolean;
  }>;
  readonly from: WorkspaceDiffSide;
  readonly to: WorkspaceDiffSide;
  readonly complete: boolean;
  readonly status:
    | "equal"
    | "changed"
    | "added"
    | "deleted"
    | "mode-changed"
    | "conflict"
    | "intent-to-add"
    | "sparse-absent"
    | "opaque"
    | "partial";
  readonly reason?: WorkspaceDiffReason;
  readonly equalityProof?: "original-oid" | "captured-sha256";
  readonly metadataOnly?: boolean;
  readonly comparison?: WorkspaceDiffRawComparison;
}
export interface WorkspaceDiffManifest {
  readonly kind: "raw-bytes";
  readonly conversionHints?: WorkspaceDiffConversionHints;
  readonly complete: boolean;
  readonly inventoryComplete: boolean;
  readonly sourceVersionsConfirmed: boolean;
  readonly head: Readonly<{ kind: "commit" | "unborn"; oid?: string }>;
  readonly files: readonly WorkspaceDiffFile[];
  readonly reasons: readonly WorkspaceDiffReason[];
  readonly counts: Readonly<{
    paths: number;
    records: number;
    compared: number;
    equal: number;
    changed: number;
    partial: number;
  }>;
  readonly provenance: Readonly<{
    stageGraphSHA256: string;
    sourceRecordCount: number;
    sourceRecordSHA256: string;
  }>;
}
