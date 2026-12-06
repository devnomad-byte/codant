import type { HuntColdTree, HuntColdTreeEntry } from "./hunt-cold-types.js";
import { retainHuntTreeAudit } from "./hunt-retained-tree-audit.js";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { HuntArtifact, HuntArtifactIdentity } from "./hunt-artifact.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import { HuntFilesystemThreeWay } from "./hunt-filesystem-three-way.js";
import type { HuntMergeNode, HuntMergeConflict } from "./hunt-filesystem-three-way.js";
import { HuntExecutionLinks } from "./hunt-execution-links.js";
import type { HuntRetainedTree, HuntTreeEntry } from "./hunt-snapshot-retained.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntGitMergedTree } from "./hunt-git-candidate.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";

export type HuntCandidateCheckRoot = Readonly<{
  purpose: "check";
  candidate: HuntMergeCandidate;
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  executionRoot: string;
  semanticRoot: string;
  sha256: string;
  rootVersion: Readonly<
    Record<"dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink", string>
  >;
  necessaryReadRoots: readonly string[];
  necessaryWriteRoots: readonly string[];
  assertCurrent: () => void;
  check: () => Promise<void>;
}>;
export type HuntMergeCandidate = Readonly<{
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  base: HuntRetainedTree;
  ours: HuntRetainedTree;
  theirs: HuntRetainedTree;
  baseSHA256: string;
  oursSHA256: string;
  theirsSHA256: string;
  candidateRoot: string;
  executionRoot: string;
  semanticRoot: string;
  mode: "git" | "fs";
  status: "clean" | "conflicted" | "failed";
  complete: boolean;
  sha256: string;
  changedPaths: readonly string[];
  nodes: readonly HuntMergeNode[];
  conflicts: readonly HuntMergeConflict[];
  git: HuntGitMergedTree | null;
  graph: MaterializedFile;
  exclusions: HuntExecutionRoot["exclusions"];
  assertCurrent: () => void;
  check: () => Promise<void>;
  pump: (node: HuntMergeNode, accept: (bytes: Buffer) => Promise<void>) => Promise<void>;
}>;
export type HuntCandidateData = Readonly<{
  kind: "candidate-complete";
  artifactId: string;
  baseSHA256: string;
  oursSHA256: string;
  theirsSHA256: string;
  sha256: string;
  candidateRoot: string;
  mode: "git" | "fs";
  status: HuntMergeCandidate["status"];
  complete: boolean;
  changedPaths: readonly string[];
  conflicts: number;
  graph: MaterializedFile;
  originalIndexWritten: false;
  published: false;
}>;
type CandidateRefs = {
  artifact: HuntArtifact;
  snapshot: HuntSnapshot;
  git: HuntGit;
  root: HuntExecutionRoot;
  guard: () => void;
  action: () => HuntPreparationAction;
};

