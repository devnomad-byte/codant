import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { LinuxNativeCloseError } from "../sandbox/linux-network-artifact.js";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { openGitRead, GitReadError } from "./git-read.js";
import type {
  GitByteReadOutput,
  GitRawReadRequest,
  GitReadOperation,
  GitRawRepositoryOwner,
} from "./git-read.js";
import { HuntGit } from "./hunt-git.js";
import { HuntGitConfig } from "./hunt-git-config.js";
import type { GitPrivateRead, GitRepositoryContext } from "./hunt-git-context.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { GitSelectionPath } from "./hunt-snapshot-names.js";
import { HuntSnapshot } from "./hunt-snapshot.js";
import { contains } from "./read-boundary.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { WorkspaceDiffCapture } from "./workspace-diff-capture.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { workspaceDiffIndexFlags } from "./workspace-diff-index-flags.js";
import type { WorkspaceDiffIndexFlags } from "./workspace-diff-index-flags.js";
import type { WorkspaceDiffReader } from "./workspace-diff-records.js";
import { workspaceDiffPath } from "./workspace-diff-records.js";
import { WorkspaceDiffExecution } from "./workspace-diff-execution.js";

import { freezeWorkspaceDiffKnownIndex } from "./workspace-diff-partial.js";
import type { WorkspaceDiffKnownIndex } from "./workspace-diff-partial.js";

interface SourceRuntime {
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  readonly manager: SandboxManager;
  readonly dataDirectory: string;
  readonly workspaceRoot: string;
  readonly path?: string;
  readonly capture: WorkspaceDiffCapture;
  readonly budget: WorkspaceDiffGitBudget;
  readonly readOwner: ToolReadOwner;
  readonly scope: object;
  readonly signal: AbortSignal;
  readonly excludedRoots: readonly string[];
  assertCurrent(): void;
}

/** One actual ordinary Session query owns original layout/config/object/selection, not a Hunt task. */
export class WorkspaceDiffSource {
  readonly #stop = new AbortController();
  readonly #signal: AbortSignal;
  #preparation: Promise<void> | undefined;
  #closing = false;
  #originalClose: Promise<void> | undefined;
  #snapshot: HuntSnapshot | undefined;
  #git: HuntGit | undefined;
  #configuration: HuntGitConfig | undefined;
  #context: GitRepositoryContext | undefined;
  #objects: GitObjectInputs | undefined;
  #flags: WorkspaceDiffIndexFlags | undefined;
  #knownIndex: WorkspaceDiffKnownIndex | undefined;
  #selection: GitWorkingSelection | undefined;
  #privateRead: GitPrivateRead | undefined;
  #raw: GitReadOperation | undefined;
  #execution: WorkspaceDiffExecution | undefined;
  readonly #reads = new Set<Promise<unknown>>();
  readonly #excludedRoots: readonly string[];
  readonly #requestedPath: string | undefined;
  readonly #confirmClose = (): Promise<void> => this.close();

