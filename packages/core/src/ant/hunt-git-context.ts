import type { GitNestedInput } from "./hunt-snapshot-nested.js";
import type { GitCapturedBlob } from "./hunt-git-objects-types.js";
import type { GitObjectFileCapture, GitObjectStoreCapture } from "./hunt-snapshot-objects.js";
import type { GitIgnoreReadFailure } from "./hunt-snapshot-io.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";
import type { GitInputVersion } from "./hunt-git-inputs.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";

export type GitMetadataDescriptor = Readonly<{
  purpose:
    | "ref-root"
    | "head"
    | "reference"
    | "packed-refs"
    | "table-list"
    | "table"
    | "index"
    | "shared-index"
    | "exclude"
    | "ignore"
    | "excludes"
    | "object-map"
    | "nested-marker"
    | "nested-head"
    | "nested-commondir"
    | "nested-signature";
  sourcePath: string;
  privatePath: string;
  allowDirectory: boolean;
  source: GitSourceLayout;
}>;
export type GitMetadataProof = Readonly<{
  kind: "git-metadata-input";
  purpose: GitMetadataDescriptor["purpose"];
  path: string;
  privatePath: string;
  state:
    | "file"
    | "directory"
    | "symbolic-ref"
    | "nofollow"
    | "absent"
    | "not-directory"
    | "open-failed"
    | "fstat-failed"
    | "oversized"
    | "signature";
  readFailure?: GitIgnoreReadFailure;
  access?: Readonly<{
    mode: "X_OK";
    code: string | null;
    errno: number | null;
    directory: boolean;
  }>;
  bytes: number;
  sha256: string | null;
  version?: GitInputVersion;
  ancestors: readonly {
    path: string;
    version: GitInputVersion;
    linkSHA256?: string;
  }[];
  negative: readonly { path: string; code: "ENOENT" | "ENOTDIR" }[];
  resourcesClosed: true;
  ramOnly: true;
}>;
export type CapturedGitMetadata = Readonly<{
  descriptor: GitMetadataDescriptor;
  proof: GitMetadataProof;
  bytes: Buffer;
  check: () => Promise<void>;
  assert: () => void;
}>;
export type GitWorktreeLayout = Readonly<{
  source: GitSourceLayout;
  root: string | null;
  prefix: string;
  bare: boolean;
  assert: () => void;
}>;
/** Issued only by the same sealed view after its original writes and FDs have settled. */
export type GitPrivateRead = Readonly<{
  view: GitPrivateView;
  assert: () => void;
  check: () => Promise<void>;
}>;
export type GitPrivateView = Readonly<{
  cwd: string;
  gitDir: string;
  commonDir: string;
  worktree: string;
  map: (captured: CapturedGitMetadata) => Promise<void>;
  mapNested: (input: GitNestedInput) => Promise<void>;
  mapIgnoreBlob: (disk: CapturedGitMetadata, blob: GitCapturedBlob) => Promise<void>;
  mapSelectionKind: (entry: GitSelectionEntry) => Promise<void>;
  mapObject: (captured: GitObjectFileCapture) => Promise<void>;
  mapObjectStore: (captured: GitObjectStoreCapture) => Promise<void>;
  refreshSharedIndex: (captured: CapturedGitMetadata) => Promise<void>;
  freezeRead: () => Promise<GitPrivateRead>;
  checkCurrent: () => Promise<void>;
  assertCurrent: () => void;
  assert: () => void;
  check: () => Promise<void>;
  checkCwd: () => Promise<void>;
}>;
export type GitRefRoot = Readonly<{
  source: GitSourceLayout;
  path: string;
  privatePath: string;
  assert: () => void;
}>;
export type GitRefRoots = Readonly<{
  common: GitRefRoot;
  current: GitRefRoot;
  other: (worktree: string) => Promise<GitRefRoot>;
  assert: () => void;
}>;

export type GitRepositoryContext = Readonly<{
  layout: GitSourceLayout;
  format: GitRepositoryFormat;
  version: HuntGitVersion;
  privateView: GitPrivateView;
  worktree: GitWorktreeLayout;
  compatObjectMap: CapturedGitMetadata | null;
  refRoots: GitRefRoots;
  head: Readonly<
    | { kind: "unborn"; reference: string }
    | { kind: "oid"; oid: string; symbolicReference: string | null }
  >;
  branch: string | null;
  refClosureComplete: true;
  objectClosureComplete: false;
}>;

/** Actual original effective Git core facts, issued by the same completed config graph. */
export type GitExecutionSemantics = Readonly<{
  context: GitRepositoryContext;
  fileMode: boolean;
  symlinks: boolean;
  ignoreCase: boolean;
  precomposeUnicode: boolean;
}>;
