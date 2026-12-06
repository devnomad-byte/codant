import { basename, join } from "node:path";

import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { GitReadFiles } from "./git-read-files.js";
import { GitReadSource } from "./git-read-source.js";
import { GitReadMetadata } from "./git-read-metadata.js";
import { projectGitReadConfig } from "./git-read-config.js";
import { GitReadSubmodules } from "./git-read-submodules.js";
import type {
  GitReadMetadataAlias,
  GitReadPreparedRepository,
  GitReadSubmoduleReader,
  GitReadWindowsManifest,
} from "./git-read-submodules.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type { HuntGitReadExecution } from "./hunt-git-process.js";

/** An ordinary operation freezes configuration/refs and keeps the actual worktree and cwd. */
export class GitReadRepository {
  readonly #files: GitReadFiles;
  readonly #reserveCapturedBytes: (bytes: number) => void;
  #source: GitReadSource | undefined;
  #prepared: Promise<void> | undefined;
  #environment: Readonly<Record<string, string>> | undefined;
  #readRoots: readonly string[] | undefined;
  #repository: GitReadPreparedRepository | undefined;
  #identity: string | undefined;
  #submodules: GitReadSubmodules | undefined;
  #submodulesPrepared: Promise<void> | undefined;
  constructor(
    private readonly deps: {
      cwd: string;
      dataDirectory?: string | undefined;
      guard: () => void;
      signal: AbortSignal;
      budget: WorkspaceDiffGitBudget;
      gitMetadataPolicy?: GitMetadataPolicy | undefined;
      readExecution?: HuntGitReadExecution | undefined;
      reserveCapturedBytes?: ((bytes: number) => void) | undefined;
    },
  ) {
    let capturedBytes = 0;
    this.#reserveCapturedBytes =
      deps.reserveCapturedBytes ??
      ((bytes) => {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || capturedBytes + bytes > 32 * 1024 * 1024)
          throw new Error("Git全部父子仓库累计捕获超过32MiB");
        capturedBytes += bytes;
      });
    this.#files = new GitReadFiles(() => this.#guard(), this.#reserveCapturedBytes);
  }
  get hasActiveWork(): boolean {
    return this.#files.hasActiveWork || (this.#submodules?.hasActiveWork ?? false);
  }
  get environment(): NodeJS.ProcessEnv {
    if (this.#environment === undefined) throw new Error("Git私有来源尚未准备");
    return this.#environment;
  }
  get readRoots(): readonly string[] {
    if (!this.#readRoots) throw new Error("Git读取域尚未准备");
    return this.#readRoots;
  }
  get preparedRepository(): GitReadPreparedRepository {
    if (this.#repository === undefined) throw new Error("Git原仓库尚未完整冻结");
    return this.#repository;
  }
  get repositoryIdentity(): string {
    if (this.#identity === undefined) throw new Error("Git原工作树身份尚未确认");
    return this.#identity;
  }
  get windowsManifest(): GitReadWindowsManifest {
    if (this.#submodules === undefined) throw new Error("Git子仓库图尚未准备");
    return this.#submodules.manifest;
  }
  prepare(): Promise<void> {
    return (this.#prepared ??= this.#prepare());
  }
  prepareSubmodules(reader: GitReadSubmoduleReader): Promise<void> {
    if (this.#submodulesPrepared !== undefined) return this.#submodulesPrepared;
    this.#submodules = new GitReadSubmodules({
      reader,
      create: (cwd) =>
        new GitReadRepository({
          ...this.deps,
          cwd,
          reserveCapturedBytes: this.#reserveCapturedBytes,
        }),
      budget: this.deps.budget,
      signal: this.deps.signal,
      guard: () => this.#guard(),
    });
    const graph = this.#submodules;
    return (this.#submodulesPrepared = this.prepare().then(() => graph.prepare(this)));
  }
  /** Exact index-selected paths only; no directory search discovers repositories. */
  async submoduleIdentity(cwd: string): Promise<string | undefined> {
    this.#guard();
    const directory = await this.#files.inspect(cwd);
    if (directory === null || !directory.isDirectory()) return undefined;
    const marker = await this.#files.inspect(join(cwd, ".git"));
    if (marker === null) return undefined;
    this.#guard();
    return `${directory.dev}:${directory.ino}`;
  }
  #guard(): void {
    this.deps.guard();
    this.deps.signal.throwIfAborted();
    this.deps.budget.assertCurrent();
  }
  async check(): Promise<void> {
    const results = await Promise.allSettled([
      this.#source?.check(),
      this.#files.check(),
      this.#submodules?.check(),
    ]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length !== 0) throw new AggregateError(errors, "Git仓库图原来源检查失败");
  }
  async close(): Promise<void> {
    const results = await Promise.allSettled([this.#source?.close(), this.#submodules?.close()]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    // A failed source owner may still use its original files: retain those paths.
    if (results[0]?.status === "fulfilled") {
      try {
        await this.#files.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length !== 0) throw new AggregateError(errors, "Git仓库图原资源关闭未确认");
  }
  async #prepare(): Promise<void> {
    const directory = await this.#files.create(this.deps.dataDirectory);
    this.#source = new GitReadSource({
      ...this.deps,
      directory,
      files: this.#files,
      guard: () => this.#guard(),
    });
    const captured = await this.#source.prepare(),
      context = captured.context;
    const worktree = context.worktree.root;
    if (worktree === null) throw new Error("普通Git没有实际工作树");
    const identity = await this.#files.inspect(worktree);
    if (identity === null || !identity.isDirectory()) throw new Error("Git原工作树不是目录");
    const current =
      context.layout.gitDir === context.layout.commonDir
        ? "common"
        : "common/worktrees/" + basename(context.layout.gitDir);
    const refs = context.format.refStoragePayload === null ? "common" : "ref-store";
    await new GitReadMetadata(this.#files, this.deps.guard).prepare(context, current, refs);
    if (captured.excludes !== undefined)
      await this.#files.write("common/codant-excludes/global-ignore", captured.excludes);
    if (captured.exclude !== undefined)
      await this.#files.write("common/info/exclude", captured.exclude);
    const commonDir = join(directory, "common"),
      gitDir = join(directory, current);
    await this.#files.write(
      "common/config",
      projectGitReadConfig(captured.rows, {
        worktree,
        commonDir,
        refRoot: join(directory, refs),
        context,
        paths: captured.paths,
        assertCurrent: this.deps.guard,
      }),
    );
    await this.#files.write("common/codant-global-config", Buffer.alloc(0));
    this.#environment = Object.freeze({
      GIT_DIR: gitDir,
      GIT_COMMON_DIR: commonDir,
      GIT_WORK_TREE: worktree,
      GIT_INDEX_FILE: join(gitDir, "index"),
      // Linux opens this source only inside the operation's exact read namespace.
      GIT_OBJECT_DIRECTORY: join(context.layout.commonDir, "objects"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(commonDir, "codant-global-config"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
    });
    this.#readRoots = Object.freeze([
      worktree,
      directory,
      join(context.layout.commonDir, "objects"),
    ]);
    const aliases = new Map<string, GitReadMetadataAlias>();
    const add = (logical: string, physical: string): void => {
      const previous = aliases.get(logical);
      if (previous !== undefined && previous.physical !== physical)
        throw new Error("Git原仓库元数据映射冲突");
      aliases.set(logical, Object.freeze({ logical, physical }));
    };
    add(context.layout.gitDirAbsolute, gitDir);
    add(context.layout.gitDir, gitDir);
    add(context.layout.commonDir, commonDir);
    // This deeper alias must override the commonDir projection's empty objects.
    add(join(context.layout.commonDir, "objects"), join(context.layout.commonDir, "objects"));
    await this.check();
    this.#guard();
    this.#identity = `${identity.dev}:${identity.ino}`;
    this.#repository = Object.freeze({
      cwd: this.deps.cwd,
      worktreeRoot: worktree,
      environment: this.#environment,
      readRoots: this.#readRoots,
      aliases: Object.freeze([...aliases.values()]),
    });
  }
}
