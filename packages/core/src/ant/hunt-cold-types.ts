import type { HuntArtifactIdentity } from "./hunt-artifact.js";

export type HuntColdVersion = Readonly<
  Record<"dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink", string>
>;
export type HuntColdFile = Readonly<{
  path: string;
  bytes: number;
  sha256: string;
  version: HuntColdVersion;
}>;
export type HuntColdOrigin = Readonly<
  HuntArtifactIdentity & {
    artifactId: string;
    dir: string;
    path: string;
  }
>;
/** Historical content only. No historical lease, approval, execution or Snapshot issuer is restored. */
export type HuntColdTreeEntry = Readonly<{
  path: string;
  type: "file" | "directory" | "symlink";
  mode: string;
  bytes: number;
  sha256: string | null;
  comparisonSHA256: string | null;
  targetBytes: string | null;
  comparisonTargetBytes: string | null;
  repositoryPath: string | null;
  gitMode: "100644" | "100755" | "120000" | null;
}>;
export type HuntColdTree = Readonly<{
  source: "verified-retained-cold-tree";
  sourceRoot: string;
  entries: readonly HuntColdTreeEntry[];
  sha256: string;
  complete: true;
  exclusions: readonly Readonly<{ path: string; reason: string }>[];
  assertCurrent: () => void;
  check: () => Promise<void>;
  pump: (entry: HuntColdTreeEntry, accept: (raw: Buffer) => Promise<void>) => Promise<void>;
}>;
export type HuntColdArtifactInput = Readonly<{
  source: "verified-retained-cold-artifact";
  version: 1;
  origin: HuntColdOrigin;
  manifest: HuntColdFile;
  graph: HuntColdFile;
  originalBaselineSHA256: string;
  originalBaseSHA256: string;
  candidateSHA256: string;
  base: HuntColdTree;
  theirs: HuntColdTree;
  assertCurrent: () => void;
  check: () => Promise<void>;
  finish: () => Promise<void>;
  assertPhysicalSettled: () => void;
}>;
/** API selects with original inventory/journal issuer; loader may only read this exact selection. */
export type HuntColdSelection = Readonly<{
  origin: HuntColdOrigin;
  manifest: HuntColdFile;
  graph: Readonly<{ path: string; bytes: number; sha256: string }>;
  candidateRoot: string;
  candidateSHA256: string;
  baseSHA256: string;
  baselineSHA256: string;
  mode: "git" | "fs";
  exclusions: readonly Readonly<{ path: string; reason: string }>[];
}>;
export type HuntColdSelectionSource = Readonly<{
  assert: (selection: HuntColdSelection) => void;
  check: (selection: HuntColdSelection) => Promise<void>;
  readManifest: (
    selection: HuntColdSelection,
    record: (value: unknown) => void,
  ) => Promise<HuntColdFile>;
}>;
