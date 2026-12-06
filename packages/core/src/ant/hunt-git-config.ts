import { gitMetadataReadDenied } from "../sandbox/git-metadata-policy.js";
import { join } from "node:path";

import { filesystemPathKey } from "../platform.js";
import type { HuntGit } from "./hunt-git.js";
import type { GitConditionWork } from "./hunt-git-conditions.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type {
  CapturedGitConfig,
  GitConfigCapture,
  GitConfigRoots,
  GitConfigParser,
  GitConfigProof,
  GitConfigRow,
  GitConfigSource,
} from "./hunt-git-inputs.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import { contains } from "./read-boundary.js";

const LIMITS = {
  files: 1024,
  depth: 10,
  rows: 100_000,
  expandedBytes: 32 * 1024 * 1024,
};
export type GitConfigGraphProof = {
  files: number;
  bytes: number;
  records: number;
  expansions: number;
  conditionalIncludes: number;
  unconditionalComplete: boolean;
  conditionalComplete: boolean;
  lookaheadRequired: boolean;
  lookaheadComplete: boolean;
  scannedRecords: number;
  scannedBytes: number;
  conditionWorkUsed: number;
  repositoryFormatVersion: number;
  worktreeConfig: boolean;
  worktreeRootComplete: boolean;
  limits: typeof LIMITS;
};

/** One ordered graph shares original capture/parse promises between effective and lazy lookahead passes. */
export class HuntGitConfig {
  readonly #files = new Map<string, { origin: string; original: Promise<CapturedGitConfig> }>();
  readonly #proofs: GitConfigProof[] = [];
  readonly #rows: (GitConfigRow & { origin: string; row: number })[] = [];
  #capture: Promise<void> | undefined;
  #lookahead: Promise<void> | undefined;
  #lookaheadComplete = false;
  #remoteURLs: readonly Buffer[] = Object.freeze([]);
  #context: GitRepositoryContext | undefined;
  #deadline = 0;
  #conditionRemaining = 64 * 1024 * 1024;
  #scannedRecords = 0;
  #expandedBytes = 0;
  #expansions = 0;
  #conditionals = 0;
  #complete = false;
  #worktreeComplete = false;
  readonly #work: GitConditionWork = {
    guard: () => this.#guard(),
    consume: (units) => {
      if (!Number.isSafeInteger(units) || units < 0 || units > this.#conditionRemaining)
        throw new Error("Git条件两遍共享工作预算已耗尽，原部分工件保留");
      this.#conditionRemaining -= units;
    },
  };

  constructor(
    private readonly deps: {
      git: HuntGit;
      snapshot: HuntSnapshot;
      source: GitConfigSource;
      parser: GitConfigParser;
      roots: GitConfigRoots;
      guard: () => void;
    },
  ) {}

  get proofs(): readonly GitConfigProof[] {
    return this.#proofs;
  }
  get rows(): readonly (GitConfigRow & { origin: string; row: number })[] {
    return this.#rows;
  }
  get provenance(): GitConfigGraphProof {
    return {
      files: this.#proofs.length,
      bytes: this.#proofs.reduce((sum, proof) => sum + proof.bytes, 0),
      records: this.#rows.length,
      expansions: this.#expansions,
      conditionalIncludes: this.#conditionals,
      unconditionalComplete: this.#complete,
      conditionalComplete: this.#complete,
      lookaheadRequired: this.#lookahead !== undefined,
      lookaheadComplete: this.#lookaheadComplete,
      scannedRecords: this.#scannedRecords,
      scannedBytes: this.#expandedBytes,
      conditionWorkUsed: 64 * 1024 * 1024 - this.#conditionRemaining,
      repositoryFormatVersion: this.deps.roots.repositoryFormatVersion,
      worktreeConfig: this.deps.roots.worktreeConfig,
      worktreeRootComplete: this.#worktreeComplete,
      limits: { ...LIMITS },
    };
  }

  assertSource(
    git: HuntGit,
    context: GitRepositoryContext,
    source: GitConfigSource,
    parser: GitConfigParser,
  ): void {
    this.deps.guard();
    if (
      !this.#complete ||
      git !== this.deps.git ||
      context !== this.#context ||
      source !== this.deps.source ||
      parser !== this.deps.parser
    )
      throw new Error("Git配置消费缺同源已完成图能力");
    git.assertContextCurrent(context);
  }

