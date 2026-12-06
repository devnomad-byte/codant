import { createHash } from "node:crypto";
import { lstatSync, realpath as callbackRealpath } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { promisify } from "node:util";

import { assertGitSourceOwnership, gitMetadataPath } from "../platform.js";
import type { GitSourceOwnerRules } from "../platform.js";
import type { GitConfigSource, GitInputVersion } from "./hunt-git-inputs.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import { contains } from "./read-boundary.js";
import { samePathRouteMetadata } from "./file-version.js";
import type { GitWorktreeLayout, GitMetadataProof, GitRefRoot } from "./hunt-git-context.js";

// Bun's promise entry drops the drive-root separator; native retains canonical paths.
const realpath = promisify(callbackRealpath.native);

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type GitLayoutDiscovery = Readonly<{
  sourceRoot: string;
  originalCwd: string;
  guard: () => void;
  deadline: () => number;
  ownerRules: () => Promise<GitSourceOwnerRules>;
}>;
export type GitSourceLayoutProof = Readonly<{
  kind: "git-source-layout";
  sourceRoot: string;
  mode: "git-candidate" | "non-git";
  originalCwd: string;
  gitDirAbsolute?: string;
  gitDirPhysical?: string;
  commonDir?: string;
  worktreeRoot?: string | null;
  prefix?: string;
  entries: readonly {
    path: string;
    present: boolean;
    version?: GitInputVersion;
    linkSHA256?: string;
  }[];
  files: readonly {
    purpose: "gitfile" | "commondir";
    path: string;
    bytes: number;
    sha256: string;
  }[];
  resourcesClosed: true;
  headVersionConfirmed: false;
  inputGraphComplete: false;
  privateViewReady: false;
}>;
export type GitSourceLayout = GitConfigSource &
  Readonly<{
    mode: "git-candidate";
    originalCwd: string;
    gitDirAbsolute: string;
    worktreeRoot: string | null;
    prefix: string;
    headPath: string;
    indexPath: string;
    proof: GitSourceLayoutProof;
    assert: () => void;
  }>;
