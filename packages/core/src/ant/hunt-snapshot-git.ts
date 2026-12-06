import type { BigIntStats } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import type { HuntArtifactData } from "./hunt-artifact.js";
import type { HuntGit } from "./hunt-git.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { GitCapturedBlob } from "./hunt-git-objects-types.js";
import type {
  GitInputSource,
  GitConfigSource,
  GitInputPurpose,
  GitInputProof,
  CapturedGitConfig,
  GitConfigCapture,
  GitConfigParser,
  GitConfigRow,
} from "./hunt-git-inputs.js";
import type {
  CapturedGitMetadata,
  GitMetadataDescriptor,
  GitPrivateView,
  GitRefRoots,
  GitWorktreeLayout,
  GitRepositoryContext,
} from "./hunt-git-context.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import { HuntSnapshotInputs } from "./hunt-snapshot-inputs.js";
import type { GitFileInput } from "./hunt-snapshot-inputs.js";
import type { GitObjectStreamInput } from "./hunt-snapshot-files.js";
import { HuntSnapshotLayout } from "./hunt-snapshot-layout.js";
import type { GitLayoutDiscovery, GitSourceLayout, GitFsLayout } from "./hunt-snapshot-layout.js";
import { HuntSnapshotParser } from "./hunt-snapshot-parser.js";
import { HuntSnapshotMetadata } from "./hunt-snapshot-metadata.js";
import { HuntSnapshotObjects } from "./hunt-snapshot-objects.js";
import type {
  GitObjectFileCapture,
  GitObjectStoreCapture,
  HuntGitObjectRead,
} from "./hunt-snapshot-objects.js";
import { HuntSnapshotNested } from "./hunt-snapshot-nested.js";
import type { GitNestedInput } from "./hunt-snapshot-nested.js";
import { HuntSnapshotPrivate } from "./hunt-snapshot-private.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotSource } from "./hunt-snapshot-source.js";

