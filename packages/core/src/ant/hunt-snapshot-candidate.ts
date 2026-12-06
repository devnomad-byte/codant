import { gitStagePathText } from "./hunt-git-index.js";
import { HuntCandidateVerification } from "./hunt-candidate-verification.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
import { join } from "node:path";
import type { BigIntStats } from "node:fs";

import { HuntExecutionFilesystem } from "./hunt-execution-filesystem.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import { pumpHuntMergeInput } from "./hunt-merge-input.js";
import type {
  HuntMergeInputTree as HuntRetainedTree,
  HuntMergeInputEntry as HuntTreeEntry,
} from "./hunt-merge-input.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type HuntCandidateBackend = Readonly<{
  root: string;
  treeRoot: string;
  commonDir: string;
  format: GitRepositoryFormat | null;
  index: Readonly<{ base: string; ours: string; theirs: string; candidate: string }>;
  assertCurrent: () => void;
  check: () => Promise<void>;
}>;
type CandidateRefs = {
  purpose?: "predecessor";
  artifact: HuntArtifact;
  signal: AbortSignal;
  physical: HuntSnapshotIO;
  guard: () => void;
  metadata: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  assertExecution: (root: HuntExecutionRoot) => void;
  assertTree: (tree: HuntRetainedTree) => void;
};

