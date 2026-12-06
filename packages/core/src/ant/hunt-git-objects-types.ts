import type { CapturedGitMetadata, GitRepositoryContext } from "./hunt-git-context.js";
import type { GitObjectStoreCapture } from "./hunt-snapshot-objects.js";

// Real producer capabilities; permission is issued by one original HuntGitObjects instance.
export type GitStageMode = "100644" | "100755" | "120000" | "160000";
export type GitSparseOrigin = Readonly<{
  // Exact initial --sparse record, bound to captured main/shared checksum proofs.
  path: string; // Original trailing slash is retained.
  rawPath: Buffer;
  oid: string;
  mode: "040000";
  stage: 0;
  skipWorktree: true;
}>;
export type GitStageInput = Readonly<{
  // Full repository-relative path; sourcePrefix selection happens after this complete index proof.
  path: string;
  rawPath: Buffer;
  mode: GitStageMode;
  oid: string;
  stage: 0 | 1 | 2 | 3;
  skipWorktree: boolean;
  // blob is native-verified. gitlink is opaque metadata, not a claimed local commit object.
  objectType: "blob" | "gitlink";
  sparseOrigin: GitSparseOrigin | null;
}>;
export type GitSparseTreeTuple = Readonly<{
  origin: GitSparseOrigin;
  // Full repository coordinate from the exact origin prefix plus raw native tree name.
  path: string;
  rawPath: Buffer;
  mode: "040000" | GitStageMode;
  oid: string;
  objectType: "tree" | "blob" | "gitlink";
}>;
export type GitCapturedBlob = Readonly<{
  objects: GitObjectInputs;
  stage: GitStageInput;
  oid: string;
  objectType: "blob";
  bytes: Buffer;
  sha256: string;
  // These functions do not mint trust: the original Git instance checks its issued identity first.
  assertCurrent: () => void;
  assert: () => void;
}>;
export type GitObjectInputs = Readonly<{
  context: GitRepositoryContext;
  store: GitObjectStoreCapture;
  index: CapturedGitMetadata;
  sharedIndex: CapturedGitMetadata | null;
  indexChecksum: "verified" | "omitted" | "absent";
  sourceObjectStorePreserved: true;
  indexVersionConfirmed: true;
  stageGraphComplete: true;
  head: Readonly<
    | { kind: "commit"; oid: string; originalReferenceOID: string }
    | { kind: "unborn"; reference: string }
  >;
  stages: readonly GitStageInput[];
  stageRecords: readonly Buffer[]; // Actual full-stage NUL records accepted once by the native producer.
  sparseOrigins: readonly GitSparseOrigin[];
  sparseTrees: readonly GitSparseTreeTuple[];
  stageGraphSHA256: string;
  // Cheap per-directory/record gate: original signal/task/Git owner/cap identity and deadline.
  // No repeated whole-store or private payload hashing in a scan/matcher CPU loop.
  assertCurrent: () => void;
  // Full synchronous identity, RAM fingerprint, source/negative/version assertions.
  // File content replay/hash is async check(), not a pretend synchronous 2GiB hash.
  assert: () => void;
  // Original retained Promise and same Snapshot FD/firstClose check at actual native boundaries/final.
  check: () => Promise<void>;
  // Exact issued stage0 + skip + basename .gitignore + native blob type only, including120000.
  // Other stages, gitlinks, caller-created stage objects, full-read failures and successful directories
  // never become a fallback permission. Ignore owns the actual source read-failure eligibility proof.
  blob: (stage: GitStageInput) => Promise<GitCapturedBlob>;
  assertBlob: (captured: GitCapturedBlob) => void;
}>;
