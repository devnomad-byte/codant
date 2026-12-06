import { createHash } from "node:crypto";
import { gitHostPrefix, fixedGitEnvironment } from "./git-read.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type { HuntGitStdinProducer, ProcessOwner } from "./hunt-git-process.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import type { HuntCandidateBackend } from "./hunt-snapshot-candidate.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";
import type {
  HuntMergeInputTree as HuntRetainedTree,
  HuntMergeInputEntry as HuntTreeEntry,
} from "./hunt-merge-input.js";
import { parseCapturedGitStageRecords, gitStagePathText } from "./hunt-git-index.js";
import type { GitNativeIndexRecord } from "./hunt-git-index.js";

export type HuntGitMergedTree = Readonly<{
  backend: HuntCandidateBackend;
  trees: Readonly<{ base: string; ours: string; theirs: string }>;
  tree: string | null;
  patch: MaterializedFile;
  stages: readonly GitNativeIndexRecord[];
  conflicts: readonly GitNativeIndexRecord[];
  applyCode: number;
  applyStderrSHA256: string;
  applyStderrBytes: string;
  status: "clean" | "conflicted" | "failed";
  assertCurrent: () => void;
}>;
type GitCandidateRefs = {
  purpose?: "predecessor";
  executable: () => string;
  signal: AbortSignal;
  guard: () => void;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  failure: (error: unknown) => void;
};