type Facts = SnapshotEntry["facts"];
type GitSnapshotRefs = {
  source: () => SnapshotSource;
  assertExecution: (root: HuntExecutionRoot) => void;
  dir: () => string;
  root: () => string | undefined;
  physical: HuntSnapshotIO;
  managed: Map<string, Facts>;
  payloads: Map<string, Facts>;
  guard: () => void;
  initialize: () => Promise<void>;
  checkManaged: () => Promise<void>;
  metadata: (bytes: number) => void;
  reserveSourceBytes: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  same: (a: Facts, b: Facts) => boolean;
  version: (facts: Facts) => Extract<HuntArtifactData, { kind: "snapshot-entry" }>["version"];
  file: (
    path: string,
    facts: BigIntStats,
    input?: GitFileInput | GitObjectStreamInput,
  ) => Promise<{ path: string; bytes: number; sha256: string }>;
  readConfig: (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  record: (data: HuntArtifactData) => Promise<void>;
  assertSelection: (entry: GitSelectionEntry) => void;
  ignoreDirectoryPath: (
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    path: string,
  ) => string;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
  limits: {
    fileBytes: number;
    sourceBytes: number;
    entries: number;
    pathBytes: number;
    metadataBytes: number;
  };
};

/** Git input issuers retain the original Snapshot IO, maps, budgets and cached promises. */
export class HuntSnapshotGit {
  #objectContext: GitRepositoryContext | undefined;
  #blobGit: HuntGit | undefined;
  #parser: Promise<GitConfigParser> | undefined;
  #layout: Promise<GitSourceLayout | GitFsLayout> | undefined;
  #layoutContext: GitLayoutDiscovery | undefined;
  #privateView: Promise<GitPrivateView> | undefined;
  #refRoots: Promise<GitRefRoots> | undefined;
  #worktreeLayout: Promise<GitWorktreeLayout> | undefined;
  readonly #conditionHomes = new Map<string, Promise<string>>();
  readonly #parserReader: HuntSnapshotParser;
  readonly #layoutReader: HuntSnapshotLayout;
  readonly #metadataReader: HuntSnapshotMetadata;
  readonly #objectsReader: HuntSnapshotObjects;
  readonly #nestedReader: HuntSnapshotNested;
  readonly #privateReader: HuntSnapshotPrivate;
  readonly #inputs: HuntSnapshotInputs;
  constructor(private readonly refs: GitSnapshotRefs) {
    this.#parserReader = new HuntSnapshotParser({
      dir: () => this.refs.dir(),
      physical: this.refs.physical,
      managed: this.refs.managed,
      initialize: () => this.refs.initialize(),
      guard: () => this.refs.guard(),
      facts: (facts) => this.refs.facts(facts),
      checkManaged: () => this.refs.checkManaged(),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: (original) => this.refs.holdRetain(original),
    });

    this.#layoutReader = new HuntSnapshotLayout({
      assertReadablePath: (path) => this.refs.source().assertReadablePath(path),
      root: () => this.refs.root(),
      physical: this.refs.physical,
      guard: () => this.refs.guard(),
      facts: (facts) => this.refs.facts(facts),
      same: (before, after) => this.refs.same(before, after),
      readConfig: (path, facts, bytes, boundary) =>
        this.refs.readConfig(path, facts, bytes, boundary),
      metadata: (bytes) => this.refs.metadata(bytes),
      reserve: (bytes) => this.#inputs.reserveMetadataBytes(bytes),
      record: (proof) => this.refs.record(proof),
    });

    this.#metadataReader = new HuntSnapshotMetadata({
      assertReadablePath: (path) => this.refs.source().assertReadablePath(path),
      physical: this.refs.physical,
      initialize: () => this.refs.initialize(),
      guard: () => this.refs.guard(),
      metadata: (bytes) => this.refs.metadata(bytes),
      reserve: (bytes) => this.#inputs.reserveMetadataBytes(bytes),
      facts: (facts) => this.refs.facts(facts),
      same: (before, after) => this.refs.same(before, after),
      read: (path, facts, bytes, boundary) => this.refs.readConfig(path, facts, bytes, boundary),
      record: (proof) => this.refs.record(proof),
      beginRetain: () => {
        this.refs.beginRetain();
      },
    });

    this.#objectsReader = new HuntSnapshotObjects({
      source: () => this.refs.source(),
      physical: this.refs.physical,
      initialize: () => this.refs.initialize(),
      guard: () => this.refs.guard(),
      assertContext: (context) => {
        this.refs.guard();
        this.#layoutReader.assertCurrent(context.layout);
      },
      metadata: (bytes) => this.refs.metadata(bytes),
      reserveRAM: (bytes) => this.#inputs.reserveMetadataBytes(bytes),
      streamFile: (path, facts, input) => this.refs.file(path, facts, input),
      readRAM: (path, facts, bytes, boundary) => this.refs.readConfig(path, facts, bytes, boundary),
      ownership: (path, facts) => {
        if (this.#objectContext === undefined) throw new Error("原object owner未绑定context");
        return this.#layoutReader.assertObjectOwnership(this.#objectContext.layout, path, facts);
      },
      checkPrivate: async () => {
        await this.refs.checkManaged();
        if (this.#privateView !== undefined) await (await this.#privateView).check();
      },
      record: (data) => this.refs.record(data),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: <T>(original: Promise<T>): Promise<T> => {
        this.refs.holdRetain(original);
        return original;
      },
    });

    this.#nestedReader = new HuntSnapshotNested({
      guard: () => this.refs.guard(),
      assertSelection: (entry) => this.refs.assertSelection(entry),
      capture: (git, descriptor) => this.captureGitMetadata(git, descriptor),
      assertCaptured: (captured) => this.#metadataReader.assertCaptured(captured),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: (original) => this.refs.holdRetain(original),
    });

    this.#privateReader = new HuntSnapshotPrivate({
      dir: () => this.refs.dir(),
      physical: this.refs.physical,
      managed: this.refs.managed,
      payloads: this.refs.payloads,
      guard: () => this.refs.guard(),
      facts: (facts) => this.refs.facts(facts),
      same: (before, after) => this.refs.same(before, after),
      checkManaged: () => this.refs.checkManaged(),
      assertCaptured: (captured) => this.#metadataReader.assertCaptured(captured),
      assertSelection: (entry) => this.refs.assertSelection(entry),
      assertNested: (input) => this.#nestedReader.assertIssued(input),
      assertBlob: (blob) => {
        if (this.#blobGit === undefined) throw new Error("原blob issuer未绑定");
        this.#blobGit.assertCapturedBlob(blob);
      },
      assertObjectFile: (file, currentOnly) => this.assertGitObjectFile(file, currentOnly),
      assertObjectStore: (store, currentOnly) => this.assertGitObjectStore(store, currentOnly),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: (original) => this.refs.holdRetain(original),
    });

    this.#inputs = new HuntSnapshotInputs({
      assertReadablePath: (path) => this.refs.source().assertReadablePath(path),
      reserveSourceBytes: (bytes) => this.refs.reserveSourceBytes(bytes),
      root: () => this.refs.root(),
      physical: this.refs.physical,
      guard: () => this.refs.guard(),
      initialize: () => this.refs.initialize(),
      facts: (facts) => this.refs.facts(facts),
      same: (original, current) => this.refs.same(original, current),
      version: (facts) => this.refs.version(facts),
      metadata: (bytes) => this.refs.metadata(bytes),
      file: (path, original, input) => this.refs.file(path, original, input),
      readConfig: (path, facts, bytes, boundary) =>
        this.refs.readConfig(path, facts, bytes, boundary),
      checkLayout: (layout) => {
        if (layout !== undefined) this.#layoutReader.assertCurrent(layout);
        return this.#layoutReader.check();
      },
      record: (proof) => this.refs.record(proof),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      limits: this.refs.limits,
    });
  }

  isGitNestedRepository(
    git: HuntGit,
    context: GitRepositoryContext,
    entry: GitSelectionEntry,
  ): Promise<boolean> {
    return this.#nestedReader.capture(git, context, entry);
  }

  assertGitNestedInput(input: GitNestedInput): void {
    this.#nestedReader.assertIssued(input);
  }

  mapGitIgnoreInput(
    git: HuntGit,
    context: GitRepositoryContext,
    captured: CapturedGitMetadata,
  ): Promise<void> {
    this.refs.guard();
    git.assertContextCurrent(context);
    this.#metadataReader.assertCaptured(captured);
    if (
      captured.descriptor.source !== context.layout ||
      !["ignore", "exclude", "excludes"].includes(captured.descriptor.purpose)
    )
      throw new Error("原ignore映射缺同Snapshot/context已签fixed输入");
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      if (captured.proof.state === "not-directory") {
        const blocking = captured.proof.ancestors.find((fact) => {
          const type = BigInt(fact.version.mode) & 0o170000n;
          return type !== 0o040000n && type !== 0o120000n;
        });
        if (blocking === undefined || (BigInt(blocking.version.mode) & 0o170000n) !== 0o100000n)
          throw new Error("原ignore ENOTDIR缺真实可保全blocking ancestor");
        const descriptor = git
          .describeMetadataRoutes(context)
          .blockingAncestor(captured.descriptor, blocking.path);
        const input = await this.captureGitMetadata(git, descriptor);
        if (input.proof.state !== "file") throw new Error("原ignore blocking ancestor实体改变");
        await context.privateView.map(input);
      }
      await context.privateView.map(captured);
      captured.assert();
    });
    this.refs.holdRetain(original);
    return original;
  }

  mapGitIgnoreBlob(git: HuntGit, disk: CapturedGitMetadata, blob: GitCapturedBlob): Promise<void> {
    this.refs.guard();
    git.assertCapturedBlob(blob);
    this.#metadataReader.assertCaptured(disk);
    const context = blob.objects.context;
    git.assertContextCurrent(context);
    const root = context.worktree.root;
    if (root === null) throw new Error("原ignore blob缺实际工作树");
    const directory = this.refs.ignoreDirectoryPath(
      git,
      context,
      blob.objects,
      relative(root, dirname(disk.descriptor.sourcePath)).split(sep).join("/"),
    );
    const nativePath = directory === "" ? ".gitignore" : directory + "/.gitignore";
    if (
      disk.descriptor.source !== context.layout ||
      !git.matchesIgnoreIndexPath(context, nativePath, blob.stage.path)
    )
      throw new Error("原ignore blob stage路径不属同失败disk descriptor");
    if (this.#blobGit !== undefined && git !== this.#blobGit)
      throw new Error("原ignore blob不可换Git issuer");
    this.#blobGit = git;
    return context.privateView.mapIgnoreBlob(disk, blob);
  }

  captureGitObjects(git: HuntGit, context: GitRepositoryContext): Promise<GitObjectStoreCapture> {
    this.refs.guard();
    git.assertContext(context);
    this.#layoutReader.assertIssued(context.layout);
    if (this.#objectContext !== undefined && context !== this.#objectContext)
      throw new Error("原objects不可切换context");
    this.#objectContext = context;
    return this.#objectsReader.capture(context);
  }

  assertGitObjectFile(file: GitObjectFileCapture, currentOnly = false): void {
    if (currentOnly) this.#objectsReader.assertFileCurrent(file);
    else this.#objectsReader.assertFile(file);
  }

  assertGitObjectStore(store: GitObjectStoreCapture, currentOnly = false): void {
    if (currentOnly) this.#objectsReader.assertStoreCurrent(store);
    else this.#objectsReader.assertStore(store);
  }

  async borrowGitObjects(
    root: HuntExecutionRoot,
    child: ExecutionLease,
    assertCurrent: () => void,
  ): Promise<HuntGitObjectRead> {
    assertCurrent();
    this.refs.assertExecution(root);
    const context = this.#objectContext,
      originalView = this.#privateView,
      view = await originalView;
    if (
      context === undefined ||
      root.git?.objects.context !== context ||
      view !== context.privateView
    )
      throw new Error("父Git对象借读缺同Snapshot原执行/store/privateView");
    const store = await this.#objectsReader.capture(context),
      read = await view.freezeRead();
    assertCurrent();
    this.refs.assertExecution(root);
    if (this.#objectContext !== context || this.#privateView !== originalView)
      throw new Error("父Git对象借读期间原Snapshot来源变化");
    return this.#objectsReader.borrowGitObjects(store, read, root, child, assertCurrent);
  }

  discoverGitLayout(context: GitLayoutDiscovery): Promise<GitSourceLayout | GitFsLayout> {
    this.refs.guard();
    if (this.#layout !== undefined) {
      if (context !== this.#layoutContext) throw new Error("同原Snapshot布局不得换Git来源");
      return this.#layout;
    }
    this.#layoutContext = context;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      await this.refs.initialize();
      return this.#layoutReader.discover(context);
    });
    this.#layout = original;
    this.refs.holdRetain(original);
    return original;
  }

  assertGitLayout(layout: GitSourceLayout | GitFsLayout): void {
    this.refs.guard();
    this.#layoutReader.assertIssued(layout);
  }

  captureGitConditionHome(git: HuntGit, source: GitSourceLayout, home: string): Promise<string> {
    this.refs.guard();
    git.assertConfigSource(source);
    this.#layoutReader.assertIssued(source);
    const cached = this.#conditionHomes.get(home);
    if (cached !== undefined) return cached;
    this.refs.beginRetain();
    const original = Promise.resolve().then(() => this.#layoutReader.conditionHome(source, home));
    this.#conditionHomes.set(home, original);
    this.refs.holdRetain(original);
    return original;
  }

  prepareGitWorktreeLayout(
    git: HuntGit,
    source: GitSourceLayout,
    bare: boolean | null,
    value: string | null,
  ): Promise<GitWorktreeLayout> {
    this.refs.guard();
    git.assertConfigSource(source);
    this.#layoutReader.assertIssued(source);
    if (this.#worktreeLayout !== undefined) return this.#worktreeLayout;
    this.refs.beginRetain();
    const original = Promise.resolve().then(() => this.#layoutReader.worktree(source, bare, value));
    this.#worktreeLayout = original;
    this.refs.holdRetain(original);
    return original;
  }

  prepareGitRefRoots(
    git: HuntGit,
    source: GitSourceLayout,
    format: GitRepositoryFormat,
    rows: readonly GitConfigRow[],
  ): Promise<GitRefRoots> {
    this.refs.guard();
    this.#layoutReader.assertIssued(source);
    git.assertRepositoryFormat(source, format, rows);
    if (this.#refRoots !== undefined) return this.#refRoots;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      const privateCommon = format.refStoragePayload === null ? "common" : "refs";
      const common = await this.#layoutReader.refRoot(
        source,
        format.refStoragePayload ?? source.commonDir,
        privateCommon,
        false,
      );
      const linked = source.gitDir !== source.commonDir;
      const name = source.gitDir.slice(source.gitDir.lastIndexOf(sep) + 1);
      const current = linked
        ? await this.#layoutReader.refRoot(
            source,
            join(common.path, "worktrees", name),
            privateCommon + "/worktrees/" + name,
            true,
          )
        : common;
      return Object.freeze({
        common,
        current,
        assert: () => this.#layoutReader.assertIssued(source),
        other: (name: string) => {
          if (!name || name === "." || name === ".." || /[\\/\0]/u.test(name))
            throw new Error("原other worktree名称越界");
          return this.#layoutReader.refRoot(
            source,
            join(common.path, "worktrees", name),
            privateCommon + "/worktrees/" + name,
            true,
          );
        },
      });
    });
    this.#refRoots = original;
    this.refs.holdRetain(original);
    return original;
  }

  prepareGitPrivateView(
    git: HuntGit,
    layout: GitSourceLayout,
    format: GitRepositoryFormat,
    rows: readonly GitConfigRow[],
    worktree: GitWorktreeLayout,
  ): Promise<GitPrivateView> {
    this.refs.guard();
    this.#layoutReader.assertIssued(layout);
    git.assertRepositoryFormat(layout, format, rows);
    this.#layoutReader.assertWorktree(worktree);
    if (this.#privateView !== undefined) return this.#privateView;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      await this.refs.initialize();
      return this.#privateReader.prepare(layout, format, rows, worktree);
    });
    this.#privateView = original;
    this.refs.holdRetain(original);
    return original;
  }

  verifyGitMetadata(): Promise<void> {
    this.refs.guard();
    this.refs.beginRetain();
    const original = this.#metadataReader.check();
    this.refs.holdRetain(original);
    return original;
  }

  captureGitMetadata(
    git: HuntGit,
    descriptor: GitMetadataDescriptor,
  ): Promise<CapturedGitMetadata> {
    this.refs.guard();
    this.#layoutReader.assertIssued(descriptor.source);
    const original = this.#metadataReader.capture(git, descriptor);
    this.refs.holdRetain(original);
    return original;
  }

  retainGitInput(
    git: HuntGit,
    source: GitInputSource,
    purpose: GitInputPurpose,
    sharedOID?: string,
  ): Promise<{ proof: GitInputProof; bytes: Buffer }> {
    const original = this.#inputs.retain(git, source, purpose, sharedOID);
    this.refs.holdRetain(original);
    return original;
  }

  captureGitConfig(
    git: HuntGit,
    source: GitConfigSource,
    include?: GitConfigCapture,
  ): Promise<CapturedGitConfig> {
    const original = this.#inputs.captureConfig(git, source, include);
    this.refs.holdRetain(original);
    return original;
  }

  verifyGitConfigInclude(
    git: HuntGit,
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
  ): Promise<void> {
    const original = this.#inputs.verifyInclude(git, source, parent, row);
    this.refs.holdRetain(original);
    return original;
  }

  verifyGitConfigs(git: HuntGit, source: GitConfigSource): Promise<void> {
    const original = this.#inputs.verifyConfigs(git, source);
    this.refs.holdRetain(original);
    return original;
  }

  prepareConfigParser(): Promise<GitConfigParser> {
    this.refs.guard();
    if (this.#parser !== undefined) return this.#parser;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => this.#parserReader.prepare());
    this.#parser = original;
    this.refs.holdRetain(original);
    return original;
  }

  checkMetadata(): Promise<void> {
    return this.#metadataReader.check();
  }
}