  capturedOrigin(origin: string): Promise<CapturedGitConfig> {
    if (this.#context === undefined) throw new Error("Git配置原文件缺完整图上下文");
    this.assertSource(this.deps.git, this.#context, this.deps.source, this.deps.parser);
    const captured = this.#files.get(filesystemPathKey(origin));
    if (captured === undefined || captured.origin !== origin)
      throw new Error("Git配置原文件未由同图捕获或路径别名冲突");
    return captured.original;
  }
  #guard(): void {
    this.deps.guard();
    if (this.#context === undefined || Date.now() > this.#deadline)
      throw new Error("Git配置图缺同源完整上下文或超过30秒期限");
    this.deps.git.assertContextCurrent(this.#context);
  }

  async #load(include?: GitConfigCapture): Promise<CapturedGitConfig> {
    this.#guard();
    const edge = include !== undefined && "parent" in include ? include : undefined;
    if (edge !== undefined) {
      await this.deps.git.resolveConfigInclude(
        this.deps.source,
        edge.parent,
        edge.row,
        this.deps.parser,
      );
      this.#guard();
    }
    const origin =
      include !== undefined && "worktree" in include
        ? this.deps.git.describeConfigWorktree(this.deps.source, include.worktree)
        : edge === undefined
          ? join(this.deps.source.commonDir, "config")
          : this.deps.git.describeConfigInclude(this.deps.source, edge.parent, edge.row).origin;
    if (edge !== undefined) {
      if (
        !contains(this.deps.source.sourceRoot, origin, false) &&
        !(
          this.deps.git.completeConfigRows &&
          [this.deps.source.gitDir, this.deps.source.commonDir].some((root) =>
            contains(root, origin, false),
          )
        ) &&
        !this.deps.git.metadataPolicy?.allows(origin)
      )
        throw gitMetadataReadDenied(origin, "include");
      await this.deps.snapshot.verifyGitConfigInclude(
        this.deps.git,
        this.deps.source,
        edge.parent,
        edge.row,
      );
    }
    const key = filesystemPathKey(origin),
      cached = this.#files.get(key);
    if (cached !== undefined) {
      if (cached.origin !== origin) throw new Error("Git 配置原路径大小写别名冲突");
      return cached.original;
    }
    if (this.#files.size >= LIMITS.files)
      throw new Error("Git 配置文件图超过1024文件，原部分工件保留");
    const original = this.deps.snapshot.captureGitConfig(this.deps.git, this.deps.source, include);
    void original.then(
      (captured) => {
        this.#proofs.push(captured.proof);
      },
      () => {},
    );
    this.#files.set(key, { origin, original });
    return original;
  }

  #prepareLookahead(): Promise<void> {
    this.#guard();
    return (this.#lookahead ??= Promise.resolve().then(async () => {
      const urls: Buffer[] = [];
      await this.#expand("lookahead", false, 0, urls);
      if (this.deps.roots.worktreeConfig)
        await this.#expand("lookahead", false, 0, urls, {
          worktree: this.deps.roots,
        });
      this.#guard();
      this.#remoteURLs = Object.freeze(urls);
      this.#lookaheadComplete = true;
    }));
  }

  async #expand(
    phase: "lookahead" | "effective",
    forbidRemote: boolean,
    depth: number,
    urls: Buffer[],
    include?: GitConfigCapture,
  ): Promise<void> {
    this.#guard();
    const captured = await this.#load(include);
    if (!captured.proof.present) return;
    if (depth > LIMITS.depth)
      throw new Error("Git include 超过原10层深度，未解析过深文件或忽略循环");
    const rows = await this.deps.git.parseCapturedConfig(
      this.deps.source,
      captured,
      this.deps.parser,
    );
    for (const [row, entry] of rows.entries()) {
      this.#guard();
      this.#expandedBytes +=
        entry.rawKey.length +
        (entry.rawValue?.length ?? 0) +
        Buffer.byteLength(captured.proof.origin);
      if (++this.#scannedRecords > LIMITS.rows || this.#expandedBytes > LIMITS.expandedBytes)
        throw new Error("Git配置两遍共同展开超过10万记录或32MiB，原部分工件保留");
      if (phase === "effective")
        this.#rows.push(Object.freeze({ ...entry, origin: captured.proof.origin, row }));
      if (/^remote\..*\.url$/.test(entry.key)) {
        if (forbidRemote)
          throw new Error("Git条件include子树不能定义remote.url", {
            cause: { reason: "conditional-remote-url-forbidden" },
          });
        if (phase === "lookahead") {
          if (entry.rawValue === null) throw new Error("Git hasconfig URL缺实际非bool值");
          urls.push(Buffer.from(entry.rawValue));
        }
      }
      if (entry.key === "include.path") {
        if (phase === "effective") this.#expansions++;
        await this.#expand(phase, forbidRemote, depth + 1, urls, {
          parent: captured,
          row,
        });
      } else if (/^includeif\..*\.path$/.test(entry.key)) {
        if (phase === "effective") {
          this.#conditionals++;
          if (entry.key.startsWith("includeif.hasconfig:remote.*.url:"))
            await this.#prepareLookahead();
        }
        const decision = await this.deps.git.resolveConfigCondition(
          this.deps.source,
          captured,
          row,
          this.#context as GitRepositoryContext,
          phase,
          this.#remoteURLs,
          this.#work,
        );
        this.#guard();
        if (decision.matched) {
          if (phase === "effective") this.#expansions++;
          await this.#expand(
            phase,
            forbidRemote || phase === "lookahead" || decision.kind === "hasconfig",
            depth + 1,
            urls,
            { parent: captured, row },
          );
        }
      }
    }
  }

  capture(context: GitRepositoryContext): Promise<void> {
    this.deps.guard();
    if (this.#capture !== undefined) throw new Error("Git 配置图不得重捕获");
    this.deps.git.assertContext(context);
    this.#context = context;
    this.#deadline = Date.now() + 30_000;
    return (this.#capture = Promise.resolve().then(async () => {
      await this.#expand("effective", false, 0, []);
      if (this.deps.roots.worktreeConfig)
        await this.#expand("effective", false, 0, [], {
          worktree: this.deps.roots,
        });
      await this.deps.snapshot.verifyGitConfigs(this.deps.git, this.deps.source);
      this.#guard();
      this.#worktreeComplete = true;
      Object.freeze(this.#rows);
      this.#complete = true;
    }));
  }
}
