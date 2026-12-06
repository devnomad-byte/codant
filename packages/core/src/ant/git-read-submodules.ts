import { isAbsolute, resolve } from "node:path";

import type { GitReadRepository } from "./git-read-repository.js";
import { contains } from "./read-boundary.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";

export type GitReadMetadataAlias = Readonly<{ logical: string; physical: string }>;
export type GitReadPreparedRepository = Readonly<{
  cwd: string;
  worktreeRoot: string;
  environment: Readonly<Record<string, string>>;
  readRoots: readonly string[];
  aliases: readonly GitReadMetadataAlias[];
}>;
export type GitReadWindowsManifest = Readonly<{
  version: 1;
  repositories: readonly GitReadPreparedRepository[];
  readRoots: readonly string[];
  // Root-first defaults. Each native repository namespace must overlay its own
  // aliases, then retain the deeper original-objects mount, before registration.
  aliases: readonly GitReadMetadataAlias[];
}>;

/** Fixed ls-files --stage -z only, rooted at repository.worktreeRoot.
 * The original host port owns process/streams and charges stdout+stderr to budget.
 * It must return only after those original resources settle; no ambient fallback.
 */
export interface GitReadSubmoduleReader {
  readIndex(
    input: Readonly<{
      repository: GitReadPreparedRepository;
      budget: WorkspaceDiffGitBudget;
      signal: AbortSignal;
      guard: () => void;
    }>,
  ): Promise<Readonly<{ stdout: Buffer; stderr: Buffer; exitCode: number }>>;
}

/** Only index gitlinks discover children; absence remains part of the parent proof. */
export class GitReadSubmodules {
  readonly #children: GitReadRepository[] = [];
  #manifest: GitReadWindowsManifest | undefined;
  constructor(
    private readonly deps: {
      reader: GitReadSubmoduleReader;
      create: (cwd: string) => GitReadRepository;
      budget: WorkspaceDiffGitBudget;
      signal: AbortSignal;
      guard: () => void;
    },
  ) {}
  get hasActiveWork(): boolean {
    return this.#children.some((child) => child.hasActiveWork);
  }
  get manifest(): GitReadWindowsManifest {
    if (this.#manifest === undefined) throw new Error("Git子仓库图尚未完整冻结");
    return this.#manifest;
  }
  async prepare(root: GitReadRepository): Promise<void> {
    const queue = [root],
      identities = new Set([root.repositoryIdentity]);
    for (const parent of queue) {
      this.deps.guard();
      this.deps.signal.throwIfAborted();
      this.deps.budget.assertCurrent();
      await parent.check();
      const output = await this.deps.reader.readIndex({
        repository: parent.preparedRepository,
        budget: this.deps.budget,
        signal: this.deps.signal,
        guard: this.deps.guard,
      });
      if (output.exitCode !== 0) throw new Error("Git冻结索引gitlink读取未成功");
      for (const path of gitlinks(output.stdout)) {
        this.deps.guard();
        const cwd = resolve(parent.preparedRepository.worktreeRoot, path);
        if (!contains(parent.preparedRepository.worktreeRoot, cwd, false))
          throw new Error("Git子仓库路径越过原工作树");
        const identity = await parent.submoduleIdentity(cwd);
        // An uninitialized gitlink is not a repository grant, and is not created.
        if (identity === undefined) continue;
        if (identities.has(identity)) throw new Error("Git子仓库原目录身份重复或成环");
        if (queue.length >= 128) throw new Error("Git原仓库图超过128个仓库");
        identities.add(identity);
        const child = this.deps.create(cwd);
        this.#children.push(child); // Register before any child IO can fail.
        await child.prepare();
        if (child.repositoryIdentity !== identity)
          throw new Error("Git子仓库准备后的原目录身份不符");
        queue.push(child);
      }
      await parent.check();
    }
    await root.check();
    const repositories = queue.map((repository) => repository.preparedRepository);
    const aliases = new Map<string, GitReadMetadataAlias>();
    for (const repository of repositories)
      for (const alias of repository.aliases) {
        // Linked worktrees can share original commonDir while requiring their
        // own projected config. Preserve every per-repository alias above.
        if (!aliases.has(alias.logical)) aliases.set(alias.logical, alias);
      }
    this.deps.guard();
    this.#manifest = Object.freeze({
      version: 1,
      repositories: Object.freeze(repositories),
      readRoots: Object.freeze([...new Set(repositories.flatMap((item) => item.readRoots))]),
      aliases: Object.freeze([...aliases.values()]),
    });
  }
  async check(): Promise<void> {
    const results = await Promise.allSettled(this.#children.map((child) => child.check()));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length !== 0) throw new AggregateError(errors, "Git子仓库原来源检查失败");
  }
  async close(): Promise<void> {
    const results = await Promise.allSettled(this.#children.map((child) => child.close()));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length !== 0) throw new AggregateError(errors, "Git子仓库原资源关闭未确认");
  }
}

function gitlinks(bytes: Buffer): readonly string[] {
  if (bytes.length > 4 * 1024 * 1024) throw new Error("Git索引输出超过共享预算上限");
  if (bytes.length === 0) return [];
  if (bytes[bytes.length - 1] !== 0) throw new Error("Git索引输出缺完整NUL终止");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1));
  const links = new Set<string>();
  for (const row of text.split("\0")) {
    const tab = row.indexOf("\t");
    const header = row.slice(0, tab);
    if (
      tab < 0 ||
      !/^(100644|100755|120000|160000) [0-9a-f]{40}(?:[0-9a-f]{24})? [0-3]$/u.test(header)
    )
      throw new Error("Git索引stage记录无效");
    if (!header.startsWith("160000 ")) continue;
    const path = row.slice(tab + 1);
    if (
      path.length === 0 ||
      Buffer.byteLength(path) > 32 * 1024 ||
      isAbsolute(path) ||
      path.includes("\\") ||
      path.includes(":") ||
      path
        .split("/")
        .some(
          (part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git",
        )
    )
      throw new Error("Git索引gitlink不是安全相对路径");
    links.add(path);
  }
  return Object.freeze([...links]);
}
