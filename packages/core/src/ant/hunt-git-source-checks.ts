import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";

import { assertGitSourceOwnership, filesystemPathKey } from "../platform.js";
import { sameFileMetadata } from "./file-version.js";
import { isAbsolute, join, resolve } from "node:path";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntGitSource } from "./hunt-git.js";
import type { GitSourceLayout, GitFsLayout } from "./hunt-snapshot-layout.js";
import { contains } from "./read-boundary.js";
import { GitReadError, resolveHostGit } from "./git-read.js";
import type { GitMetadataDescriptor } from "./hunt-git-context.js";
import type { HuntGitMetadataRoutes } from "./hunt-git-metadata-routes.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";
import type { GitConfigRow, GitConfigSource } from "./hunt-git-inputs.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntGitReadExecution } from "./hunt-git-process.js";

/** Original Git entity/environment checks and row/target facts retain the same owner maps. */
export class HuntGitSourceChecks {
  constructor(
    private readonly refs: {
      git: HuntGit;
      assertBudget: () => void;
      signal: () => AbortSignal;
      assertRuntimeCurrent: () => void;
      finished: () => boolean;
      inputPreparationComplete: () => boolean;
      inventoryDeadline: () => number | undefined;
      nativeDeadline: () => number;
      firstUnsettledCause: () => unknown;
      assertInvocationCurrent: () => void;
      assertIssuedLayout: (layout: GitSourceLayout | GitFsLayout) => void;
      ownsConfigSource: (source: GitConfigSource) => boolean;
      readExecution: () => HuntGitReadExecution | undefined;
      sourceRoot: () => string;
      environment: () => { home: string | undefined; profile: string | undefined } | undefined;
      root: () => string | undefined;
      rootFacts: () => BigIntStats | undefined;
      executable: () => string | undefined;
      executableFacts: () => BigIntStats | undefined;
      hashes: Map<GitConfigRow, string>;
      guardCPU: (deadline: number) => void;
      routes: () => HuntGitMetadataRoutes | undefined;
      version: () => HuntGitVersion | undefined;
      targets: Map<string, { descriptor: GitMetadataDescriptor; facts: BigIntStats }>;
      managedRoot: () => string;
      guard: () => void;
      deadline: () => number;
      workspaceDiffDeadline?: () => number | undefined;
      setRoot: (root: string) => void;
      setRootFacts: (facts: BigIntStats) => void;
      setExecutable: (path: string) => void;
      setExecutableFacts: (facts: BigIntStats) => void;
      setSnapshot: (snapshot: HuntSnapshot) => void;
      setLayout: (layout: GitSourceLayout | GitFsLayout) => void;
      layout: () => GitSourceLayout | GitFsLayout | undefined;
      setConfigSource: (source: GitSourceLayout) => void;
      prepareVersion: (snapshot: HuntSnapshot) => Promise<HuntGitVersion>;
    },
  ) {}