/** Only this Snapshot creates the fixed candidate roots, private indexes and retained patch outputs. */
export class HuntSnapshotCandidate {
  #backend: HuntCandidateBackend | undefined;
  #preparing: Promise<HuntCandidateBackend> | undefined;
  #action: HuntPreparationAction | undefined;
  #complete = false;
  #sequence = 0;
  readonly #treeEntries = new Map<HuntRetainedTree, ReadonlySet<HuntTreeEntry>>();
  #outputBytes = 0;
  #materializedBytes = 0;
  #sealed: string | undefined;
  readonly #materialized = new Map<string, MaterializedFile>();
  readonly #verification: HuntCandidateVerification;
  readonly #outputs = new Set<MaterializedFile>();
  readonly #filesystem: HuntExecutionFilesystem;
  constructor(private readonly refs: CandidateRefs) {
    this.#verification = new HuntCandidateVerification({
      ...refs,
      completeModes: refs.purpose === "predecessor",
    });
    this.#filesystem = new HuntExecutionFilesystem({
      artifactRoot: refs.artifact.dir,
      completeModes: refs.purpose === "predecessor",
      physical: refs.physical,
      guard: () => this.#guard(),
      runtimeGuard: refs.guard,
      metadata: refs.metadata,
      facts: refs.facts,
      assertEntry: () => {
        throw new Error("候选writer不从caller路径创建baseline权限");
      },
    });
  }
  #guard(): void {
    this.refs.guard();
    if (!this.#complete) this.#action?.assertCurrent();
  }
  #writable(backend: HuntCandidateBackend): void {
    this.assert(backend);
    if (this.#complete) throw new Error("完整候选已封口，不派发新的输出");
    this.#action?.assertCurrent();
  }
  prepare(root: HuntExecutionRoot, action: HuntPreparationAction): Promise<HuntCandidateBackend> {
    this.refs.guard();
    this.refs.assertExecution(root);
    action.assertFor(this.refs.artifact, this.refs.signal);
    action.assertPhase(this.refs.purpose ?? "candidate");
    action.assertCurrent();
    if (this.#preparing !== undefined) {
      if (action !== this.#action) throw new Error("候选不得替换原动作");
      return this.#preparing;
    }
    this.#action = action;
    return (this.#preparing = (async () => {
      const dir = await this.#filesystem.directory(
        join(this.refs.artifact.dir, this.refs.purpose ?? "candidate"),
      );
      const treeRoot = await this.#filesystem.directory(join(dir, "tree"));
      const commonDir = join(dir, "git");
      const format = root.git?.backend.format ?? null;
      if (format !== null) {
        for (const path of [
          commonDir,
          join(commonDir, "objects", "info"),
          join(commonDir, "refs", "heads"),
          join(commonDir, "info"),
        ])
          await this.#filesystem.directory(path);
        const version =
          format.objectFormat === "sha256" || format.compatObjectFormat !== null ? 1 : 0;
        const config =
          "[core]\nrepositoryformatversion = " +
          version +
          "\nbare = true\nfilemode = true\nignorecase = false\nprecomposeunicode = false\n[extensions]\n" +
          (format.objectFormat === "sha1" ? "" : "objectformat = " + format.objectFormat + "\n") +
          (format.compatObjectFormat === null
            ? ""
            : "compatobjectformat = " + format.compatObjectFormat + "\n");
        await this.#filesystem.writeMetadata(join(commonDir, "config"), Buffer.from(config));
        await this.#filesystem.writeMetadata(
          join(commonDir, "HEAD"),
          Buffer.from("ref: refs/heads/codant-candidate\n"),
        );
        // Highest-precedence fixed attributes keep raw bytes and the built-in binary-aware driver.
        await this.#filesystem.writeMetadata(
          join(commonDir, "info", "attributes"),
          Buffer.from("* merge=text -filter -text -ident\n"),
        );
      }
      const backend: HuntCandidateBackend = Object.freeze({
        root: dir,
        treeRoot,
        commonDir,
        format,
        index: Object.freeze({
          base: join(dir, "base.index"),
          ours: join(dir, "ours.index"),
          theirs: join(dir, "theirs.index"),
          candidate: join(dir, "candidate.index"),
        }),
        assertCurrent: () => this.assert(backend),
        check: async () => {
          this.assert(backend);
          await this.#filesystem.checkDirectories();
          await this.#filesystem.checkMetadata();
          this.assert(backend);
        },
      });
      this.#backend = backend;
      this.assert(backend);
      return backend;
    })());
  }
  describe(): HuntCandidateBackend {
    if (this.#backend === undefined) throw new Error("候选backend尚未实际创建");
    this.assert(this.#backend);
    return this.#backend;
  }
  assert(backend: HuntCandidateBackend): void {
    this.#guard();
    if (backend !== this.#backend) throw new Error("候选backend不是同Snapshot排他发行");
    this.#filesystem.assertRoot(backend.root);
    this.#filesystem.assertRoot(backend.treeRoot);
    if (backend.format !== null) this.#filesystem.assertRoot(backend.commonDir);
  }
  async retainOutput(
    backend: HuntCandidateBackend,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
  ): Promise<MaterializedFile> {
    this.#writable(backend);
    const output = await this.#filesystem.writeStream(
      join(backend.root, "output-" + this.#sequence++ + ".blob"),
      (write) =>
        pump(async (bytes) => {
          if (this.#outputBytes + bytes.length > 2 * 1024 ** 3)
            throw new Error("候选patch/blob输出累计2GiB超限");
          this.#outputBytes += bytes.length;
          await write(bytes);
        }),
    );
    this.#outputs.add(output);
    return output;
  }
  pumpOutput(
    backend: HuntCandidateBackend,
    output: MaterializedFile,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assert(backend);
    if (!this.#outputs.has(output)) throw new Error("候选输出并非同原wx实际产物");
    return this.#filesystem.pumpStored(output, accept);
  }
  async materializeFile(
    backend: HuntCandidateBackend,
    path: string,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
    expected: { bytes: number; sha256: string; mode: string },
  ): Promise<MaterializedFile> {
    this.#writable(backend);
    gitStagePathText(Buffer.from(path), false);
    if (this.#materializedBytes + expected.bytes > 2 * 1024 ** 3)
      throw new Error("完整物化候选累计2GiB超限");
    this.#materializedBytes += expected.bytes;
    const output = await this.#filesystem.writePayload(
      join(backend.treeRoot, ...path.split("/")),
      pump,
      expected,
    );
    this.#materialized.set(path, output);
    return output;
  }
  pumpMaterialized(
    backend: HuntCandidateBackend,
    path: string,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assert(backend);
    const output = this.#materialized.get(path);
    if (output === undefined) throw new Error("候选file缺同wx输出cap");
    return this.#filesystem.pumpStored(output, accept);
  }
  readMaterializedLink(
    backend: HuntCandidateBackend,
    digest: string,
    path: string,
  ): Promise<Buffer> {
    this.assert(backend);
    return this.#verification.readLink(backend.treeRoot, digest, path);
  }
  rootFacts(backend: HuntCandidateBackend, digest: string) {
    this.assert(backend);
    return this.#verification.rootFacts(backend.treeRoot, digest);
  }
  async materializeDirectory(backend: HuntCandidateBackend, path: string): Promise<void> {
    this.#writable(backend);
    if (path !== ".") gitStagePathText(Buffer.from(path), false);
    await this.#filesystem.directory(
      path === "." ? backend.treeRoot : join(backend.treeRoot, ...path.split("/")),
    );
  }
  async materializeLink(
    backend: HuntCandidateBackend,
    path: string,
    text: Buffer,
    directory: boolean,
  ): Promise<void> {
    this.#writable(backend);
    gitStagePathText(Buffer.from(path), false);
    await this.#filesystem.link(
      join(backend.treeRoot, ...path.split("/")),
      text,
      directory ? "dir" : "file",
    );
  }
  async directoryMode(backend: HuntCandidateBackend, path: string, mode: string): Promise<void> {
    this.#writable(backend);
    await this.#filesystem.directoryMode(
      path === "." ? backend.treeRoot : join(backend.treeRoot, ...path.split("/")),
      Number(BigInt(mode) & 0o777n),
      this.refs.purpose === "predecessor" ? mode : undefined,
    );
  }
  pumpTree(
    tree: HuntRetainedTree,
    entry: HuntTreeEntry,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.#guard();
    this.refs.assertTree(tree);
    let entries = this.#treeEntries.get(tree);
    if (entries === undefined) this.#treeEntries.set(tree, (entries = new Set(tree.entries)));
    if (!entries.has(entry)) throw new Error("候选blob输入缺同实际全树entry");
    return pumpHuntMergeInput(tree, entry, accept);
  }
  async seal(
    backend: HuntCandidateBackend,
    nodes: readonly HuntMergeNode[],
    links: ReadonlyMap<string, Buffer>,
  ): Promise<string> {
    this.#writable(backend);
    const digest = await this.#verification.seal(backend.treeRoot, nodes, links);
    await backend.check();
    this.#sealed = digest;
    return digest;
  }
  async checkSealed(backend: HuntCandidateBackend, digest: string): Promise<void> {
    this.assert(backend);
    if (digest !== this.#sealed) throw new Error("候选缺同原完整物化seal");
    await this.#verification.check(backend.treeRoot, digest);
    await backend.check();
  }
  complete(backend: HuntCandidateBackend): void {
    this.#writable(backend);
    this.#complete = true;
    this.assert(backend);
  }
}