export type GitFsLayout = Readonly<{
  mode: "fs";
  sourceRoot: string;
  reason: "non-git";
  proof: GitSourceLayoutProof;
  assert: () => void;
}>;
type LayoutRefs = {
  assertReadablePath?: (path: string) => void;
  root: () => string | undefined;
  physical: HuntSnapshotIO;
  guard: () => void;
  facts: (facts: BigIntStats) => Facts;
  same: (before: Facts, after: Facts) => boolean;
  readConfig: (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  metadata: (bytes: number) => void;
  reserve: (bytes: number) => void;
  record: (proof: GitSourceLayoutProof | GitMetadataProof) => Promise<void>;
};

/** Original metadata discovery borrows Snapshot FD/RAM/IO; it never runs repository setup. */
export class HuntSnapshotLayout {
  readonly #entries = new Map<string, { facts?: Facts; target?: Buffer }>();
  readonly #files = new Map<
    string,
    { purpose: "gitfile" | "commondir"; bytes: Buffer; sha256: string }
  >();
  readonly #owned = new Map<string, BigIntStats>();
  #context: GitLayoutDiscovery | undefined;
  readonly #worktrees = new Set<GitWorktreeLayout>();
  #rules: GitSourceOwnerRules | undefined;
  #issued: GitSourceLayout | GitFsLayout | undefined;

  constructor(private readonly refs: LayoutRefs) {}

  #guard(): void {
    this.refs.guard();
    this.#context?.guard();
    const deadline = this.#context?.deadline();
    if (deadline !== undefined && Date.now() >= deadline)
      throw new Error("原布局发现/IO30秒预算已耗尽");
  }

  async #entry(path: string): Promise<BigIntStats | undefined> {
    this.#guard();
    this.refs.assertReadablePath?.(path);
    if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096)
      throw new Error("原布局固定路径超4KiB或非绝对路径");
    if (this.#entries.has(path)) {
      const original = this.#entries.get(path);
      if (original?.facts === undefined) return undefined;
      const current = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (!samePathRouteMetadata(original.facts, current))
        throw new Error("原布局实体版本变化：" + path);
      return current;
    }
    if (this.#entries.size >= 100_000) throw new Error("原布局超过10万路径预算");
    this.refs.metadata(Buffer.byteLength(path));
    const observed = await this.refs.physical.io(async () => {
      try {
        return {
          kind: "present" as const,
          facts: await lstat(path, { bigint: true }),
        };
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        return { kind: "negative" as const, code: "ENOENT" as const };
      }
    });
    if (observed.kind === "negative") {
      this.#entries.set(path, {});
      return undefined;
    }
    const facts = observed.facts;
    this.#entries.set(path, { facts: this.refs.facts(facts) });
    if (facts.isSymbolicLink()) {
      const target = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" }));
      if (target.length > 4096) throw new Error("原布局link文本超4KiB");
      this.refs.metadata(target.length);
      const current = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (!this.refs.same(this.refs.facts(facts), current))
        throw new Error("原布局link读取期间版本变化");
      this.#entries.set(path, { facts: this.refs.facts(facts), target });
    }
    return facts;
  }

  async #ancestors(path: string): Promise<void> {
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      const facts = await this.#entry(parent);
      if (facts === undefined) throw new Error("原布局缺实际存在祖先");
      const physical = await this.refs.physical.io(() => realpath(parent));
      const actual = await this.#entry(physical);
      if (actual === undefined || !actual.isDirectory() || actual.isSymbolicLink())
        throw new Error("原布局祖先实际类型未确认");
      if (parent === dirname(parent)) break;
    }
  }

  async #directory(path: string, checkAncestors = true): Promise<string> {
    const named = await this.#entry(path);
    if (named === undefined) throw new Error("原布局固定目录缺失");
    if (checkAncestors) await this.#ancestors(path);
    const physical = await this.refs.physical.io(() => realpath(path));
    const facts = await this.#entry(physical);
    if (facts === undefined || !facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("原布局目标并非实际目录");
    return physical;
  }

  async #owner(path: string): Promise<void> {
    const facts = await this.#entry(path);
    if (facts === undefined) throw new Error("原源owner对象缺失");
    this.#rules ??= await this.#context?.ownerRules();
    if (this.#rules === undefined) throw new Error("原源owner缺同可信Git实际版本规则");
    await this.refs.physical.io(() =>
      assertGitSourceOwnership(path, facts, this.#rules as GitSourceOwnerRules),
    );
    this.#owned.set(path, facts);
    this.assert();
  }

  async #text(path: string, purpose: "gitfile" | "commondir"): Promise<string | undefined> {
    const named = await this.#entry(path);
    if (named === undefined) return undefined;
    await this.#ancestors(path);
    const physical = await this.refs.physical.io(() => realpath(path));
    const facts = await this.#entry(physical);
    if (
      facts === undefined ||
      !facts.isFile() ||
      facts.isSymbolicLink() ||
      facts.size < 0n ||
      facts.size > BigInt(purpose === "gitfile" ? 1024 * 1024 : 32 * 1024 * 1024)
    )
      throw new Error("原布局固定描述符类型或长度未确认");
    if (purpose === "gitfile") await this.#owner(physical);
    this.refs.reserve(Number(facts.size));
    const bytes = Buffer.alloc(Number(facts.size));
    const digest = await this.refs.readConfig(physical, facts, bytes, () => this.check());
    if (!Buffer.from(bytes.toString("utf8")).equals(bytes) || bytes.includes(0))
      throw new Error("原布局描述符不能无损表达为UTF8路径");
    this.#files.set(physical, { purpose, bytes, sha256: digest.sha256 });
    this.assert();
    return bytes.toString("utf8");
  }

  async #target(base: string, value: string): Promise<string> {
    if (!value || value.includes("\0") || Buffer.byteLength(value) > 4096)
      throw new Error("原布局描述符路径为空或超4KiB");
    const context = this.#context;
    if (context === undefined) throw new Error("原布局路径缺固定发现上下文");
    const absolute = gitMetadataPath(base, value, context.originalCwd);
    const root = parse(absolute).root;
    if (!root || !isAbsolute(absolute)) throw new Error("原布局metadata路径未能完整表达");
    let literal = root;
    const parts = absolute.slice(root.length).split(sep === "/" ? "/" : /[\\/]/);
    // Preserve left-to-right file/link/.. semantics without rescanning every ancestor per prefix.
    await this.#directory(root, false);
    for (let index = 0; index < parts.length; index++) {
      literal += (literal.endsWith(sep) ? "" : sep) + parts[index];
      if (index < parts.length - 1) await this.#directory(literal, false);
    }
    await this.#ancestors(literal);
    return literal;
  }

  assert(): void {
    this.#guard();
    const deadline = this.#context?.deadline() ?? Date.now() + 30_000;
    for (const [path, original] of this.#entries) {
      this.#guard();
      if (Date.now() >= deadline) throw new Error("原布局终核30秒预算已耗尽");
      let current: BigIntStats | undefined;
      try {
        current = lstatSync(path, { bigint: true });
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      if (
        (original.facts === undefined) !== (current === undefined) ||
        (original.facts !== undefined &&
          current !== undefined &&
          !samePathRouteMetadata(original.facts, current))
      )
        throw new Error("原布局positive/negative实体或版本变化：" + path);
    }
    for (const file of this.#files.values()) {
      this.#guard();
      if (Date.now() >= deadline) throw new Error("原布局RAM终核30秒预算已耗尽");
      if (createHash("sha256").update(file.bytes).digest("hex") !== file.sha256)
        throw new Error("原布局RAM字节变化");
    }
  }

  async check(): Promise<void> {
    this.assert();
    const deadline = this.#context?.deadline() ?? Date.now() + 30_000;
    for (const [path, facts] of this.#owned) {
      this.#guard();
      if (Date.now() >= deadline) throw new Error("原源owner终核30秒预算已耗尽");
      if (this.#rules === undefined) throw new Error("原源owner实际规则丢失");
      await this.refs.physical.io(() =>
        assertGitSourceOwnership(path, facts, this.#rules as GitSourceOwnerRules),
      );
    }
    this.assert();
  }

  assertCurrent(source: GitSourceLayout | GitFsLayout): void {
    this.#guard();
    if (source !== this.#issued) throw new Error("布局并非同Snapshot已签发原来源");
  }

  assertObjectOwnership(source: GitSourceLayout, path: string, facts: BigIntStats): Promise<void> {
    this.assertCurrent(source);
    if (this.#rules === undefined) throw new Error("原object owner缺同Git已核规则");
    return assertGitSourceOwnership(path, facts, this.#rules);
  }

  assertIssued(source: GitSourceLayout | GitFsLayout): void {
    if (source !== this.#issued) throw new Error("布局不是同原Snapshot签发能力");
    this.assert();
  }

  async conditionHome(source: GitSourceLayout, home: string): Promise<string> {
    this.assertIssued(source);
    if (home === "") throw new Error("原condition HOME为空，不能冒用当前进程cwd");
    const named = await this.#target(source.originalCwd, home);
    const physical = await this.#directory(named);
    await this.#owner(physical);
    this.assert();
    return physical;
  }

  async worktree(
    source: GitSourceLayout,
    bare: boolean | null,
    value: string | null,
  ): Promise<GitWorktreeLayout> {
    this.assertIssued(source);
    let root: string | null = null;
    if (bare !== true) {
      root =
        value === null
          ? source.worktreeRoot
          : await this.#directory(
              value === "" ? source.gitDir : await this.#target(source.gitDir, value),
            );
      if (root !== null) {
        await this.#owner(root);
        if (!contains(root, source.sourceRoot, true))
          throw new Error("原core.worktree与获准source cwd范围不相交", {
            cause: { reason: "core-worktree-read-scope-required" },
          });
      }
    }
    const relativePrefix =
      root === null ? "" : relative(root, source.sourceRoot).split(sep).join("/");
    const prefix = relativePrefix === "" ? "" : relativePrefix + "/";
    const original = Object.freeze({
      source,
      root,
      prefix,
      bare: root === null,
      assert: () => this.assert(),
    });
    this.#worktrees.add(original);
    return original;
  }

  assertWorktree(worktree: GitWorktreeLayout): void {
    if (!this.#worktrees.has(worktree)) throw new Error("worktree不是同原Snapshot实际核心配置来源");
    this.assertIssued(worktree.source);
    worktree.assert();
  }

  async refRoot(
    source: GitSourceLayout,
    value: string,
    privatePath: string,
    derived: boolean,
  ): Promise<GitRefRoot> {
    this.assertIssued(source);
    const context = this.#context;
    if (context === undefined) throw new Error("原ref root缺固定源上下文");
    const named = derived ? value : await this.#target(source.commonDir, value);
    const entry = await this.#entry(named);
    let path = named;
    if (entry !== undefined) path = await this.#directory(named);
    else {
      // Derived stack roots may be missing; retain every real positive/negative ancestor.
      for (let parent = dirname(named); ; parent = dirname(parent)) {
        const facts = await this.#entry(parent);
        if (facts !== undefined) {
          if (!facts.isDirectory() && !facts.isSymbolicLink())
            throw new Error("原ref root真实blocking祖先类型未确认");
          await this.#directory(parent);
          break;
        }
        if (parent === dirname(parent)) throw new Error("原ref root缺实际祖先");
      }
    }
    const version = (facts: Facts): GitInputVersion => ({
      dev: String(facts.dev),
      ino: String(facts.ino),
      size: String(facts.size),
      mtimeNs: String(facts.mtimeNs),
      ctimeNs: String(facts.ctimeNs),
      mode: String(facts.mode),
      uid: String(facts.uid),
      nlink: String(facts.nlink),
    });
    const proof: GitMetadataProof = Object.freeze({
      kind: "git-metadata-input",
      purpose: "ref-root",
      path: named,
      privatePath,
      state: entry === undefined ? "absent" : "directory",
      bytes: 0,
      sha256: null,
      ...(entry === undefined ? {} : { version: Object.freeze(version(this.refs.facts(entry))) }),
      ancestors: Object.freeze(
        [...this.#entries]
          .filter(
            ([item]) => item !== named && named.startsWith(item.endsWith(sep) ? item : item + sep),
          )
          .flatMap(([path, original]) =>
            original.facts === undefined
              ? []
              : [
                  Object.freeze({
                    path,
                    version: Object.freeze(version(original.facts)),
                    ...(original.target === undefined
                      ? {}
                      : {
                          linkSHA256: createHash("sha256").update(original.target).digest("hex"),
                        }),
                  }),
                ],
          ),
      ),
      negative: Object.freeze(
        [...this.#entries]
          .filter(
            ([path, original]) =>
              original.facts === undefined && (path === named || named.startsWith(path + sep)),
          )
          .map(([path]) => Object.freeze({ path, code: "ENOENT" as const })),
      ),
      resourcesClosed: true,
      ramOnly: true,
    });
    this.assert();
    this.refs.metadata(Buffer.byteLength(JSON.stringify(proof)));
    await this.refs.record(proof);
    return Object.freeze({
      source,
      path,
      privatePath,
      assert: () => this.assert(),
    });
  }

  async discover(context: GitLayoutDiscovery): Promise<GitSourceLayout | GitFsLayout> {
    if (this.#context !== undefined || context.sourceRoot !== this.refs.root())
      throw new Error("原布局源根或同次发现身份不一致");
    this.#context = context;
    const sourceRoot = context.sourceRoot;
    const sourceFacts = await this.#entry(sourceRoot);
    if (sourceFacts === undefined || !sourceFacts.isDirectory())
      throw new Error("原布局源根并非目录");
    let candidate = sourceRoot,
      gitDirAbsolute: string | undefined,
      worktreeRoot: string | null = null;
    for (;;) {
      const directory = await this.#entry(candidate);
      if (directory === undefined || !directory.isDirectory())
        throw new Error("原发现祖先并非目录");
      if (directory.dev !== sourceFacts.dev) break;
      const marker = join(candidate, ".git"),
        markerFacts = await this.#entry(marker);
      if (markerFacts !== undefined) {
        worktreeRoot = candidate;
        await this.#owner(candidate);
        const physical = await this.refs.physical.io(() => realpath(marker));
        const actual = await this.#entry(physical);
        if (actual?.isDirectory()) gitDirAbsolute = marker;
        else if (actual?.isFile()) {
          const raw = await this.#text(marker, "gitfile");
          if (raw === undefined || !raw.startsWith("gitdir: "))
            throw new Error("原gitfile固定前缀无效");
          const target = raw.slice(8).replace(/[\r\n]+$/u, "");
          gitDirAbsolute = await this.#target(dirname(marker), target);
        } else throw new Error("原.git marker实际类型未确认");
        worktreeRoot = candidate;
        break;
      }
      const head = await this.#entry(join(candidate, "HEAD"));
      if (head?.isFile() || head?.isSymbolicLink()) {
        const objects = await this.#entry(join(candidate, "objects"));
        const refs = await this.#entry(join(candidate, "refs"));
        const directory = async (
          named: string,
          facts: BigIntStats | undefined,
        ): Promise<boolean> => {
          if (facts?.isDirectory()) return true;
          if (!facts?.isSymbolicLink()) return false;
          const physical = await this.refs.physical.io(() => realpath(named));
          const actual = await this.#entry(physical);
          return actual?.isDirectory() === true;
        };
        if (
          (await directory(join(candidate, "objects"), objects)) &&
          (await directory(join(candidate, "refs"), refs))
        ) {
          gitDirAbsolute = candidate;
          break;
        }
      }
      const parent = dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
    let layout: GitSourceLayout | GitFsLayout;
    const version = (facts: Facts): GitInputVersion => ({
      dev: String(facts.dev),
      ino: String(facts.ino),
      size: String(facts.size),
      mtimeNs: String(facts.mtimeNs),
      ctimeNs: String(facts.ctimeNs),
      mode: String(facts.mode),
      uid: String(facts.uid),
      nlink: String(facts.nlink),
    });
    const entries = [...this.#entries].map(([path, data]) =>
      Object.freeze({
        path,
        present: data.facts !== undefined,
        ...(data.facts === undefined ? {} : { version: Object.freeze(version(data.facts)) }),
        ...(data.target === undefined
          ? {}
          : {
              linkSHA256: createHash("sha256").update(data.target).digest("hex"),
            }),
      }),
    );
    if (gitDirAbsolute === undefined) {
      const proof: GitSourceLayoutProof = Object.freeze({
        kind: "git-source-layout",
        sourceRoot,
        originalCwd: context.originalCwd,
        mode: "non-git",
        entries: Object.freeze(entries),
        files: Object.freeze([]),
        resourcesClosed: true,
        headVersionConfirmed: false,
        inputGraphComplete: false,
        privateViewReady: false,
      });
      layout = Object.freeze({
        mode: "fs",
        sourceRoot,
        reason: "non-git",
        proof,
        assert: () => this.assert(),
      });
    } else {
      const gitDir = await this.#directory(gitDirAbsolute);
      if (worktreeRoot !== null) await this.#owner(worktreeRoot);
      await this.#owner(gitDir);
      const commondir = await this.#text(join(gitDir, "commondir"), "commondir");
      const commonDir =
        commondir === undefined
          ? gitDir
          : await this.#directory(await this.#target(gitDir, commondir.replace(/[\r\n]+$/u, "")));
      const relativePrefix =
        worktreeRoot === null ? "" : relative(worktreeRoot, sourceRoot).split(sep).join("/");
      const prefix = relativePrefix === "" ? "" : relativePrefix + "/";
      if (prefix === ".." || prefix.startsWith("../"))
        throw new Error("原worktree候选/prefix范围不一致");
      const proof: GitSourceLayoutProof = Object.freeze({
        kind: "git-source-layout",
        sourceRoot,
        originalCwd: context.originalCwd,
        mode: "git-candidate",
        gitDirAbsolute,
        gitDirPhysical: gitDir,
        commonDir,
        worktreeRoot,
        prefix,
        entries: Object.freeze(
          [...this.#entries].map(([path, data]) =>
            Object.freeze({
              path,
              present: data.facts !== undefined,
              ...(data.facts === undefined ? {} : { version: Object.freeze(version(data.facts)) }),
              ...(data.target === undefined
                ? {}
                : {
                    linkSHA256: createHash("sha256").update(data.target).digest("hex"),
                  }),
            }),
          ),
        ),
        files: Object.freeze(
          [...this.#files].map(([path, data]) =>
            Object.freeze({
              purpose: data.purpose,
              path,
              bytes: data.bytes.length,
              sha256: data.sha256,
            }),
          ),
        ),
        resourcesClosed: true,
        headVersionConfirmed: false,
        inputGraphComplete: false,
        privateViewReady: false,
      });
      layout = Object.freeze({
        mode: "git-candidate",
        sourceRoot,
        originalCwd: context.originalCwd,
        gitDir,
        gitDirAbsolute,
        commonDir,
        worktreeRoot,
        prefix,
        headPath: join(gitDir, "HEAD"),
        indexPath: join(gitDir, "index"),
        proof,
        assert: () => this.assert(),
      });
    }
    await this.check();
    this.refs.metadata(Buffer.byteLength(JSON.stringify(layout.proof)));
    await this.refs.record(layout.proof);
    this.#issued = layout;
    return layout;
  }
}