  #guardCurrent(): void {
    this.refs.signal().throwIfAborted();
    this.refs.assertRuntimeCurrent();
    if (this.refs.finished()) throw new Error("原Git布局已封口");
  }

  #assertSourceCurrent(): void {
    this.refs.assertBudget();
    this.refs.signal().throwIfAborted();
    this.refs.assertRuntimeCurrent();
    if (this.refs.finished()) throw new Error("原Git准备已封口");
    if (
      !this.refs.inputPreparationComplete() &&
      this.refs.inventoryDeadline() !== undefined &&
      Date.now() >= this.refs.nativeDeadline()
    )
      throw new Error("原Git清单30秒预算已耗尽");
    const failed = this.refs.firstUnsettledCause();
    if (failed !== undefined) throw failed;
    this.refs.assertInvocationCurrent();
    this.checkSource();
  }

  assertSource(): void {
    this.#assertSourceCurrent();
    const layout = this.refs.layout();
    if (layout !== undefined) this.refs.assertIssuedLayout(layout);
  }

  #configLayout(source: GitConfigSource): GitSourceLayout {
    const layout = this.refs.layout();
    if (!this.refs.ownsConfigSource(source) || layout?.mode !== "git-candidate")
      throw new Error("Git config并非同原owner实际layout来源");
    return layout;
  }

  assertConfigSource(source: GitConfigSource): void {
    this.assertSource();
    this.#configLayout(source);
  }

  /** The caller must immediately complete the same Snapshot's bound full layout check. */
  assertConfigSourceCurrent(source: GitConfigSource): GitSourceLayout {
    this.#assertSourceCurrent();
    return this.#configLayout(source);
  }

  async probe(snapshot: HuntSnapshot, environment: NodeJS.ProcessEnv): Promise<HuntGitSource> {
    this.refs.guard();
    if (
      !isAbsolute(this.refs.sourceRoot()) ||
      this.refs.sourceRoot().includes("\0") ||
      Buffer.byteLength(this.refs.sourceRoot()) > 4096
    )
      throw new Error("原Git源路径超界或非绝对路径");
    const logicalRoot = resolve(this.refs.sourceRoot());
    const root = realpathSync.native(logicalRoot);
    this.refs.setRoot(root);
    const rootFacts = lstatSync(root, { bigint: true });
    this.refs.setRootFacts(rootFacts);
    if (!rootFacts.isDirectory()) throw new Error("原Git准备来源不是目录");
    const readExecution = this.refs.readExecution();
    if (readExecution !== undefined) {
      readExecution.assertExecutable();
      this.refs.setExecutable(readExecution.executable);
    } else {
      try {
        this.refs.setExecutable(
          resolveHostGit({ logicalRoot, realRoot: root }, () => this.refs.guard()),
        );
      } catch (error) {
        if (!(error instanceof GitReadError) || error.code !== "missing") throw error;
        this.refs.guard();
        return { mode: "fs", sourceRoot: root, reason: "missing-git" };
      }
    }
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原objects producer缺可信Git");
    if (
      contains(
        filesystemPathKey(resolve(this.refs.managedRoot())),
        filesystemPathKey(executable),
        true,
      )
    )
      throw new Error("托管工件中的程序不能充当可信Git");
    if (readExecution === undefined)
      this.refs.setExecutableFacts(lstatSync(executable, { bigint: true }));
    if (snapshot.dir !== join(this.refs.managedRoot(), "baseline"))
      throw new Error("Git布局缺同原Snapshot固定工件来源");
    this.refs.setSnapshot(snapshot);
    const layout = await snapshot.discoverGitLayout(
      Object.freeze({
        sourceRoot: root,
        originalCwd: root,
        guard: () => {
          this.#guardCurrent();
          this.checkSource();
        },
        deadline: () =>
          this.refs.workspaceDiffDeadline?.() ??
          (this.refs.layout() === undefined ? this.refs.deadline() : Date.now() + 30_000),
        ownerRules: () =>
          this.refs.prepareVersion(snapshot).then((version) =>
            Object.freeze({
              home: environment.HOME,
              windows: version.windowsOwner,
            }),
          ),
      }),
    );
    this.refs.setLayout(layout);
    snapshot.assertGitLayout(layout);
    if (layout.mode === "fs")
      return { mode: "fs", sourceRoot: layout.sourceRoot, reason: "non-git" };
    this.refs.setConfigSource(layout);
    const parser = await snapshot.prepareConfigParser();
    await this.refs.prepareVersion(snapshot);
    const common = await snapshot.captureGitConfig(this.refs.git, layout);
    const roots = await this.refs.git.prepareConfigRoots(layout, common, parser);
    const context = await this.refs.git.prepareContext(layout, common, roots, parser);
    this.refs.git.assertContext(context);
    const repository = {
      root: context.worktree.root ?? layout.sourceRoot,
      prefix: context.worktree.prefix,
      gitDir: layout.gitDir,
      commonDir: layout.commonDir,
    };
    return context.head.kind === "unborn"
      ? {
          mode: "fs",
          sourceRoot: layout.sourceRoot,
          reason: "no-head",
          repository,
        }
      : {
          mode: "git",
          sourceRoot: layout.sourceRoot,
          repository,
          head: context.head.oid,
        };
  }

  rowHash(row: GitConfigRow): string {
    if (
      !Buffer.isBuffer(row.rawKey) ||
      (row.rawValue !== null && !Buffer.isBuffer(row.rawValue)) ||
      row.rawKey.toString("utf8") !== row.key ||
      (row.rawValue?.toString("utf8") ?? null) !== row.value
    )
      throw new Error("原解析行投影与实际raw字节不一致");
    return createHash("sha256")
      .update(String(row.rawKey.length) + ":")
      .update(row.rawKey)
      .update(row.rawValue === null ? "null" : "value:" + row.rawValue.length + ":")
      .update(row.rawValue ?? Buffer.alloc(0))
      .digest("hex");
  }

  assertRow(row: GitConfigRow): void {
    if (this.refs.hashes.get(row) !== this.rowHash(row)) throw new Error("原声明raw字节发生变化");
  }

  assertRows(): void {
    const deadline = Date.now() + 30_000;
    for (const [row, digest] of this.refs.hashes) {
      this.refs.guardCPU(deadline);
      if (this.rowHash(row) !== digest) throw new Error("原配置parsed raw行RAM已变化");
    }
  }

  checkSource(): void {
    const environment = this.refs.environment(),
      root = this.refs.root(),
      rootFacts = this.refs.rootFacts(),
      executable = this.refs.executable(),
      executableFacts = this.refs.executableFacts();
    if (environment !== undefined) {
      let home: string | undefined, profile: string | undefined;
      for (const key of Object.keys(process.env)) {
        const name = key.toUpperCase();
        if (name !== "HOME" && name !== "USERPROFILE") continue;
        const value = process.env[key];
        if (value === undefined) continue;
        if (name === "HOME") home = value;
        else profile = value;
      }
      if (
        home !== environment.home ||
        (environment.home === undefined && profile !== environment.profile)
      )
        throw new Error("原Git include HOME/USERPROFILE上下文已变化");
    }
    if (root !== undefined) {
      const original = rootFacts;
      const current = realpathSync.native(this.refs.sourceRoot());
      const facts = lstatSync(current, { bigint: true });
      if (
        filesystemPathKey(current) !== filesystemPathKey(root) ||
        original === undefined ||
        facts.dev !== original.dev ||
        facts.ino !== original.ino
      )
        throw new Error("原Git源目录真实实体已变化");
    }
    const readExecution = this.refs.readExecution();
    if (readExecution !== undefined) {
      readExecution.assertCurrent();
      if (executable !== undefined && executable !== readExecution.executable)
        throw new Error("普通Git准备固定helper身份已变化");
    } else if (executable !== undefined) {
      const current = realpathSync.native(executable);
      const facts = lstatSync(current, { bigint: true });
      if (
        filesystemPathKey(current) !== filesystemPathKey(executable) ||
        !facts.isFile() ||
        executableFacts === undefined ||
        !sameFileMetadata(executableFacts, facts) ||
        facts.mode !== executableFacts.mode
      )
        throw new Error("原可信Git可执行文件身份或版本已变化");
    }
  }

  async authorizeMetadataTarget(
    descriptor: GitMetadataDescriptor,
    physical: string,
    facts: BigIntStats,
  ): Promise<void> {
    this.refs.git.assertMetadataDescriptor(descriptor);
    this.refs.routes()?.assertTarget(descriptor, physical);
    const version = this.refs.version();
    if (version === undefined) throw new Error("原metadata target缺实际Git版本owner规则");
    const current = lstatSync(physical, { bigint: true });
    if (
      !sameFileMetadata(facts, current) ||
      facts.mode !== current.mode ||
      facts.uid !== current.uid ||
      facts.nlink !== current.nlink ||
      current.isSymbolicLink()
    )
      throw new Error("原metadata target版本变化");
    await assertGitSourceOwnership(physical, current, {
      home: this.refs.environment()?.home,
      windows: version.windowsOwner,
    });
    this.refs.git.assertMetadataDescriptor(descriptor);
    this.refs.targets.set(physical, { descriptor, facts });
  }

  async verifyMetadataTargets(): Promise<void> {
    this.refs.git.assertSource();
    for (const [path, original] of this.refs.targets)
      await this.authorizeMetadataTarget(original.descriptor, path, original.facts);
  }
}