  constructor(private readonly runtime: SourceRuntime) {
    this.#signal = AbortSignal.any([runtime.signal, this.#stop.signal]);
    this.#requestedPath = runtime.path;
    if (runtime.path !== undefined && workspaceDiffPath(Buffer.from(runtime.path)) !== runtime.path)
      throw new Error("单文件差异缺原Session内无损相对路径，未派发来源IO。");
    this.#excludedRoots = Object.freeze(
      runtime.excludedRoots.map((path) => {
        if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096)
          throw new Error("原宿主排除缺固定绝对根，未发行来源。");
        return resolve(path);
      }),
    );
    if (this.#excludedRoots.some((root) => contains(root, resolve(runtime.workspaceRoot), true)))
      throw new Error("原Session位于宿主数据根内，未准入差异来源。");
  }

  #guard(): void {
    this.#signal.throwIfAborted();
    this.runtime.assertCurrent();
    this.runtime.readOwner.assertSettled(this.runtime.scope);
    if (this.#closing) throw new Error("同差异来源已撤准入，未派发新读取。");
  }

  prepare(): Promise<void> {
    if (this.#preparation !== undefined) return this.#preparation;
    this.#preparation = Promise.resolve()
      .then(async () => {
        this.#guard();
        this.runtime.budget.assertCurrent();
        const directory = await this.runtime.capture.sourceSnapshotDirectory();
        this.#snapshot = new HuntSnapshot({
          sourceRoot: this.runtime.workspaceRoot,
          signal: this.#signal,
          assertCurrent: () => this.#guard(),
          progress: () => {},
          sourceCapture: {
            kind: "workspace-diff",
            directory,
            ...(this.#requestedPath === undefined ? {} : { path: this.#requestedPath }),
            excludedPath: (path) =>
              this.#excludedRoots.some((root) => contains(root, resolve(path), true))
                ? "original-host-data"
                : undefined,
            append: (data, guard) => this.runtime.capture.appendSource(data, guard),
            consumedBytes: () => this.runtime.capture.capturedBytes,
            consumeBytes: (bytes) => this.runtime.capture.consumeSourceBytes(bytes),
            consumeMetadata: (bytes) => this.runtime.capture.consumeSourceMetadata(bytes),
          },
        });
        try {
          this.#execution = new WorkspaceDiffExecution({
            manager: this.runtime.manager,
            workspaceRoot: this.runtime.workspaceRoot,
            dataDirectory: this.runtime.dataDirectory,
            preparationRoots: Object.freeze([directory]),
            signal: this.#signal,
            budget: this.runtime.budget,
            guard: () => this.#guard(),
          });
        } catch (cause) {
          // The constructor did not return an owner; retain its exact failed close first.
          if (cause instanceof GitReadError && cause.readFailure.kind === "unconfirmed")
            this.runtime.readOwner.capture(this.runtime.scope, cause.readFailure);
          throw cause;
        }
        this.#git = new HuntGit({
          gitMetadataPolicy: this.runtime.gitMetadataPolicy,
          sourceRoot: this.runtime.workspaceRoot,
          managedRoot: directory,
          signal: this.#signal,
          assertCurrent: () => this.#guard(),
          progress: () => {},
          workspaceDiffBudget: this.runtime.budget,
          readExecution: this.#execution,
        });
        const source = await this.#git.probe(this.#snapshot);
        if (!("repository" in source))
          throw new Error("原Session没有可确认的Git来源，未比较。", { cause: source });
        this.#context = await this.#git.describeContext();
        if (this.#context.worktree.root === null)
          throw new Error("原来源是bare仓库，没有当前工作树三面。");
        const parser = await this.#snapshot.prepareConfigParser();
        const common = await this.#snapshot.captureGitConfig(this.#git, this.#context.layout);
        const roots = await this.#git.prepareConfigRoots(this.#context.layout, common, parser);
        this.#configuration = new HuntGitConfig({
          git: this.#git,
          snapshot: this.#snapshot,
          source: this.#context.layout,
          parser,
          roots,
          guard: () => {
            this.#guard();
            this.runtime.budget.assertCurrent();
          },
        });
        await this.#configuration.capture(this.#context);
        this.#objects = await this.#git.prepareObjects(this.#snapshot, this.#context);
        this.#flags = workspaceDiffIndexFlags(this.#objects);
        const repositoryRoot = this.#context.worktree.root;
        if (repositoryRoot === null) throw new Error("原已发行index缺同一工作树。");
        this.#knownIndex = freezeWorkspaceDiffKnownIndex(
          this.runtime.workspaceRoot,
          repositoryRoot,
          this.#requestedPath,
          this.#excludedRoots,
          this.runtime.capture.dir,
          this.#objects,
          this.#flags,
        );
        this.#selection = await this.#git.prepareWorkingSelection(
          this.#context,
          this.#configuration,
          parser,
        );
        this.#git.assertObjectInputs(this.#objects);
        this.#git.assertWorkingSelection(this.#selection);
        if (this.#requestedPath !== undefined)
          this.runtime.capture.reservePath(this.#requestedPath);
        for (const entry of this.#selection.entries) {
          this.#guard();
          if (entry.repositoryPath === "") continue;
          const path = relative(this.runtime.workspaceRoot, entry.path).split(sep).join("/");
          if (path === "") continue;
          this.runtime.capture.reservePath(path);
        }
        await this.#execution.settlePreparation();
        await this.check();
        this.#privateRead = await this.#context.privateView.freezeRead();
        this.#snapshot.assertPhysicalSettled();
        const comparison = this.runtime.capture.comparisonOwner();
        const repository: GitRawRepositoryOwner = await this.#execution.freeze(
          this.#context,
          () => this.#assertRead(),
          () => this.#checkRead(),
          comparison,
        );
        this.#raw = openGitRead({
          sandbox: () => this.runtime.manager,
          dataDirectory: this.runtime.dataDirectory,
          workspaceRoot: this.runtime.workspaceRoot,
          signal: this.#signal,
          assertCurrent: () => this.#guard(),
          assertRawSource: () => this.#assertRead(),
          rawRepository: repository,
          workspaceDiffBudget: this.runtime.budget,
          privateComparison: comparison,
        });
      })
      .catch((cause: unknown) => {
        this.#retainUnknown(cause);
        throw cause;
      });
    return this.#preparation;
  }

  assert(): void {
    this.#guard();
    const git = this.#git,
      context = this.#context,
      objects = this.#objects,
      selection = this.#selection;
    if (
      git === undefined ||
      context === undefined ||
      objects === undefined ||
      selection === undefined
    )
      throw new Error("原差异来源尚未完成真实config/object/selection准入。");
    git.assertContext(context);
    git.assertObjectInputs(objects);
    git.assertWorkingSelection(selection);
    selection.assert();
  }

  async check(): Promise<void> {
    this.assert();
    const objects = this.#objects,
      selection = this.#selection,
      snapshot = this.#snapshot,
      context = this.#context;
    if (
      objects === undefined ||
      selection === undefined ||
      snapshot === undefined ||
      context === undefined
    )
      throw new Error("同差异来源缺原读取闭包。");
    await selection.check();
    await snapshot.verifyGitMetadata();
    await context.privateView.check();
    snapshot.assertPhysicalSettled();
    this.#git?.assertSettled();
    this.assert();
  }

  #assertRead(): void {
    this.#guard();
    const context = this.#context,
      read = this.#privateRead;
    if (!context || !read || read.view !== context.privateView || !this.#git || !this.#snapshot)
      throw new Error("原冻结读取缺同Session/Git/context私有能力");
    this.#git.assertContextCurrent(context);
    read.assert();
    this.#snapshot.assertPhysicalSettled();
  }

  async #checkRead(): Promise<void> {
    this.#assertRead();
    const read = this.#privateRead;
    if (read === undefined) throw new Error("原冻结读取能力未签发");
    await read.check();
    this.#assertRead();
  }

  get context(): GitRepositoryContext {
    this.assert();
    if (this.#context === undefined) throw new Error("原context缺来源。");
    return this.#context;
  }
  get objects(): GitObjectInputs {
    this.assert();
    if (this.#objects === undefined) throw new Error("原objects缺来源。");
    return this.#objects;
  }
  get selection(): GitWorkingSelection {
    this.assert();
    if (this.#selection === undefined) throw new Error("原selection缺来源。");
    return this.#selection;
  }
  selectionPath(entry: GitSelectionEntry): Promise<GitSelectionPath> {
    this.assert();
    const snapshot = this.#snapshot,
      git = this.#git,
      context = this.#context,
      objects = this.#objects;
    if (
      snapshot === undefined ||
      git === undefined ||
      context === undefined ||
      objects === undefined
    )
      throw new Error("原选择名字缺同Snapshot/Source issuer。");
    return snapshot.bindGitSelectionPath(git, context, objects, entry);
  }
  excludedPath(path: string): boolean {
    this.assert();
    workspaceDiffPath(Buffer.from(path));
    const root = this.#context?.layout.sourceRoot ?? this.runtime.workspaceRoot;
    const absolute = resolve(root, ...path.split("/"));
    return (
      this.#excludedRoots.some((value) => contains(value, absolute, true)) ||
      contains(this.runtime.capture.dir, absolute, true)
    );
  }
  /** Plain already captured metadata; this never mints a ready Source or read authority. */
  get knownIndex(): WorkspaceDiffKnownIndex | undefined {
    return this.#knownIndex;
  }
  get requestedPath(): string | undefined {
    return this.#requestedPath;
  }
  get flags(): WorkspaceDiffIndexFlags {
    this.assert();
    if (this.#flags === undefined) throw new Error("原index标志尚未发行。");
    return this.#flags;
  }
  get configurationRows(): HuntGitConfig["rows"] {
    this.assert();
    if (this.#configuration === undefined) throw new Error("原转换配置声明尚未捕获。");
    return this.#configuration.rows;
  }
  reader(): WorkspaceDiffReader {
    this.#assertRead();
    this.runtime.budget.assertCurrent();
    return Object.freeze({
      assertCurrent: () => this.#assertRead(),
      readBytes: (request: GitRawReadRequest) => this.read(request),
    });
  }
  get provenance(): Readonly<{
    configuration: HuntGitConfig["provenance"];
    snapshot: HuntSnapshot["provenance"];
    records: WorkspaceDiffCapture["sourceRecords"];
  }> {
    this.assert();
    if (this.#configuration === undefined || this.#snapshot === undefined)
      throw new Error("来源证明尚未发行。");
    return Object.freeze({
      configuration: this.#configuration.provenance,
      snapshot: this.#snapshot.provenance,
      records: this.runtime.capture.sourceRecords,
    });
  }

  read(request: GitRawReadRequest): Promise<GitByteReadOutput> {
    this.#assertRead();
    const raw = this.#raw;
    if (raw === undefined) throw new Error("原Git raw读取尚未发行。");
    const original = raw.readBytes(request).catch((cause: unknown) => {
      if (cause instanceof GitReadError && cause.readFailure.kind === "unconfirmed")
        this.runtime.readOwner.capture(this.runtime.scope, cause.readFailure);
      this.#retainUnknown(cause);
      throw cause;
    });
    this.#reads.add(original);
    void original.then(
      () => this.#reads.delete(original),
      () => this.#reads.delete(original),
    );
    return original;
  }

  inventory(kind: "stage" | "others", accept: (raw: Buffer) => Promise<void>): Promise<void> {
    this.assert();
    const git = this.#git;
    if (git === undefined) throw new Error("原清单缺同已核Git。");
    const original = git.readInventory(kind, accept).catch((cause: unknown) => {
      this.#retainUnknown(cause);
      throw cause;
    });
    this.#reads.add(original);
    void original.then(
      () => this.#reads.delete(original),
      () => this.#reads.delete(original),
    );
    return original;
  }

  #retainUnknown(cause: unknown): void {
    // Artifact acquisition can fail before the execution object is assigned.
    if (cause instanceof LinuxNativeCloseError)
      this.runtime.readOwner.capture(this.runtime.scope, {
        cause,
        confirmClose: async () => cause.confirmClose(),
      });
    try {
      this.#snapshot?.assertPhysicalSettled();
      this.#git?.assertSettled();
      if (this.#raw?.hasActiveWork === true) throw new Error("原raw Git关闭仍未确认。");
      if (this.#execution?.hasActiveWork === true) throw new Error("原差异受限端口仍持有资源。");
    } catch {
      this.runtime.readOwner.capture(this.runtime.scope, {
        cause,
        confirmClose: this.#confirmClose,
      });
    }
  }

  /** Stop only original dispatch; the same accepted promises/first closes remain owned and retained. */
  async close(): Promise<void> {
    this.#closing = true;
    this.#stop.abort(new Error("同差异来源已撤准入。"));
    this.#originalClose ??= Promise.resolve().then(async () => {
      await Promise.allSettled([this.#preparation, ...this.#reads]);
      // The original raw owner must stop using metadata before its issuing port and Snapshot close.
      await this.#raw?.finish();
      await this.#execution?.finish();
      await this.#git?.finish();
      await this.#snapshot?.finish();
      this.#snapshot?.assertPhysicalSettled();
      this.#git?.assertSettled();
      if (this.#raw?.hasActiveWork === true) throw new Error("同raw Git原资源仍未闭合。");
      if (this.#execution?.hasActiveWork === true)
        throw new Error("同差异受限端口原资源仍未闭合。");
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#originalClose,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("原差异来源关闭2秒未确认，保留同owner。")),
            2_000,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
