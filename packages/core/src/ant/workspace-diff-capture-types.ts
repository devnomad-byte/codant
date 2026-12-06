import type { SnapshotEntry } from "./hunt-snapshot-verification.js";

import type { ToolReadOwner } from "./tool-read.js";

type Facts = SnapshotEntry["facts"];
export interface WorkspaceDiffPayload {
  readonly bytes: number;
  readonly sha256: string;
}
export type WorkspaceDiffSourceEntry =
  | Readonly<{
      kind: "file";
      path: string;
      mode: string;
      version: Facts;
      payload: WorkspaceDiffPayload;
    }>
  | Readonly<{
      kind: "symlink";
      path: string;
      version: Facts;
      targetBase64: string;
      outside: boolean;
      payload?: WorkspaceDiffPayload;
    }>
  | Readonly<{ kind: "absent"; path: string }>
  | Readonly<{ kind: "unsupported"; path: string; version: Facts }>;

export interface WorkspaceDiffCaptureSource {
  readonly workspaceRoot: string;
  readonly parentDirectory: string;
  readonly scope: object;
  readonly readOwner: ToolReadOwner;
  readonly signal: AbortSignal;
  readonly excludedRoots: readonly string[];
  assertCurrent(): void;
}
