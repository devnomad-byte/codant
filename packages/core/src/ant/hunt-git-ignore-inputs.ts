import { join } from "node:path";

import type {
  CapturedGitMetadata,
  GitMetadataDescriptor,
  GitRepositoryContext,
} from "./hunt-git-context.js";
import type { GitIgnoreAnswer } from "./hunt-git-ignore.js";
import type { GitObjectInputs, GitStageInput } from "./hunt-git-objects-types.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";

/** The original Git owner issues these exact routes from its completed effective config graph. */
export type GitIgnoreRoots = Readonly<{
  context: GitRepositoryContext;
  exclude: GitMetadataDescriptor;
  global: GitMetadataDescriptor | null;
  privateExcludesFile: string;
  ignoreCase: boolean;
  precomposeUnicode: boolean;
  directory: (repositoryPath: string) => GitMetadataDescriptor;
  assert: () => void;
}>;

/** Original ignore versions and real skip-worktree blob fallbacks share Snapshot capture/mapping. */
export class HuntGitIgnoreInputs {
  readonly #captures = new Set<CapturedGitMetadata>();
  readonly #directories = new Map<string, Promise<void>>();
  readonly #skip = new Map<string, GitStageInput>();
  #roots: Promise<void> | undefined;
  #blobs = 0;
  #prefix: Promise<boolean> | undefined;
  #prefixQuery: ((paths: readonly string[]) => Promise<readonly GitIgnoreAnswer[]>) | undefined;

  constructor(
    private readonly deps: {
      git: HuntGit;
      snapshot: HuntSnapshot;
      context: GitRepositoryContext;
      objects: GitObjectInputs;
      roots: GitIgnoreRoots;
      guard: () => void;
    },
  ) {
    deps.git.assertObjectInputs(deps.objects);
    this.#guard();
    if (deps.roots.context !== deps.context || deps.objects.context !== deps.context)
      throw new Error("原ignore roots/index缺同Git context来源");
    for (const stage of deps.objects.stages) {
      this.#guard();
      const file = stage.path.slice(stage.path.lastIndexOf("/") + 1);
      if (
        stage.stage === 0 &&
        stage.skipWorktree &&
        deps.git.matchesIgnoreIndexPath(deps.context, file, ".gitignore")
      ) {
        const key = deps.git.ignoreIndexPathKey(deps.context, stage.path);
        if (this.#skip.has(key)) throw new Error("原ignore skip stage0重复或native别名");
        this.#skip.set(key, stage);
      }
    }
    this.#assertFixedRootPaths();
  }

  #guard(): void {
    this.deps.guard();
    this.deps.roots.assert();
    this.deps.objects.assertCurrent();
  }

  get provenance(): Readonly<{
    files: number;
    bytes: number;
    directories: number;
    blobFallbacks: number;
  }> {
    return {
      files: this.#captures.size,
      bytes: [...this.#captures].reduce((sum, capture) => sum + capture.proof.bytes, 0),
      directories: this.#directories.size,
      blobFallbacks: this.#blobs,
    };
  }

  get privateExcludesFile(): string {
    this.#guard();
    return this.deps.roots.privateExcludesFile;
  }

  captureRoots(): Promise<void> {
    this.#guard();
    return (this.#roots ??= Promise.resolve().then(async () => {
      for (const descriptor of [this.deps.roots.exclude, this.deps.roots.global]) {
        if (descriptor === null) continue;
        this.#guard();
        const captured = await this.deps.snapshot.captureGitMetadata(this.deps.git, descriptor);
        this.#captures.add(captured);
        await this.deps.snapshot.mapGitIgnoreInput(this.deps.git, this.deps.context, captured);
        captured.assert();
      }
      this.#guard();
    }));
  }

  captureDirectory(repositoryPath: string, participates: boolean): Promise<void> {
    this.#guard();
    if (!participates) return Promise.resolve();
    const cached = this.#directories.get(repositoryPath);
    if (cached !== undefined) return cached;
    if (this.#directories.size >= 100_000) throw new RangeError("原ignore目录输入超过10万预算");
    const original = Promise.resolve().then(async () => {
      await this.captureRoots();
      this.#guard();
      const descriptor = this.deps.roots.directory(repositoryPath);
      const disk = await this.deps.snapshot.captureGitMetadata(this.deps.git, descriptor);
      this.#captures.add(disk);
      const state = disk.proof.state;
      const fallback =
        state === "absent" ||
        state === "nofollow" ||
        state === "open-failed" ||
        state === "fstat-failed";
      const directory = this.deps.snapshot.gitIgnoreDirectoryPath(
        this.deps.git,
        this.deps.context,
        this.deps.objects,
        repositoryPath,
      );
      const path = directory === "" ? ".gitignore" : directory + "/.gitignore";
      const stage = fallback
        ? this.#skip.get(this.deps.git.ignoreIndexPathKey(this.deps.context, path))
        : undefined;
      if (stage !== undefined && stage.objectType === "blob") {
        const blob = await this.deps.objects.blob(stage);
        this.#guard();
        disk.assert();
        blob.assert();
        await this.deps.snapshot.mapGitIgnoreBlob(this.deps.git, disk, blob);
        this.#blobs++;
        disk.assert();
        blob.assert();
      } else await this.deps.snapshot.mapGitIgnoreInput(this.deps.git, this.deps.context, disk);
      this.#guard();
    });
    this.#directories.set(repositoryPath, original);
    return original;
  }

  /** Exact worktree-to-source-prefix dependency chain; no sibling filesystem scan. */
  preparePrefix(
    query: (paths: readonly string[]) => Promise<readonly GitIgnoreAnswer[]>,
  ): Promise<boolean> {
    this.#guard();
    if (this.#prefix !== undefined) {
      if (query !== this.#prefixQuery) throw new Error("原prefix ignore不得切换native流");
      return this.#prefix;
    }
    this.#prefixQuery = query;
    this.#prefix = Promise.resolve().then(async () => {
      await this.captureRoots();
      await this.captureDirectory("", true);
      let path = "",
        excluded = false;
      const prefix = this.deps.context.worktree.prefix.split("/").filter(Boolean);
      for (const name of prefix) {
        this.#guard();
        path = path === "" ? name : path + "/" + name;
        const answers = await query([path]);
        if (answers.length !== 1 || answers[0]?.path !== path)
          throw new Error("原source-prefix ignore回答缺精确祖先路径");
        excluded = answers[0].ignored;
        await this.captureDirectory(path, !excluded);
      }
      this.#guard();
      return excluded;
    });
    return this.#prefix;
  }

  assert(): void {
    this.#guard();
    this.deps.objects.assert();
    for (const captured of this.#captures) {
      this.deps.guard();
      captured.assert();
    }
  }

  #assertFixedRootPaths(): void {
    this.#guard();
    const view = this.deps.context.privateView;
    if (
      typeof this.deps.roots.ignoreCase !== "boolean" ||
      this.deps.roots.exclude.purpose !== "exclude" ||
      this.deps.roots.exclude.privatePath !== "common/info/exclude" ||
      (this.deps.roots.global !== null &&
        (this.deps.roots.global.purpose !== "excludes" ||
          this.deps.roots.global.privatePath !== "common/codant-excludes/global-ignore")) ||
      this.deps.roots.exclude.sourcePath !==
        join(this.deps.context.layout.commonDir, "info", "exclude") ||
      this.deps.roots.privateExcludesFile !==
        join(view.commonDir, "codant-excludes", "global-ignore")
    )
      throw new Error("原ignore全局/仓库路径不是同已签发固定private目标");
  }
}
