import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { contains } from "./read-boundary.js";
import { filesystemPathKey } from "../platform.js";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { HuntGit, HuntGitSource } from "./hunt-git.js";
import type { GitExecutionSemantics } from "./hunt-git-context.js";
import type { GitObjectInputs, GitStageInput } from "./hunt-git-objects-types.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type {
  ExecutionFileInput,
  GitPreparedExecution,
  HuntExecutionBackend,
  HuntExecutionRoot,
} from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import { HuntExecutionFilesystem } from "./hunt-execution-filesystem.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";
import { copyExecutionObjectStore } from "./hunt-execution-objects.js";
import { HuntExecutionLinks } from "./hunt-execution-links.js";
import { HuntExecutionInventory } from "./hunt-execution-namespace.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
import type { GitWorkingPath } from "./hunt-snapshot-names.js";
import { HuntPredecessorCoordinates } from "./hunt-predecessor-coordinates.js";
import type { HuntPredecessorSeed } from "./hunt-predecessor.js";
import type { HuntMergeInputEntry } from "./hunt-merge-input.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type HuntExecutionData =
  | Readonly<{
      kind: "execution-policy";
      sourceRoot: string;
      executionRoot: string;
      worktreeRoot: string;
      baselineSHA256: string;
      stageGraphSHA256: string | null;
      mode: "git" | "fs";
      automaticCleanup: false;
    }>
  | Readonly<{
      kind: "execution-entry";
      sourcePath: string;
      path: string;
      type: "file" | "directory" | "symlink";
      sourceMode: string;
      actualMode?: string;
      bytes?: number;
      sha256?: string;
      gitMode?: string;
      originalLinkSHA256?: string;
      materializedLinkSHA256?: string;
      mappedLink?: boolean;
      resourcesClosed: true;
    }>
  | Readonly<{
      kind: "execution-git";
      snapshotTree: string;
      snapshotCommit: string;
      originalHEAD: GitObjectInputs["head"];
      stageGraphSHA256: string;
      unmergedPaths: readonly string[];
      missingPaths: readonly string[];
      skippedPaths: readonly string[];
      gitlinkPaths: readonly string[];
      originalIndexWritten: false;
      originalRefsWritten: false;
    }>
  | Readonly<{
      kind: "execution-complete";
      executionRoot: string;
      worktreeRoot: string;
      backupRoot: string;
      baselineSHA256: string;
      mode: "git" | "fs";
      sha256: string;
      baselineComplete: true;
      isolated: true;
      resourcesClosed: true;
    }>
  | Readonly<{
      kind: "execution-blocked";
      baselineSHA256: string;
      reason: string;
      baselineComplete: true;
      isolated: false;
    }>;

export type HuntExecutionEntryOrigin = Readonly<{
  entry: WorkingBaselineEntry;
  repositoryPath: string;
  gitMode: "100644" | "100755" | "120000" | null;
  originalLinkBytes: string | null;
  materializedLinkBytes: string | null;
}>;

export type SnapshotExecutionRefs = {
  artifact: HuntArtifact;
  signal: AbortSignal;
  physical: HuntSnapshotIO;
  guard: () => void;
  runtimeGuard: () => void;
  metadata: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  payloadFacts: (path: string) => Facts | undefined;
  assertBaseline: (baseline: GitWorkingBaseline) => void;
  describePath: (
    baseline: GitWorkingBaseline,
    git: HuntGit,
    objects: GitObjectInputs | undefined,
    entry: WorkingBaselineEntry,
  ) => Promise<GitWorkingPath>;
  assertPath: (path: GitWorkingPath) => void;
  resolveLink: (
    baseline: GitWorkingBaseline,
    path: string,
  ) => Promise<WorkingBaselineEntry | undefined>;
  aliases: (baseline: GitWorkingBaseline) => Promise<readonly string[]>;
  sourceEntities: () => ReadonlySet<string>;
  opaquePaths: (git: HuntGit, objects: GitObjectInputs) => readonly string[];
  captureMetadata: HuntSnapshot["captureGitMetadata"];
  resourcesConfirmed: () => boolean;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
  record: (data: HuntExecutionData) => Promise<void>;
};

