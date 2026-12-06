import type { HuntArtifactIdentity } from "./hunt-artifact.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { FileVersion } from "./file-version.js";

export type OriginalExecutionRead = Readonly<{
  path: string;
  bytes: number;
  sha256: string;
  artifactId: string;
  baselineSHA256: string;
}>;

export type OriginalExecutionReadObserver = (
  path: string,
  resolvedPath: string,
) => Promise<((observed: FileVersion) => Promise<OriginalExecutionRead | undefined>) | undefined>;

/** This shape carries facts; only the original Snapshot's identity registry grants authority. */
export type HuntExecutionBackend = Readonly<{
  baseline: GitWorkingBaseline;
  artifactId: string;
  artifactRoot: string;
  worktreeRoot: string;
  executionRoot: string;
  gitDir: string;
  commonDir: string;
  index: string;
  snapshotIndex: string;
  prefix: string;
  format: GitRepositoryFormat;
  assertCurrent: () => void;
  check: () => Promise<void>;
}>;

export type ExecutionFileInput = Readonly<{
  backend: HuntExecutionBackend;
  entry: WorkingBaselineEntry;
  repositoryPath: string;
  mode: "100644" | "100755" | "120000";
  bytes: number;
  sha256: string;
  pump: (write: (bytes: Buffer) => Promise<void>) => Promise<void>;
}>;

/** Actual original HuntGitExecution registers this fulfilled result, never a caller object. */
export type GitPreparedExecution = Readonly<{
  backend: HuntExecutionBackend;
  objects: GitObjectInputs;
  snapshotTree: string;
  snapshotCommit: string;
  unmergedPaths: readonly string[];
  missingPaths: readonly string[];
  skippedPaths: readonly string[];
  gitlinkPaths: readonly string[];
  assertCurrent: () => void;
}>;

/** Mutable business files have an identity guard; immutable original inputs retain their own checks. */
export type HuntExecutionRoot = Readonly<{
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  semanticRoot: string;
  sourceExecutionRoot: string;
  executionRoot: string;
  worktreeRoot: string;
  backupRoot: string;
  baselineSHA256: string;
  mode: "git" | "fs";
  git: GitPreparedExecution | null;
  necessaryReadRoots: readonly string[];
  necessaryWriteRoots: readonly string[];
  exclusions: readonly Readonly<{ path: string; reason: string }>[];
  assertCurrent: () => void;
  checkBaseline: () => Promise<void>;
  originalReadFile?: OriginalExecutionReadObserver;
}>;