/** The same original Git process registry computes all three complete trees and a private index. */
export class HuntGitCandidate {
  #original: Promise<HuntGitMergedTree> | undefined;
  #issued: HuntGitMergedTree | undefined;
  #snapshot: HuntSnapshot | undefined;
  #action: HuntPreparationAction | undefined;
  #remaining = 32 * 1024 * 1024;
  #deadline = 0;
  readonly #coordinates = new Map<string, Buffer>();
  constructor(private readonly refs: GitCandidateRefs) {}
  #io() {
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("native merge lacks original Snapshot");
    return this.refs.purpose === "predecessor"
      ? snapshot.describePredecessorIO()
      : snapshot.describeCandidateIO();
  }
  #assertTree(tree: HuntRetainedTree, base: boolean): void {
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("native merge lacks original Snapshot");
    if (this.refs.purpose === "predecessor") snapshot.assertPredecessorTree(tree);
    else {
      if (!("baseline" in tree))
        throw new Error("normal final merge cannot adopt historical cold tree");
      if (base) snapshot.assertRetainedTree(tree);
      else snapshot.assertCapturedTree(tree);
    }
  }
  async #checkTree(tree: HuntRetainedTree, base: boolean): Promise<void> {
    this.#assertTree(tree, base);
    if (base) await tree.check();
    else {
      if (!("baseline" in tree)) throw new Error("normal current source lacks real live Snapshot");
      await this.#snapshot?.checkCapturedSource(tree);
    }
  }
  #guard(backend: HuntCandidateBackend): void {
    this.refs.guard();
    if (Date.now() >= this.#deadline) throw new Error("完整三方候选Git累计30秒预算耗尽");
    this.#action?.assertCurrent();
    this.#io().assert(backend);
  }
  async #run(
    backend: HuntCandidateBackend,
    args: string[],
    index: string,
    pump?: (write: (bytes: Buffer) => Promise<void>) => Promise<void>,
    accept?: (bytes: Buffer) => Promise<void>,
    patchInput = false,
  ): Promise<{ code: number | null; bytes: Buffer; stderrSHA256: string; stderrBytes: string }> {
    this.#guard(backend);
    const values: Buffer[] = [];
    let abort: unknown;
    const input: HuntGitStdinProducer | undefined =
      pump === undefined
        ? undefined
        : {
            pump: (write) =>
              pump(async (raw) => {
                if (abort !== undefined) throw abort;
                this.#guard(backend);
                await write(raw);
              }),
            checkCwd: async () => this.#guard(backend),
            abort: (error) => {
              abort ??= error;
            },
            ...(patchInput ? { purpose: "candidate-patch" as const } : {}),
          };
    const env = fixedGitEnvironment();
    Object.assign(env, {
      GIT_DIR: backend.commonDir,
      GIT_COMMON_DIR: backend.commonDir,
      GIT_WORK_TREE: backend.treeRoot,
      GIT_INDEX_FILE: index,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_ATTR_NOSYSTEM: "1",
    });
    const result = await runHuntGitProcess({
      executable: this.refs.executable(),
      root: backend.commonDir,
      args,
      prefix: [
        ...gitHostPrefix(),
        "--no-replace-objects",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "-c",
        "apply.ignorewhitespace=false",
      ],
      env,
      signal: this.refs.signal,
      guard: () => this.#guard(backend),
      progress: this.refs.progress,
      register: this.refs.register,
      getRemaining: () => this.#remaining,
      consumeBytes: (bytes) => {
        this.#remaining -= bytes;
      },
      getDeadline: () => this.#deadline,
      recordProgressFailure: this.refs.failure,
      rawConfigOutput: true,
      accept: async (raw) => {
        this.#guard(backend);
        if (accept !== undefined) await accept(raw);
        else {
          if (raw.length > this.#remaining) throw new Error("候选native metadata累计32MiB预算耗尽");
          this.#remaining -= raw.length;
          values.push(Buffer.from(raw));
        }
      },
      ...(input === undefined ? {} : { stdinProducer: input }),
    });
    this.#guard(backend);
    return {
      code: result.code,
      bytes: Buffer.concat(values),
      stderrSHA256: createHash("sha256").update(result.stderrBytes).digest("hex"),
      stderrBytes: result.stderrBytes.toString("base64"),
    };
  }
  #success(result: { code: number | null; bytes: Buffer; stderrSHA256: string }): Buffer {
    if (result.code !== 0)
      throw new Error("固定私有候选native请求失败；原索引/输入保留", { cause: result });
    return result.bytes;
  }
  #oid(backend: HuntCandidateBackend, raw: Buffer): string {
    if (backend.format === null) throw new Error("Git候选缺实际原对象格式");
    const length = backend.format.objectFormat === "sha256" ? 64 : 40;
    const text = raw.toString("latin1");
    if (!new RegExp("^[a-f0-9]{" + length + "}\\n$", "u").test(text) || raw.length !== length + 1)
      throw new Error("原native候选OID算法或完整原字节无效");
    return text.slice(0, -1);
  }
  #path(root: HuntExecutionRoot, entry: HuntTreeEntry): Buffer {
    const prefix = root.git?.backend.prefix ?? "";
    const value =
      this.refs.purpose === "predecessor"
        ? this.#snapshot?.predecessorRepositoryPath(entry.path)
        : entry.repositoryPath === null
          ? entry.path
          : entry.repositoryPath;
    if (value === undefined) throw new Error("predecessor native path lacks new issued coordinate");
    const relative =
      (this.refs.purpose !== "predecessor" && entry.repositoryPath === null) || prefix === ""
        ? value
        : value.startsWith(prefix)
          ? value.slice(prefix.length)
          : undefined;
    if (relative === undefined) throw new Error("三方输入不在同原完整目标prefix");
    const bytes = Buffer.from(relative);
    gitStagePathText(bytes, false);
    return bytes;
  }
  async #tree(
    root: HuntExecutionRoot,
    backend: HuntCandidateBackend,
    tree: HuntRetainedTree,
    index: string,
  ): Promise<string> {
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("候选缺原Snapshot");
    const io = this.#io();
    this.#success(await this.#run(backend, ["read-tree", "--empty"], index));
    const records: Buffer[] = [];
    const paths = new Set<string>();
    for (const entry of tree.entries) {
      this.#guard(backend);
      if (entry.type === "directory") continue;
      const rawPath = this.#path(root, entry),
        key = rawPath.toString("hex");
      const previousPath = this.#coordinates.get(entry.path);
      if (previousPath !== undefined && !previousPath.equals(rawPath))
        throw new Error("三方同物理路径原native坐标不一致");
      this.#coordinates.set(entry.path, rawPath);
      if (paths.has(key)) throw new Error("完整三方树同原字节路径重复");
      paths.add(key);
      const oid = this.#oid(
        backend,
        this.#success(
          await this.#run(
            backend,
            ["hash-object", "-w", "--stdin", "--no-filters"],
            index,
            async (write) => {
              if (entry.type === "file") await io.pumpTree(tree, entry, write);
              else {
                const value = entry.comparisonTargetBytes ?? entry.targetBytes;
                if (value === null) throw new Error("实际三方link缺原字节");
                const raw = Buffer.from(value, "base64");
                if (raw.length !== 0) await write(raw);
              }
            },
          ),
        ),
      );
      const mode =
        this.refs.purpose === "predecessor"
          ? snapshot.predecessorGitMode(entry)
          : entry.type === "symlink"
            ? "120000"
            : (entry.gitMode ?? ((BigInt(entry.mode) & 0o100n) !== 0n ? "100755" : "100644"));
      const record = Buffer.concat([
        Buffer.from(mode + " " + oid + "\t"),
        rawPath,
        Buffer.from([0]),
      ]);
      records.push(record);
      this.#remaining -= record.length;
      if (this.#remaining < 0) throw new Error("三方完整index记录累计32MiB超限");
    }
    if (records.length !== 0)
      this.#success(
        await this.#run(backend, ["update-index", "-z", "--index-info"], index, async (write) => {
          for (const record of records) await write(record);
        }),
      );
    return this.#oid(backend, this.#success(await this.#run(backend, ["write-tree"], index)));
  }
  prepare(
    snapshot: HuntSnapshot,
    root: HuntExecutionRoot,
    action: HuntPreparationAction,
    base: HuntRetainedTree,
    ours: HuntRetainedTree,
    theirs: HuntRetainedTree,
  ): Promise<HuntGitMergedTree> {
    this.refs.guard();
    this.#snapshot ??= snapshot;
    if (snapshot !== this.#snapshot)
      throw new Error("native merge cannot switch original Snapshot");
    this.#assertTree(base, true);
    this.#assertTree(ours, false);
    this.#assertTree(theirs, false);
    if (this.#original !== undefined) {
      if (snapshot !== this.#snapshot || action !== this.#action)
        throw new Error("完整候选不得换原issuer/动作");
      return this.#original;
    }
    this.#snapshot = snapshot;
    this.#action = action;
    this.#deadline = Date.now() + 30_000;
    return (this.#original = (async () => {
      const backend =
        this.refs.purpose === "predecessor"
          ? await snapshot.preparePredecessorBackend(root, action)
          : await snapshot.prepareCandidateBackend(root, action);
      if (backend.format === null || root.git === null)
        throw new Error("普通FS不能伪装为原Git候选");
      const io = this.#io();
      if (this.refs.purpose === "predecessor") await snapshot.checkPredecessorInputs();
      else {
        await this.#checkTree(base, true);
        await this.#checkTree(ours, false);
        await this.#checkTree(theirs, false);
      }
      const baseTree = await this.#tree(root, backend, base, backend.index.base);
      const oursTree = await this.#tree(root, backend, ours, backend.index.ours);
      const theirsTree = await this.#tree(root, backend, theirs, backend.index.theirs);
      this.#success(await this.#run(backend, ["read-tree", oursTree], backend.index.candidate));
      let patchBytes = 0;
      const patch = await io.retainOutput(backend, async (write) => {
        this.#success(
          await this.#run(
            backend,
            [
              "diff",
              "--binary",
              "--full-index",
              "--no-renames",
              "--no-ext-diff",
              "--no-textconv",
              "--src-prefix=a/",
              "--dst-prefix=b/",
              baseTree,
              theirsTree,
              "--",
            ],
            backend.index.candidate,
            undefined,
            async (raw) => {
              if (patchBytes + raw.length > 128 * 1024 * 1024)
                throw new Error("完整候选单patch超过128MiB预算；原输入及失败payload保留");
              patchBytes += raw.length;
              await write(raw);
            },
          ),
        );
      });
      if (patch.bytes !== patchBytes) throw new Error("原patch完整输出计量与已保留字节不一致");
      const applied =
        patch.bytes === 0
          ? {
              code: 0,
              bytes: Buffer.alloc(0),
              stderrSHA256: createHash("sha256").digest("hex"),
              stderrBytes: "",
            }
          : await this.#run(
              backend,
              ["apply", "--cached", "--3way", "--whitespace=nowarn", "-"],
              backend.index.candidate,
              (write) => io.pumpOutput(backend, patch, write),
              undefined,
              true,
            );
      const context = root.git.objects.context;
      const stages = parseCapturedGitStageRecords(
        this.#success(
          await this.#run(
            backend,
            ["ls-files", "-t", "--stage", "-z", "--full-name"],
            backend.index.candidate,
          ),
        ),
        context,
        false,
      );
      const conflicts = parseCapturedGitStageRecords(
        this.#success(
          await this.#run(
            backend,
            ["ls-files", "-t", "--unmerged", "-z", "--full-name"],
            backend.index.candidate,
          ),
        ),
        context,
        false,
      );
      const actual = stages.filter((stage) => stage.stage !== 0);
      if (
        conflicts.length !== actual.length ||
        conflicts.some((stage, index) => !stage.raw.equals(actual[index]?.raw ?? Buffer.alloc(0)))
      )
        throw new Error("私有候选真实冲突stage与完整图不一致");
      const status =
        applied.code === 0 && conflicts.length === 0
          ? "clean"
          : applied.code === 1 && conflicts.length !== 0
            ? "conflicted"
            : "failed";
      const mergedTree =
        status === "clean"
          ? this.#oid(
              backend,
              this.#success(await this.#run(backend, ["write-tree"], backend.index.candidate)),
            )
          : null;
      if (this.refs.purpose === "predecessor") await snapshot.checkPredecessorInputs();
      else {
        await this.#checkTree(ours, false);
        await this.#checkTree(theirs, false);
        await this.#checkTree(base, true);
      }
      await backend.check();
      const cap: HuntGitMergedTree = Object.freeze({
        backend,
        trees: Object.freeze({ base: baseTree, ours: oursTree, theirs: theirsTree }),
        tree: mergedTree,
        patch,
        stages: Object.freeze(stages),
        conflicts: Object.freeze(conflicts),
        applyCode: applied.code ?? -1,
        applyStderrSHA256: applied.stderrSHA256,
        applyStderrBytes: applied.stderrBytes,
        status,
        assertCurrent: () => this.assert(cap),
      });
      this.#issued = cap;
      return cap;
    })());
  }
  assert(cap: HuntGitMergedTree): void {
    this.refs.guard();
    if (cap !== this.#issued || this.#snapshot === undefined)
      throw new Error("Git候选不是同原producer实际产物");
    this.#io().assert(cap.backend);
  }
  stageForPath(cap: HuntGitMergedTree, path: string): GitNativeIndexRecord | undefined {
    this.assert(cap);
    const raw = this.#coordinates.get(path);
    if (raw === undefined) return undefined;
    return cap.stages.find((stage) => stage.stage === 0 && stage.rawPath.equals(raw));
  }
  async retainBlob(cap: HuntGitMergedTree, oid: string): Promise<MaterializedFile> {
    this.assert(cap);
    if (!cap.stages.some((stage) => stage.stage === 0 && stage.oid === oid))
      throw new Error("候选blob不在实际stage0图");
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("候选缺原Snapshot");
    return this.#io().retainOutput(cap.backend, async (write) => {
      this.#success(
        await this.#run(
          cap.backend,
          ["cat-file", "blob", oid],
          cap.backend.index.candidate,
          undefined,
          write,
        ),
      );
    });
  }
  finish(): Promise<void> {
    return (
      this.#original?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve()
    );
  }
}