/** One host-owned original promise computes and materializes the entire candidate before any checks. */
export class HuntMergeCandidateProducer {
  #original: Promise<HuntMergeCandidate> | undefined;
  #issued: HuntMergeCandidate | undefined;
  #pending = false;
  readonly #checkRoots = new WeakSet<HuntCandidateCheckRoot>();
  readonly #nodes = new Set<HuntMergeNode>();
  constructor(private readonly refs: CandidateRefs) {}
  prepare(): Promise<HuntMergeCandidate> {
    this.refs.guard();
    if (this.#original !== undefined) return this.#original;
    this.#pending = true;
    const original = this.#prepare();
    this.#original = original;
    void original.then(
      () => {
        this.#pending = false;
      },
      () => {
        this.#pending = false;
      },
    );
    return original;
  }
  async #read(
    tree: HuntRetainedTree | HuntColdTree,
    entry: HuntTreeEntry | HuntColdTreeEntry,
  ): Promise<Buffer> {
    if (!("baseline" in tree) || !("original" in entry))
      throw new Error("普通最终候选只消费本次同Snapshot live输入");
    if (entry.bytes > 32 * 1024 * 1024) throw new Error("FS完整比较文件超过32MiB");
    const chunks: Buffer[] = [];
    let size = 0;
    await tree.pump(entry, async (raw) => {
      this.refs.guard();
      size += raw.length;
      if (size > entry.bytes) throw new Error("原三方文件流超出signed长度");
      chunks.push(Buffer.from(raw));
    });
    if (size !== entry.bytes) throw new Error("原三方文件流长度未闭合");
    return Buffer.concat(chunks);
  }
  #resources(): boolean {
    try {
      this.refs.snapshot.assertPhysicalSettled();
      this.refs.git.assertSettled();
      return true;
    } catch {
      return false;
    }
  }
  async #prepare(): Promise<HuntMergeCandidate> {
    const { snapshot, git, root, artifact } = this.refs;
    snapshot.assertExecution(root);
    const base = snapshot.describeRetainedTree();
    snapshot.assertRetainedTree(base);
    await retainHuntTreeAudit(
      artifact,
      base,
      (value) => snapshot.assertRetainedTree(value),
      this.refs.guard,
    );
    const theirs = await snapshot.captureExecutionResult(root);
    const ours = await snapshot.captureCurrentTarget();
    await base.check();
    await snapshot.checkCapturedSource(ours);
    await snapshot.checkCapturedSource(theirs);
    const action = this.refs.action();
    action.begin(base.sha256, root.git?.objects.stageGraphSHA256 ?? null);
    try {
      const backend = await snapshot.prepareCandidateBackend(root, action),
        io = snapshot.describeCandidateIO();
      const native =
        root.mode === "git"
          ? await git.prepareMergeCandidate(snapshot, root, action, base, ours, theirs)
          : null;
      const nativeOwner = git.describeCandidateProducer();
      const blobCache = new Map<string, MaterializedFile>();
      const blob = async (path: string): Promise<MaterializedFile | undefined> => {
        if (native === null || native.status !== "clean") return;
        const stage = nativeOwner.stageForPath(native, path);
        if (stage === undefined) return;
        let output = blobCache.get(stage.oid);
        if (output === undefined) {
          output = await nativeOwner.retainBlob(native, stage.oid);
          blobCache.set(stage.oid, output);
        }
        return output;
      };
      const merge = new HuntFilesystemThreeWay({
        guard: () => {
          this.refs.guard();
          action.assertCurrent();
        },
        assertTree: (tree) => {
          if (!("baseline" in tree))
            throw new Error("普通最终候选不能借冷树替换本次baseline issuer");
          if (tree === base) snapshot.assertRetainedTree(tree);
          else snapshot.assertCapturedTree(tree);
        },
        readFile: (tree, entry) => this.#read(tree, entry),
      });
      const plan = await merge.merge(base, ours, theirs, native === null ? undefined : blob);
      let status: HuntMergeCandidate["status"] =
        native?.status ?? (plan.conflicts.length === 0 ? "clean" : "conflicted");
      if (plan.conflicts.length !== 0 && status === "clean") status = "conflicted";
      const links = new Map<string, Buffer>(),
        linkTypes = new Map<string, "dir" | "file">();
      let complete = false;
      const graphEntries: WorkingBaselineEntry[] = plan.nodes.map((node) => {
        const selected = node.source?.entry;
        const original =
          selected !== undefined && "original" in selected ? selected.original : undefined;
        if (original === undefined) throw new Error("完整候选节点缺实际三方entry来源");
        if (node.type === "symlink" && node.targetBytes === null)
          throw new Error("完整候选link缺原始目标字节");
        return Object.freeze({
          ...original,
          path: node.path,
          type: node.type,
          mode: node.mode,
          ...(node.type === "symlink" && node.targetBytes !== null
            ? { targetBytes: node.targetBytes }
            : {}),
        });
      });
      const byPath = new Map(graphEntries.map((entry) => [entry.path, entry]));
      const oursByPath = new Map(ours.entries.map((entry) => [entry.path, entry]));
      const prefix = root.git?.backend.prefix ?? "";
      const protectedPaths = [
        ...root.exclusions.flatMap((entry) =>
          prefix !== "" && !entry.path.startsWith(prefix)
            ? []
            : [prefix === "" ? entry.path : entry.path.slice(prefix.length)],
        ),
        ...ours.exclusions.map((entry) => entry.path),
        ...theirs.exclusions.map((entry) => entry.path),
      ];
      if (status === "clean") {
        for (const path of plan.changedPaths)
          if (
            !(
              byPath.get(path)?.type === "directory" && oursByPath.get(path)?.type === "directory"
            ) &&
            protectedPaths.some(
              (excluded) => path === excluded || path === "." || excluded.startsWith(path + "/"),
            )
          )
            throw new Error("完整候选变化影响原opaque排除；该依赖未获数据授权");
        const linkGraph = new HuntExecutionLinks(
          { sourceRoot: base.sourceRoot, entries: graphEntries },
          () => {
            this.refs.guard();
            action.assertCurrent();
          },
          async (path) => {
            if (protectedPaths.some((entry) => path === entry || path.startsWith(entry + "/")))
              throw new Error("候选链接依赖原opaque数据，未猜不存在");
            return byPath.get(path);
          },
          [base.sourceRoot],
        );
        const directories = plan.nodes
          .filter((node) => node.type === "directory")
          .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
        for (const node of directories) await io.materializeDirectory(backend, node.path);
        for (const node of plan.nodes) {
          this.refs.guard();
          action.assertCurrent();
          if (node.type === "directory") continue;
          if (node.type === "symlink") {
            const entry = byPath.get(node.path);
            if (entry === undefined) throw new Error("候选link缺同完整graph entry");
            const resolved = await linkGraph.resolve(entry);
            links.set(node.path, Buffer.from(resolved.emitted));
            linkTypes.set(node.path, resolved.type);
            const nativeBlob = await blob(node.path);
            if (
              nativeBlob !== undefined &&
              nativeBlob.sha256 !== createHash("sha256").update(resolved.emitted).digest("hex")
            )
              throw new Error("私有Git/完整FS原link字节不一致");
            await io.materializeLink(backend, node.path, resolved.emitted, resolved.type === "dir");
          } else {
            const output = node.output ?? (await blob(node.path)),
              source = node.source;
            if (output !== undefined && output.sha256 !== node.comparisonSHA256)
              throw new Error("私有Git/完整FS合并文件不一致");
            const bytes = output?.bytes ?? node.bytes,
              sha256 = output?.sha256 ?? node.sha256;
            if (sha256 === null) throw new Error("完整候选文件缺真实SHA");
            await io.materializeFile(
              backend,
              node.path,
              async (write) => {
                if (output !== undefined) await io.pumpOutput(backend, output, write);
                else {
                  if (source === null) throw new Error("候选原file缺signed source");
                  if (!("baseline" in source.tree) || !("original" in source.entry))
                    throw new Error("普通候选file缺本次同Snapshot live tree/entry");
                  await io.pumpTree(source.tree, source.entry, write);
                }
              },
              { bytes, sha256, mode: node.mode },
            );
          }
        }
        for (const node of [...directories].reverse())
          await io.directoryMode(backend, node.path, node.mode);
        if (
          native !== null &&
          native.stages.filter((stage) => stage.stage === 0).length !==
            plan.nodes.filter((node) => node.type !== "directory").length
        )
          throw new Error("私有Git完整stage0图与全候选叶子不闭合");
        complete = true;
      }
      const nodes = Object.freeze(
        plan.nodes.map((node) => {
          const target = links.get(node.path);
          if (node.type !== "symlink" || target === undefined) return node;
          const type = linkTypes.get(node.path);
          if (type === undefined) throw new Error("物化link缺同issuer的实际类型");
          return Object.freeze({
            ...node,
            materializedTargetBytes: target.toString("base64"),
            materializedLinkType: type,
          });
        }),
      );
      const graph = await io.retainOutput(backend, async (write) => {
        const row = async (value: unknown): Promise<void> => {
          const raw = Buffer.from(JSON.stringify(value) + "\n");
          if (raw.length > 64 * 1024) throw new Error("候选单条审计事实超过64KiB");
          await write(raw);
        };
        await row({
          kind: "header",
          base: base.sha256,
          ours: ours.sha256,
          theirs: theirs.sha256,
          status,
          complete,
        });
        // Materialization capabilities are excluded from the original node audit JSON.
        for (const node of nodes)
          await row({
            kind: "node",
            ...node,
            source: undefined,
            output: undefined,
            repositoryPath: node.source?.entry.repositoryPath ?? null,
            gitMode:
              node.type === "directory"
                ? null
                : native === null
                  ? (node.source?.entry.gitMode ?? null)
                  : (nativeOwner.stageForPath(native, node.path)?.mode ??
                    node.source?.entry.gitMode ??
                    null),
          });
        for (const conflict of plan.conflicts) await row(conflict);
        if (native !== null) {
          await row({
            kind: "native",
            trees: native.trees,
            tree: native.tree,
            patch: native.patch,
            applyCode: native.applyCode,
            applyStderrSHA256: native.applyStderrSHA256,
            applyStderrBase64Length: native.applyStderrBytes.length,
            status: native.status,
          });
          for (let at = 0; at < native.applyStderrBytes.length; at += 32768)
            await row({
              kind: "native-stderr",
              base64Offset: at,
              base64: native.applyStderrBytes.slice(at, at + 32768),
            });
          for (const stage of native.stages)
            await row({
              kind: "stage",
              ...stage,
              raw: stage.raw.toString("base64"),
              rawPath: stage.rawPath.toString("base64"),
            });
        }
      });
      const sha256 = complete ? await io.seal(backend, nodes, links) : graph.sha256;
      await base.check();
      await snapshot.checkCapturedSource(ours);
      await snapshot.checkCapturedSource(theirs);
      await backend.check();
      io.complete(backend);
      if (!this.#resources()) throw new Error("候选业务完成但原native/FD物理关闭未确认");
      action.settle("succeeded", true);
      const cap: HuntMergeCandidate = Object.freeze({
        identity: artifact.identity,
        artifactId: artifact.artifactId,
        base,
        ours,
        theirs,
        baseSHA256: base.sha256,
        oursSHA256: ours.sha256,
        theirsSHA256: theirs.sha256,
        candidateRoot: backend.treeRoot,
        executionRoot: backend.treeRoot,
        semanticRoot: artifact.identity.semanticRoot,
        mode: root.mode,
        status,
        complete,
        sha256,
        changedPaths: plan.changedPaths,
        nodes,
        conflicts: plan.conflicts,
        git: native,
        graph,
        exclusions: root.exclusions,
        assertCurrent: () => this.assert(cap),
        check: () => this.check(cap),
        pump: (node, accept) => this.pump(cap, node, accept),
      });
      await artifact.append("candidate-complete", this.refs.guard, {
        kind: "candidate-complete",
        artifactId: cap.artifactId,
        baseSHA256: base.sha256,
        oursSHA256: ours.sha256,
        theirsSHA256: theirs.sha256,
        sha256,
        candidateRoot: cap.candidateRoot,
        mode: cap.mode,
        status,
        complete,
        changedPaths: plan.changedPaths,
        conflicts: plan.conflicts.length + (native?.conflicts.length ?? 0),
        graph,
        originalIndexWritten: false,
        published: false,
      });
      for (const node of nodes) this.#nodes.add(node);
      this.#issued = cap;
      return cap;
    } catch (error) {
      action.settle("failed", this.#resources(), error);
      throw error;
    }
  }
  async preflightCheck(cap: HuntMergeCandidate): Promise<HuntCandidateCheckRoot> {
    this.assert(cap);
    if (!cap.complete || cap.status !== "clean") throw new Error("checks现场必须真实完整clean候选");
    await this.check(cap);
    const io = this.refs.snapshot.describeCandidateIO(),
      backend = cap.git?.backend ?? io.describe();
    const raw = io.rootFacts(backend, cap.sha256);
    const rootVersion = Object.freeze({
      dev: String(raw.dev),
      ino: String(raw.ino),
      size: String(raw.size),
      mtimeNs: String(raw.mtimeNs),
      ctimeNs: String(raw.ctimeNs),
      mode: String(raw.mode),
      uid: String(raw.uid),
      nlink: String(raw.nlink),
    });
    const root: HuntCandidateCheckRoot = Object.freeze({
      purpose: "check",
      candidate: cap,
      identity: cap.identity,
      artifactId: cap.artifactId,
      executionRoot: cap.candidateRoot,
      semanticRoot: cap.semanticRoot,
      sha256: cap.sha256,
      rootVersion,
      necessaryReadRoots: Object.freeze(
        cap.git === null ? [cap.candidateRoot] : [cap.candidateRoot, backend.commonDir],
      ),
      necessaryWriteRoots: Object.freeze([cap.candidateRoot]),
      assertCurrent: () => this.assertCheckRoot(root),
      check: () => this.check(cap),
    });
    this.#checkRoots.add(root);
    this.assertCheckRoot(root);
    return root;
  }
  assertCheckRoot(root: HuntCandidateCheckRoot): void {
    this.refs.guard();
    if (!this.#checkRoots.has(root) || root.purpose !== "check" || root.candidate !== this.#issued)
      throw new Error("hostcheck root缺同purpose/真实candidateissuer");
    this.assert(root.candidate);
    const facts = lstatSync(root.executionRoot, { bigint: true });
    if (!facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("hostcheck root真实实体变化");
    for (const [key, value] of Object.entries(root.rootVersion))
      if (String(facts[key as keyof typeof facts]) !== value)
        throw new Error("hostcheck root原8facts已变");
  }
  async pump(
    cap: HuntMergeCandidate,
    node: HuntMergeNode,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assert(cap);
    if (!cap.complete || !this.#nodes.has(node) || node.type === "directory")
      throw new Error("候选read缺同完整actualnode");
    const io = this.refs.snapshot.describeCandidateIO(),
      backend = cap.git?.backend ?? io.describe();
    if (node.type === "file") await io.pumpMaterialized(backend, node.path, accept);
    else {
      if (node.materializedTargetBytes === undefined) throw new Error("候选link缺实际emittedbytes");
      await accept(await io.readMaterializedLink(backend, cap.sha256, node.path));
    }
    this.assert(cap);
  }
  assertSnapshot(snapshot: HuntSnapshot): void {
    if (snapshot !== this.refs.snapshot) throw new Error("candidateproducer不属于该原Snapshot");
  }
  assertSettled(): void {
    if (this.#pending) throw new Error("原candidate业务Promise仍未返回");
  }
  finish(): Promise<void> {
    return (
      this.#original?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve()
    );
  }
  describe(): HuntMergeCandidate {
    if (this.#issued === undefined) throw new Error("真实三方候选尚未完成");
    this.assert(this.#issued);
    return this.#issued;
  }
  assert(cap: HuntMergeCandidate): void {
    this.refs.guard();
    if (cap !== this.#issued) throw new Error("候选缺同原完整producer身份");
    this.refs.snapshot
      .describeCandidateIO()
      .assert(cap.git?.backend ?? this.refs.snapshot.describeCandidateIO().describe());
  }
  /** Verifies the retained complete candidate after an authenticated delivery changes the original target. */
  async checkSealed(cap: HuntMergeCandidate): Promise<void> {
    this.assert(cap);
    if (!cap.complete || cap.status !== "clean")
      throw new Error("保留候选终核缺同完整clean物化能力");
    const io = this.refs.snapshot.describeCandidateIO(),
      backend = cap.git?.backend ?? io.describe();
    await io.checkSealed(backend, cap.sha256);
    this.assert(cap);
  }
  async check(cap: HuntMergeCandidate): Promise<void> {
    this.assert(cap);
    await cap.base.check();
    await this.refs.snapshot.checkCapturedSource(cap.ours);
    await this.refs.snapshot.checkCapturedSource(cap.theirs);
    const io = this.refs.snapshot.describeCandidateIO(),
      backend = cap.git?.backend ?? io.describe();
    if (cap.complete) await io.checkSealed(backend, cap.sha256);
    else await backend.check();
    this.assert(cap);
  }
}