/** The original Snapshot owns both the issued baseline and the actually materialized execution root. */
export class HuntSnapshotExecution {
  #original: Promise<HuntExecutionRoot> | undefined;
  #baseline: GitWorkingBaseline | undefined;
  #action: HuntPreparationAction | undefined;
  #backend: HuntExecutionBackend | undefined;
  #root: HuntExecutionRoot | undefined;
  #failure: unknown;
  #hash = createHash("sha256");
  readonly #entries = new Set<WorkingBaselineEntry>();
  readonly #inputs = new Set<ExecutionFileInput>();
  readonly #origins = new Map<string, HuntExecutionEntryOrigin>();
  readonly #materializedReads = new Map<string, MaterializedFile>();
  readonly #predecessorCoordinates = new HuntPredecessorCoordinates({
    origins: this.#origins,
    assertRoot: (root) => this.assertExecution(root),
    semantics: () => this.#semantics,
  });
  #semantics: GitExecutionSemantics | undefined;
  readonly #filesystem: HuntExecutionFilesystem;
  readonly #namespace: HuntExecutionInventory;
  constructor(private readonly refs: SnapshotExecutionRefs) {
    this.#filesystem = new HuntExecutionFilesystem({
      artifactRoot: refs.artifact.dir,
      physical: refs.physical,
      guard: () => this.#guard(),
      runtimeGuard: refs.runtimeGuard,
      metadata: refs.metadata,
      facts: refs.facts,
      assertEntry: (baseline, entry) => {
        baseline.assertCurrent();
        if (baseline !== this.#baseline || !this.#entries.has(entry))
          throw new Error("执行流缺同原已捕获entry");
      },
    });
    this.#namespace = new HuntExecutionInventory({
      physical: refs.physical,
      guard: (cap) => this.assertExecution(cap),
      runtimeGuard: refs.runtimeGuard,
      assertIssued: (cap) => {
        if (cap !== this.#root) throw new Error("namespace缺同Snapshot实际execution issuer");
      },
      assertOwnedRoot: (root) => this.#filesystem.assertRoot(root),
      sourceEntities: refs.sourceEntities,
      beginRetain: refs.beginRetain,
      holdRetain: refs.holdRetain,
      resourcesConfirmed: refs.resourcesConfirmed,
    });
  }

  #guard(): void {
    this.refs.guard();
    this.#action?.assertCurrent();
  }

  async #record(data: HuntExecutionData): Promise<void> {
    this.#guard();
    await this.refs.record(data);
    this.#hash.update(JSON.stringify(data) + "\n");
  }

  #entryPath(root: string, entry: WorkingBaselineEntry): string {
    if (entry.path === "." && entry.type === "directory") return root;
    const parts = entry.path.split("/");
    if (
      isAbsolute(entry.path) ||
      parts.some(
        (part) =>
          part === "" ||
          part === "." ||
          part === ".." ||
          filesystemPathKey(part) === filesystemPathKey(".git") ||
          part.includes("\0") ||
          part.includes(sep),
      )
    )
      throw new Error("真实working entry路径越界");
    return join(root, ...parts);
  }

  #mode(
    entry: WorkingBaselineEntry,
    stage: GitStageInput | undefined,
    semantics: GitExecutionSemantics,
  ): ExecutionFileInput["mode"] {
    if (entry.type === "symlink") return "120000";
    if (!semantics.symlinks && stage?.mode === "120000") return "120000";
    if (!semantics.fileMode) return stage?.mode === "100755" ? "100755" : "100644";
    return (BigInt(entry.mode) & 0o100n) === 0n ? "100644" : "100755";
  }

  async #bootstrap(
    baseline: GitWorkingBaseline,
    git: HuntGit,
    objects: GitObjectInputs,
    semantics: GitExecutionSemantics,
    rootPath: GitWorkingPath,
  ): Promise<HuntExecutionBackend> {
    git.assertObjectInputs(objects);
    git.assertExecutionSemantics(semantics);
    this.refs.assertPath(rootPath);
    const prefix =
      rootPath.repositoryPath === "" ? "" : rootPath.repositoryPath.replace(/\/$/u, "") + "/";
    const root = await this.#filesystem.directory(join(this.refs.artifact.dir, "execution"));
    if (
      prefix !== "" &&
      (!prefix.endsWith("/") ||
        prefix
          .split("/")
          .slice(0, -1)
          .some((part) => part === "" || part === "." || part === ".." || part.includes(sep)))
    )
      throw new Error("原source prefix未经真实确认");
    const executionRoot = await this.#filesystem.directory(
      join(root, ...prefix.split("/").filter(Boolean)),
    );
    const commonDir = join(this.refs.artifact.dir, "execution.git"),
      gitDir = join(commonDir, "worktrees", this.refs.artifact.artifactId);
    if (objects.store.context !== objects.context)
      throw new Error("执行对象副本缺同原issuer/context捕获");
    await objects.context.privateView.checkCurrent();
    for (const path of [
      root,
      executionRoot,
      commonDir,
      join(commonDir, "objects", "info"),
      join(commonDir, "refs", "heads"),
      gitDir,
    ])
      await this.#filesystem.directory(path);
    const selection = git.describeWorkingSelection();
    git.assertWorkingSelection(selection);
    if (
      selection.context !== objects.context ||
      selection.objects !== objects ||
      selection.roots.context !== objects.context
    )
      throw new Error("执行忽略根缺同原selection/context/objects");
    const excludes = await this.#filesystem.inheritIgnoreRoots(
      commonDir,
      selection.roots,
      (descriptor, blocker) =>
        this.refs.captureMetadata(
          git,
          blocker === undefined
            ? descriptor
            : git.describeMetadataRoutes(objects.context).blockingAncestor(descriptor, blocker),
        ),
    );
    git.assertWorkingSelection(selection);
    const format = objects.context.format;
    const version = format.objectFormat === "sha256" || format.compatObjectFormat !== null ? 1 : 0;
    const config =
      "[core]\nrepositoryformatversion = " +
      version +
      "\nbare = false\nfilemode = " +
      semantics.fileMode +
      "\nsymlinks = " +
      semantics.symlinks +
      "\nignorecase = " +
      semantics.ignoreCase +
      "\nprecomposeunicode = " +
      semantics.precomposeUnicode +
      "\nexcludesfile = " +
      excludes +
      "\n[extensions]\n" +
      (format.objectFormat === "sha1" ? "" : "objectformat = " + format.objectFormat + "\n") +
      (format.compatObjectFormat === null
        ? ""
        : "compatobjectformat = " + format.compatObjectFormat + "\n");
    await this.#filesystem.writeMetadata(join(commonDir, "config"), Buffer.from(config));
    await this.#filesystem.writeMetadata(
      join(commonDir, "HEAD"),
      Buffer.from("ref: refs/heads/codant-baseline-" + this.refs.artifact.artifactId + "\n"),
    );
    await copyExecutionObjectStore(
      {
        filesystem: this.#filesystem,
        physical: this.refs.physical,
        payloadFacts: this.refs.payloadFacts,
        guard: () => this.#guard(),
      },
      objects.store,
      commonDir,
    );
    await objects.context.privateView.checkCurrent();
    const backend: HuntExecutionBackend = Object.freeze({
      baseline,
      artifactId: this.refs.artifact.artifactId,
      artifactRoot: this.refs.artifact.dir,
      worktreeRoot: root,
      executionRoot,
      commonDir,
      gitDir,
      index: join(gitDir, "index"),
      snapshotIndex: join(commonDir, "snapshot.index"),
      prefix,
      format,
      assertCurrent: () => this.assertBackend(backend),
      check: () => this.#filesystem.checkMetadata(),
    });
    this.#backend = backend;
    return backend;
  }

  prepare(
    baseline: GitWorkingBaseline,
    action: HuntPreparationAction,
    git: HuntGit,
    source: HuntGitSource,
    objects?: GitObjectInputs,
  ): Promise<HuntExecutionRoot> {
    this.refs.guard();
    this.refs.assertBaseline(baseline);
    action.assertFor(this.refs.artifact, this.refs.signal);
    if (this.#original !== undefined) {
      if (baseline !== this.#baseline || action !== this.#action)
        throw new Error("同隔离准备不能换issuer或动作");
      return this.#original;
    }
    this.#baseline = baseline;
    for (const entry of baseline.entries) this.#entries.add(entry);
    this.refs.beginRetain();
    const original = Promise.resolve()
      .then(async () => {
        if (source.mode === "git" || source.reason === "no-head") {
          if (objects === undefined) throw new Error("完整Git隔离缺实际完成的objects/index来源");
          git.assertObjectInputs(objects);
        } else if (!["non-git", "missing-git"].includes(source.reason) || objects !== undefined)
          throw new Error("未知Git结果不能降级FS隔离");
        await baseline.check();
        action.begin(baseline.sha256, objects?.stageGraphSHA256 ?? null);
        this.#action = action;
        const rootEntry = baseline.entries.find(
          (entry) => entry.path === "." && entry.type === "directory",
        );
        if (rootEntry === undefined) throw new Error("完整隔离缺原实际root entry");
        const rootPath = await this.refs.describePath(baseline, git, objects, rootEntry);
        this.refs.assertPath(rootPath);
        const backend =
          objects === undefined
            ? undefined
            : await this.#bootstrap(
                baseline,
                git,
                objects,
                git.describeExecutionSemantics(),
                rootPath,
              );
        const worktreeRoot = backend?.worktreeRoot ?? join(this.refs.artifact.dir, "execution");
        const executionRoot = backend?.executionRoot ?? worktreeRoot;
        await this.#filesystem.directory(executionRoot);
        await this.#record({
          kind: "execution-policy",
          sourceRoot: baseline.sourceRoot,
          executionRoot,
          worktreeRoot,
          baselineSHA256: baseline.sha256,
          stageGraphSHA256: objects?.stageGraphSHA256 ?? null,
          mode: backend === undefined ? "fs" : "git",
          automaticCleanup: false,
        });
        const aliases = await this.refs.aliases(baseline);
        const links = new HuntExecutionLinks(
          baseline,
          () => this.#guard(),
          (path) => this.refs.resolveLink(baseline, path),
          aliases,
        );
        const inputs: ExecutionFileInput[] = [],
          dirs: { entry: WorkingBaselineEntry; path: string }[] = [];
        const semantics = backend === undefined ? undefined : git.describeExecutionSemantics();
        this.#semantics = semantics;
        for (const entry of baseline.entries) {
          this.#guard();
          const path = this.#entryPath(executionRoot, entry);
          const issuedPath =
            entry === rootEntry
              ? rootPath
              : await this.refs.describePath(baseline, git, objects, entry);
          this.refs.assertPath(issuedPath);
          const repositoryPath = issuedPath.repositoryPath,
            stage = issuedPath.stage;
          const mode = semantics === undefined ? undefined : this.#mode(entry, stage, semantics);
          if (entry.type === "directory") {
            this.#origins.set(
              entry.path,
              Object.freeze({
                entry,
                repositoryPath,
                gitMode: null,
                originalLinkBytes: null,
                materializedLinkBytes: null,
              }),
            );
            await this.#filesystem.directory(path);
            dirs.push({ entry, path });
            await this.#record({
              kind: "execution-entry",
              sourcePath: entry.path,
              path,
              type: entry.type,
              sourceMode: entry.mode,
              resourcesClosed: true,
            });
            continue;
          }
          let pump: ExecutionFileInput["pump"], bytes: number, sha256: string;
          let originalLinkBytes: string | null = null,
            materializedLinkBytes: string | null = null;
          if (entry.type === "file") {
            const output = await this.#filesystem.copy(baseline, entry, path);
            this.#materializedReads.set(entry.path, output);
            bytes = output.bytes;
            sha256 = output.sha256;
            pump = (write) => this.#filesystem.payload(baseline, entry, write);
            await this.#record({
              kind: "execution-entry",
              sourcePath: entry.path,
              path,
              type: entry.type,
              sourceMode: entry.mode,
              actualMode: output.mode,
              bytes,
              sha256,
              ...(mode === undefined ? {} : { gitMode: mode }),
              resourcesClosed: true,
            });
          } else {
            const target = await links.resolve(entry);
            originalLinkBytes = target.original.toString("base64");
            materializedLinkBytes = target.emitted.toString("base64");
            await this.#filesystem.link(path, target.emitted, target.type);
            bytes = target.emitted.length;
            sha256 = createHash("sha256").update(target.emitted).digest("hex");
            pump = async (write) => {
              this.#guard();
              await write(Buffer.from(target.emitted));
            };
            await this.#record({
              kind: "execution-entry",
              sourcePath: entry.path,
              path,
              type: entry.type,
              sourceMode: entry.mode,
              originalLinkSHA256: createHash("sha256").update(target.original).digest("hex"),
              materializedLinkSHA256: sha256,
              mappedLink: target.mapped,
              ...(mode === undefined ? {} : { gitMode: mode }),
              resourcesClosed: true,
            });
          }
          this.#origins.set(
            entry.path,
            Object.freeze({
              entry,
              repositoryPath: stage?.path ?? repositoryPath,
              gitMode: mode ?? null,
              originalLinkBytes,
              materializedLinkBytes,
            }),
          );
          if (backend !== undefined && mode !== undefined) {
            const input = Object.freeze({
              backend,
              entry,
              repositoryPath: stage?.path ?? repositoryPath,
              mode,
              bytes,
              sha256,
              pump,
            });
            this.#inputs.add(input);
            inputs.push(input);
          }
        }
        let prepared: GitPreparedExecution | undefined;
        if (backend !== undefined && objects !== undefined && semantics !== undefined) {
          prepared = await git.prepareExecutionBackend(backend, action, objects, semantics, inputs);
          await this.#filesystem.writeMetadata(
            join(backend.gitDir, "HEAD"),
            Buffer.from(prepared.snapshotCommit + "\n"),
          );
          await this.#filesystem.writeMetadata(
            join(backend.gitDir, "commondir"),
            Buffer.from("../..\n"),
          );
          await this.#filesystem.writeMetadata(
            join(backend.gitDir, "gitdir"),
            Buffer.from(join(worktreeRoot, ".git").split(sep).join("/") + "\n"),
          );
          await this.#filesystem.writeMetadata(
            join(backend.gitDir, "locked"),
            Buffer.from("Codant retained task artifact; no automatic cleanup\n"),
          );
          await this.#filesystem.writeMetadata(
            join(worktreeRoot, ".git"),
            Buffer.from("gitdir: " + backend.gitDir.split(sep).join("/") + "\n"),
          );
          await git.verifyLinkedExecution(backend, action, prepared);
          await this.#record({
            kind: "execution-git",
            snapshotTree: prepared.snapshotTree,
            snapshotCommit: prepared.snapshotCommit,
            originalHEAD: objects.head,
            stageGraphSHA256: objects.stageGraphSHA256,
            unmergedPaths: prepared.unmergedPaths,
            missingPaths: prepared.missingPaths,
            skippedPaths: prepared.skippedPaths,
            gitlinkPaths: prepared.gitlinkPaths,
            originalIndexWritten: false,
            originalRefsWritten: false,
          });
        }
        // Recovery belongs to the artifact, outside both candidate and parent worktrees.
        const backupRoot = await this.#filesystem.directory(
          join(this.refs.artifact.dir, "edit-backups"),
        );
        await this.#filesystem.checkDirectories();
        await this.#filesystem.checkMetadata();
        for (const { entry, path } of dirs.reverse())
          if (path !== worktreeRoot && path !== executionRoot)
            await this.#filesystem.directoryMode(path, Number(BigInt(entry.mode) & 0o777n));
        await baseline.check();
        if (objects !== undefined) await objects.check();
        this.#guard();
        if (!this.refs.resourcesConfirmed())
          throw new Error("原执行区物理IO/first-close未确认，未签隔离能力");
        const exclusions = Object.freeze(
          (() => {
            if (objects === undefined) return [];
            if (prepared === undefined) throw new Error("原Git执行区缺同owner已确认准备结果");
            return [
              ...this.refs.opaquePaths(git, objects).map((path) =>
                Object.freeze({
                  path,
                  reason: "opaque-nested-repository-not-materialized",
                }),
              ),
              ...prepared.gitlinkPaths.map((path) =>
                Object.freeze({
                  path,
                  reason: "opaque-gitlink-not-materialized",
                }),
              ),
            ];
          })(),
        );
        await this.#record({
          kind: "execution-complete",
          executionRoot,
          worktreeRoot,
          backupRoot,
          baselineSHA256: baseline.sha256,
          mode: backend === undefined ? "fs" : "git",
          sha256: this.#hash.copy().digest("hex"),
          baselineComplete: true,
          isolated: true,
          resourcesClosed: true,
        });
        action.settle("succeeded", true);
        const cap: HuntExecutionRoot = Object.freeze({
          identity: this.refs.artifact.identity,
          artifactId: this.refs.artifact.artifactId,
          semanticRoot: this.refs.artifact.identity.semanticRoot,
          sourceExecutionRoot: baseline.sourceRoot,
          executionRoot,
          worktreeRoot,
          backupRoot,
          baselineSHA256: baseline.sha256,
          mode: backend === undefined ? "fs" : "git",
          git: prepared ?? null,
          necessaryReadRoots: Object.freeze(
            backend === undefined ? [] : [join(backend.worktreeRoot, ".git")],
          ),
          necessaryWriteRoots: Object.freeze(backend === undefined ? [] : [backend.commonDir]),
          exclusions,
          assertCurrent: () => this.assertExecution(cap),
          checkBaseline: () => baseline.check(),
          originalReadFile: async (path, resolvedPath) => {
            this.assertExecution(cap);
            if (isAbsolute(path) || !contains(cap.executionRoot, resolvedPath, false))
              return undefined;
            const key = relative(cap.executionRoot, resolvedPath).split(sep).join("/");
            const output = this.#materializedReads.get(key);
            if (
              path.split(sep).join("/") !== key ||
              output?.path !== resolvedPath ||
              !(await this.#filesystem.matchesOriginalRead(executionRoot, output))
            )
              return undefined;
            this.assertExecution(cap);
            return async (version) => {
              this.assertExecution(cap);
              if (!(await this.#filesystem.matchesOriginalRead(executionRoot, output, version)))
                return undefined;
              this.assertExecution(cap);
              return Object.freeze({
                path: key,
                bytes: output.bytes,
                sha256: output.sha256,
                artifactId: cap.artifactId,
                baselineSHA256: cap.baselineSHA256,
              });
            };
          },
        });
        this.#root = cap;
        this.assertExecution(cap);
        return cap;
      })
      .catch((error: unknown) => {
        this.#failure ??= error;
        if (this.#action !== undefined) {
          try {
            this.#action.settle("failed", this.refs.resourcesConfirmed(), error);
          } catch (settlement) {
            throw new AggregateError(
              [error, settlement],
              "隔离准备与原动作收束均失败，保留原原因/能力",
            );
          }
        }
        throw error;
      });
    this.#original = original;
    this.refs.holdRetain(original);
    return original;
  }

  assertBackend(backend: HuntExecutionBackend): void {
    this.#guard();
    if (backend !== this.#backend || backend.baseline !== this.#baseline)
      throw new Error("私有backend不是同原Snapshot实际发行");
    this.#filesystem.assertRoots([
      backend.worktreeRoot,
      backend.executionRoot,
      backend.commonDir,
      backend.gitDir,
    ]);
  }

  assertInput(input: ExecutionFileInput): void {
    this.#guard();
    if (
      !this.#inputs.has(input) ||
      input.backend !== this.#backend ||
      !this.#entries.has(input.entry)
    )
      throw new Error("内部blob输入不是同原完整baseline实际发行");
  }

  annotateCapturedEntry(
    cap: HuntExecutionRoot,
    entry: WorkingBaselineEntry,
  ): Readonly<{
    repositoryPath?: string;
    gitMode?: "100644" | "100755" | "120000";
    link?: Buffer;
    comparisonLink?: Buffer;
    mode?: string;
  }> {
    this.assertExecution(cap);
    const origin = this.#origins.get(entry.path);
    const seedAnnotation = this.#predecessorCoordinates.annotation(cap, entry);
    const annotation: {
      repositoryPath?: string;
      gitMode?: "100644" | "100755" | "120000";
      link?: Buffer;
      comparisonLink?: Buffer;
      mode?: string;
    } = {};
    if (entry.path === "." && origin !== undefined)
      annotation.mode = seedAnnotation?.mode ?? origin.entry.mode;
    if (cap.git !== null) {
      annotation.repositoryPath =
        origin?.repositoryPath ?? cap.git.backend.prefix + (entry.path === "." ? "" : entry.path);
      if (entry.type !== "directory")
        annotation.gitMode = this.#predecessorCoordinates.gitMode(cap, entry);
    }
    if (seedAnnotation?.link !== undefined) return { ...annotation, ...seedAnnotation };
    if (entry.type !== "symlink" || entry.targetBytes === undefined) return annotation;
    const raw = Buffer.from(entry.targetBytes, "base64");
    if (raw.toString("base64") !== entry.targetBytes)
      throw new Error("成果链接原字节不是完整Base64");
    if (origin?.materializedLinkBytes === entry.targetBytes && origin.originalLinkBytes !== null) {
      annotation.link = Buffer.from(origin.originalLinkBytes, "base64");
      annotation.comparisonLink = Buffer.from(origin.materializedLinkBytes, "base64");
      return annotation;
    }
    const text = raw.toString("utf8");
    if (Buffer.from(text).equals(raw) && isAbsolute(text)) {
      if (!contains(cap.executionRoot, text, true))
        throw new Error("新增绝对链接不在同issuer隔离根，依赖仍未隔离");
      const rootPrefix = cap.executionRoot.endsWith(sep)
        ? cap.executionRoot
        : cap.executionRoot + sep;
      if (filesystemPathKey(text.slice(0, rootPrefix.length)) !== filesystemPathKey(rootPrefix))
        throw new Error("绝对链接缺原根的完整原始前缀，未折叠dot-dot或猜alias");
      const suffix = text.slice(rootPrefix.length).split(sep).join("/");
      const depth = entry.path.split("/").length - 1;
      const mapped = Buffer.from("../".repeat(depth) + suffix || ".");
      annotation.link = mapped;
      annotation.comparisonLink = mapped;
    }
    return annotation;
  }

  annotateSourceEntry(
    cap: HuntExecutionRoot,
    entry: WorkingBaselineEntry,
  ): Readonly<{
    repositoryPath?: string;
    gitMode?: "100644" | "100755" | "120000";
    link?: Buffer;
    comparisonLink?: Buffer;
  }> {
    const annotation = this.annotateCapturedEntry(cap, {
      ...entry,
      ...(entry.type === "symlink" ? { targetBytes: "" } : {}),
    });
    const origin = this.#origins.get(entry.path);
    if (
      entry.type === "symlink" &&
      origin !== undefined &&
      origin.originalLinkBytes === entry.targetBytes &&
      origin.materializedLinkBytes !== null
    )
      return { ...annotation, comparisonLink: Buffer.from(origin.materializedLinkBytes, "base64") };
    return annotation;
  }

  acceptPredecessor(root: HuntExecutionRoot, seed: HuntPredecessorSeed): void {
    this.#predecessorCoordinates.accept(root, seed);
  }
  predecessorRepositoryPath(root: HuntExecutionRoot, path: string): string {
    return this.#predecessorCoordinates.repositoryPath(root, path);
  }
  predecessorGitMode(
    root: HuntExecutionRoot,
    entry: HuntMergeInputEntry,
  ): "100644" | "100755" | "120000" {
    return this.#predecessorCoordinates.gitMode(root, entry);
  }

  describeExecutionOrigin(
    cap: HuntExecutionRoot,
    path: string,
  ): HuntExecutionEntryOrigin | undefined {
    this.assertExecution(cap);
    return this.#origins.get(path);
  }

  describeExecution(): HuntExecutionRoot {
    if (this.#root === undefined)
      throw new Error("完整隔离执行区尚未实际发行", { cause: this.#failure });
    this.assertExecution(this.#root);
    return this.#root;
  }

  assertExecution(cap: HuntExecutionRoot): void {
    this.refs.runtimeGuard();
    if (
      cap !== this.#root ||
      cap.identity !== this.refs.artifact.identity ||
      cap.artifactId !== this.refs.artifact.artifactId ||
      cap.semanticRoot !== this.refs.artifact.identity.semanticRoot ||
      cap.sourceExecutionRoot !== this.#baseline?.sourceRoot
    )
      throw new Error("executionRoot并非同原Task/工件真实完整隔离能力");
    this.#filesystem.assertRoots([cap.worktreeRoot, cap.executionRoot, cap.backupRoot]);
  }

  preflightExecutionNamespace(
    cap: HuntExecutionRoot,
    reuseCurrent = false,
  ): Promise<HuntExecutionNamespace> {
    return this.#namespace.preflight(cap, reuseCurrent);
  }
  assertExecutionNamespace(witness: HuntExecutionNamespace): void {
    this.#namespace.assertCurrent(witness);
  }
  invalidateExecutionNamespace(cap: HuntExecutionRoot): void {
    this.#namespace.invalidate(cap);
  }

  confirmOriginalClosure(): void {
    if (this.#failure !== undefined && this.#action !== undefined && this.refs.resourcesConfirmed())
      this.#action.settle("failed", true, this.#failure);
  }
}
