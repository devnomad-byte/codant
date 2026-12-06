import { isAbsolute, relative, sep } from "node:path";

import type { HuntArtifact, HuntArtifactData } from "./hunt-artifact.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntGitObjectRead } from "./hunt-snapshot-objects.js";
import type { HuntTreeAnnotation } from "./hunt-snapshot-retained.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";

interface SnapshotRuntime {
  readonly sourceRoot: string;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly progress: () => void;
  readonly protectedPaths?: readonly Readonly<{ path: string; reason: string }>[];
}
export interface HuntSnapshotDeps extends SnapshotRuntime {
  readonly artifact: HuntArtifact;
  readonly parentGitObjects?: HuntGitObjectRead;
  readonly execution?: ExecutionLease;
  readonly storageName?: "result" | "target" | "predecessor-target";
  readonly annotateTree?: (entry: WorkingBaselineEntry) => HuntTreeAnnotation | undefined;
}
export interface WorkspaceDiffSnapshotDeps extends SnapshotRuntime {
  readonly sourceCapture: Readonly<{
    kind: "workspace-diff" | "git-read";
    directory: string;
    path?: string;
    excludedPath: (path: string) => string | undefined;
    append: (data: HuntArtifactData, guard: () => void) => Promise<void>;
    consumedBytes?: () => number;
    consumeBytes?: (bytes: number) => void;
    consumeMetadata?: (bytes: number) => void;
  }>;
  readonly storageName?: undefined;
  readonly annotateTree?: undefined;
}
export type SnapshotDeps = HuntSnapshotDeps | WorkspaceDiffSnapshotDeps;

export interface SnapshotLimits {
  readonly fileBytes: number;
  readonly sourceBytes: number;
  readonly entries: number;
  readonly pathBytes: number;
  readonly metadataBytes: number;
}
export const HUNT_SNAPSHOT_LIMITS: SnapshotLimits = Object.freeze({
  fileBytes: 32 * 1024 * 1024,
  sourceBytes: 2 * 1024 ** 3,
  entries: 100_000,
  pathBytes: 4096,
  metadataBytes: 32 * 1024 * 1024,
});
const DIFF_SOURCE_LIMITS = Object.freeze({
  fileBytes: 8 * 1024 * 1024,
  sourceBytes: 32 * 1024 * 1024,
  entries: 10_000,
  pathBytes: 4096,
  metadataBytes: 4 * 1024 * 1024,
});

/** Actual read captures supply their private directory and append source records, never a fake Hunt artifact. */
export class SnapshotSource {
  constructor(private readonly deps: SnapshotDeps) {
    const directory = this.directory;
    if (!isAbsolute(directory) || directory.includes("\0") || Buffer.byteLength(directory) > 4096)
      throw new Error("原Snapshot来源缺绝对私有目录，未发行。");
    if (
      "sourceCapture" in deps &&
      !["workspace-diff", "git-read"].includes(deps.sourceCapture.kind)
    )
      throw new Error("未知只读来源，未发行Snapshot。");
  }

  get directory(): string {
    return "sourceCapture" in this.deps
      ? this.deps.sourceCapture.directory
      : this.deps.artifact.dir;
  }
  get requestedPath(): string | undefined {
    return "sourceCapture" in this.deps ? this.deps.sourceCapture.path : undefined;
  }
  get readOnly(): boolean {
    return "sourceCapture" in this.deps;
  }
  protectedPath(path: string, root?: string): string | undefined {
    if ("sourceCapture" in this.deps) return this.deps.sourceCapture.excludedPath(path);
    if (root === undefined) throw new Error("原排除缺真实root");
    const key = relative(root, path).split(sep).join("/");
    return this.deps.protectedPaths?.find((entry) => entry.path === key)?.reason;
  }
  assertReadablePath(path: string): void {
    if ("sourceCapture" in this.deps && this.deps.sourceCapture.excludedPath(path) !== undefined)
      throw new Error("原宿主数据根不属此次差异读取范围，未派发来源IO。");
  }
  consumedBytes(fallback: number): number {
    return "sourceCapture" in this.deps
      ? (this.deps.sourceCapture.consumedBytes?.() ?? fallback)
      : fallback;
  }
  consumeBytes(bytes: number): void {
    if ("sourceCapture" in this.deps) this.deps.sourceCapture.consumeBytes?.(bytes);
  }
  consumeMetadata(bytes: number): void {
    if ("sourceCapture" in this.deps) this.deps.sourceCapture.consumeMetadata?.(bytes);
  }
  get limits(): SnapshotLimits {
    return this.readOnly ? DIFF_SOURCE_LIMITS : HUNT_SNAPSHOT_LIMITS;
  }
  get managedExclusion(): Readonly<{ path: string; reason: string }> {
    return Object.freeze({
      path: this.directory,
      reason:
        "sourceCapture" in this.deps
          ? "original-" + this.deps.sourceCapture.kind + "-source"
          : "original-managed-artifact",
    });
  }

  hunt(): HuntSnapshotDeps {
    if ("sourceCapture" in this.deps)
      throw new Error("普通会话只读来源不是围猎执行或发布工件，未授权。");
    return this.deps;
  }

  async append(data: HuntArtifactData, guard: () => void): Promise<void> {
    guard();
    if ("sourceCapture" in this.deps) await this.deps.sourceCapture.append(data, guard);
    else return this.deps.artifact.append(data.kind, guard, data);
    guard();
  }
}
