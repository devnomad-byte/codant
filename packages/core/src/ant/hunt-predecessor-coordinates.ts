import { nativeExecutableBits } from "../platform.js";
import { gitStagePathText } from "./hunt-git-index.js";
import { HuntSnapshotPredecessor } from "./hunt-predecessor.js";
import type { HuntPredecessorSeed } from "./hunt-predecessor.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntExecutionEntryOrigin } from "./hunt-snapshot-execution.js";
import type { GitExecutionSemantics } from "./hunt-git-context.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
type Entry = Pick<WorkingBaselineEntry, "path" | "type" | "mode">;
/** Current namespace coordinates and authenticated seed links share the original execution issuer. */
export class HuntPredecessorCoordinates {
  readonly #nodes = new Map<string, HuntMergeNode>();
  #seed: HuntPredecessorSeed | undefined;
  constructor(
    private readonly refs: {
      origins: ReadonlyMap<string, HuntExecutionEntryOrigin>;
      assertRoot: (root: HuntExecutionRoot) => void;
      semantics: () => GitExecutionSemantics | undefined;
    },
  ) {}
  accept(root: HuntExecutionRoot, seed: HuntPredecessorSeed): void {
    this.refs.assertRoot(root);
    HuntSnapshotPredecessor.assertIssued(seed);
    if (
      this.#seed !== undefined ||
      seed.identity !== root.identity ||
      seed.artifactId !== root.artifactId ||
      seed.executionRoot !== root.executionRoot
    )
      throw new Error("seed projection is not this new execution namespace");
    this.#seed = seed;
    for (const node of seed.nodes) this.#nodes.set(node.path, node);
  }
  repositoryPath(root: HuntExecutionRoot, path: string): string {
    this.refs.assertRoot(root);
    if (path !== ".") gitStagePathText(Buffer.from(path), false);
    if (root.git === null) throw new Error("FS seed has no Git namespace coordinate");
    return (
      this.refs.origins.get(path)?.repositoryPath ??
      root.git.backend.prefix + (path === "." ? "" : path)
    );
  }
  gitMode(root: HuntExecutionRoot, entry: Entry): "100644" | "100755" | "120000" {
    this.refs.assertRoot(root);
    const origin = this.refs.origins.get(entry.path),
      semantics = this.refs.semantics();
    if (entry.type === "symlink") return "120000";
    if (entry.type !== "file") throw new Error("directory cannot mint a Git leaf mode");
    return origin?.gitMode === "120000" && semantics?.symlinks === false
      ? "120000"
      : semantics?.fileMode === false && origin?.gitMode !== undefined && origin.gitMode !== null
        ? origin.gitMode
        : nativeExecutableBits() && (BigInt(entry.mode) & 0o111n) !== 0n
          ? "100755"
          : "100644";
  }
  annotation(
    root: HuntExecutionRoot,
    entry: WorkingBaselineEntry,
  ): Readonly<{ mode?: string; link?: Buffer; comparisonLink?: Buffer }> | undefined {
    this.refs.assertRoot(root);
    const seed = this.#seed,
      node = this.#nodes.get(entry.path);
    if (seed === undefined || node === undefined) return;
    HuntSnapshotPredecessor.assertIssued(seed);
    if (entry.path === ".")
      return { mode: entry.mode === seed.executionRootMode ? node.mode : entry.mode };
    if (
      entry.type === "symlink" &&
      node.type === "symlink" &&
      entry.targetBytes === node.materializedTargetBytes
    ) {
      if (node.targetBytes === null || node.materializedTargetBytes === undefined)
        throw new Error("seed semantic link lacks retained raw bytes");
      return {
        link: Buffer.from(node.targetBytes, "base64"),
        comparisonLink: Buffer.from(node.materializedTargetBytes, "base64"),
      };
    }
  }
}
