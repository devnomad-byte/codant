import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import type { GitExecutionSemantics, GitRepositoryContext } from "./hunt-git-context.js";
import type { GitObjectInputs, GitStageInput } from "./hunt-git-objects-types.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { HuntGit } from "./hunt-git.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import { contains } from "./read-boundary.js";

type Facts = SnapshotEntry["facts"];
export type GitSelectionPath = Readonly<{
  entry: GitSelectionEntry;
  repositoryPath: string;
  rawPath: string;
  stage?: GitStageInput;
  tracked: boolean;
  trackedParent: boolean;
  gitlink: boolean;
}>;
export type GitWorkingPath = Readonly<{
  entry: WorkingBaselineEntry;
  repositoryPath: string;
  rawPath: string;
  stage?: GitStageInput;
}>;
type Candidate = { stages: GitStageInput[]; parent: boolean };
type NamesRefs = {
  physical: HuntSnapshotIO;
  entries: Map<string, SnapshotEntry>;
  guard: () => void;
  sourceRoot: () => string;
  logicalRoot: () => string;
  requestedPath?: () => string | undefined;
  boundary: (path: string) => Promise<void>;
  same: (a: Facts, b: Facts) => boolean;
  facts: (facts: BigIntStats) => Facts;
  metadata: (bytes: number) => void;
  assertSelection: (entry: GitSelectionEntry) => void;
  assertBaseline: (cap: GitWorkingBaseline) => void;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
};

/** Native spelling is a candidate only; same original no-follow entity/version issues every binding. */
export class HuntSnapshotNames {
  #git: HuntGit | undefined;
  #context: GitRepositoryContext | undefined;
  #objects: GitObjectInputs | undefined;
  #semantics: GitExecutionSemantics | undefined;
  #baseline: GitWorkingBaseline | undefined;
  readonly #stages = new Map<string, Map<string, Candidate>>();
  readonly #selected = new Map<string, GitSelectionEntry>();
  readonly #bindings = new Map<string, GitSelectionPath>();
  readonly #native = new Map<string, GitSelectionPath>();
  readonly #working = new Map<WorkingBaselineEntry, GitWorkingPath>();
  readonly #workingEntries = new Map<string, WorkingBaselineEntry>();
  readonly #issued = new Set<GitWorkingPath>();
  readonly #names = new Map<Set<string>, Map<string, string[]>>();
  readonly #aliases = new Map<string, { rawPath: string; facts: Facts }>();
  readonly #negative = new Map<
    string,
    { parent: string; facts: Facts; code: "ENOENT" | "ENOTDIR" }
  >();
  constructor(private readonly refs: NamesRefs) {}

  #retain<T>(operation: () => Promise<T>): Promise<T> {
    this.refs.guard();
    this.refs.beginRetain();
    const original = Promise.resolve().then(operation);
    this.refs.holdRetain(original);
    return original;
  }
  #current(): void {
    this.refs.guard();
    if (this.#context === undefined) {
      if (this.#baseline === undefined)
        throw new Error("原FS名字绑定缺同Snapshot完整baseline issuer");
      this.#baseline.assertCurrent();
      this.#git?.assertSource();
      return;
    }
    if (this.#git === undefined || this.#objects === undefined || this.#semantics === undefined)
      throw new Error("原名字绑定缺同Git实际context/objects/semantics");
    this.#git.assertContextCurrent(this.#context);
    this.#git.assertObjectInputs(this.#objects);
    this.#git.assertExecutionSemantics(this.#semantics);
  }
  #key(value: string): string {
    // Normalization narrows candidates; it never authorizes a path or asserts two names are aliases.
    const candidate = this.#semantics?.precomposeUnicode === true ? value.normalize("NFC") : value;
    // Git sane-ctype folds only ASCII bytes; the original relative name and permission scope stay unchanged.
    return this.#semantics?.ignoreCase === true
      ? candidate.replace(/[A-Z]/gu, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32))
      : candidate;
  }
  #path(value: string, rootAllowed = false): void {
    const hostRoot = resolve("."),
      hostProjection = relative(hostRoot, resolve(hostRoot, ...value.split("/")))
        .split(sep)
        .join("/");
    if (
      (value === "" && !rootAllowed) ||
      isAbsolute(value) ||
      hostProjection !== value ||
      Buffer.byteLength(value) > 4096 ||
      value.includes("\0") ||
      (value !== "" &&
        value
          .split("/")
          .some((part) => part === "" || part === "." || part === ".." || part.includes(sep)))
    )
      throw new Error("原native名字不在固定UTF8相对路径范围");
  }
  #bindOwner(git: HuntGit, context: GitRepositoryContext, objects: GitObjectInputs): void {
    this.refs.guard();
    git.assertContextCurrent(context);
    git.assertObjectInputs(objects);
    if (
      objects.context !== context ||
      context.worktree.root === null ||
      context.layout.sourceRoot !== this.refs.sourceRoot()
    )
      throw new Error("原名字绑定缺同Snapshot/source/context能力");
    if (this.#git !== undefined) {
      if (this.#git !== git || this.#context !== context || this.#objects !== objects)
        throw new Error("原名字绑定不能换owner");
      this.#current();
      return;
    }
    const semantics = git.describeExecutionSemantics();
    git.assertExecutionSemantics(semantics);
    if (semantics.context !== context) throw new Error("原名字绑定语义不是同context");
    this.#git = git;
    this.#context = context;
    this.#objects = objects;
    this.#semantics = semantics;
    for (const stage of objects.stages) {
      this.#current();
      this.#path(stage.path);
      const parts = stage.path.split("/");
      for (let end = 0; end <= parts.length; end++) {
        const prefix = parts.slice(0, end).join("/");
        const key = this.#key(prefix);
        let paths = this.#stages.get(key);
        if (paths === undefined) {
          paths = new Map();
          this.#stages.set(key, paths);
        }
        let candidate = paths.get(prefix);
        if (candidate === undefined) {
          this.refs.metadata(Buffer.byteLength(prefix) + 32);
          candidate = { stages: [], parent: false };
          paths.set(prefix, candidate);
        }
        if (end === parts.length) candidate.stages.push(stage);
        else candidate.parent = true;
      }
    }
  }
  #roots(): readonly string[] {
    return [...new Set([this.refs.sourceRoot(), resolve(this.refs.logicalRoot())])];
  }
  async #checkRoot(): Promise<void> {
    this.#current();
    const root = this.refs.sourceRoot(),
      original = this.refs.entries.get(root);
    if (original === undefined) throw new Error("原名字绑定缺实际根实体");
    await this.refs.boundary(root);
    const actual = await this.refs.physical.io(() => lstat(root, { bigint: true }));
    if (!actual.isDirectory() || actual.isSymbolicLink() || !this.refs.same(original.facts, actual))
      throw new Error("原名字绑定根版本变化");
    for (const alias of this.#roots()) {
      this.#current();
      const canonical = await this.refs.physical.io(() => realpath(alias));
      if (filesystemPathKey(canonical) !== filesystemPathKey(root))
        throw new Error("原已授权根alias实体变化");
    }
  }
  #entityKey(facts: Facts): string {
    return [
      facts.dev,
      facts.ino,
      facts.size,
      facts.mtimeNs,
      facts.ctimeNs,
      facts.mode,
      facts.uid,
      facts.nlink,
    ]
      .map(String)
      .join(":");
  }
  #directory(path: string, names: Set<string>): Map<string, string[]> {
    let keys = this.#names.get(names);
    if (keys !== undefined) return keys;
    keys = new Map();
    for (const name of names) {
      this.#current();
      const entry = this.refs.entries.get(join(path, name));
      if (entry === undefined) continue;
      const key = this.#entityKey(entry.facts);
      this.refs.metadata(Buffer.byteLength(key) + 16);
      const values = keys.get(key) ?? [];
      values.push(name);
      keys.set(key, values);
    }
    this.#names.set(names, keys);
    return keys;
  }
  async #probe(path: string): Promise<BigIntStats | { code: "ENOENT" | "ENOTDIR" }> {
    this.#current();
    return this.refs.physical.io(async () => {
      try {
        return await lstat(path, { bigint: true });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "ENOENT" && error.code !== "ENOTDIR")
        )
          throw error;
        const code: "ENOENT" | "ENOTDIR" = error.code;
        return { code };
      }
    });
  }
  async #resolve(nativePath: string): Promise<string | undefined> {
    this.#current();
    this.#path(nativePath, true);
    const repo = this.#context?.worktree.root ?? this.refs.sourceRoot();
    const absolute = resolve(repo, ...nativePath.split("/"));
    const root = this.#roots()
      .filter((candidate) => contains(candidate, absolute, true))
      .sort((a, b) => b.length - a.length)[0];
    if (root === undefined) {
      const prefix = relative(repo, this.refs.sourceRoot()).split(sep).join("/");
      if (
        this.#key(nativePath) === this.#key(prefix) ||
        this.#key(nativePath).startsWith(this.#key(prefix) + "/")
      )
        throw new Error("原native根别名缺已有精确read-scope，不新增外部授权");
      return undefined;
    }
    const requested = this.refs.requestedPath?.();
    if (requested !== undefined) {
      const target = resolve(this.refs.sourceRoot(), ...requested.split("/"));
      if (!contains(absolute, target, true)) return undefined;
      await this.#checkRoot();
      const original = this.refs.entries.get(absolute);
      if (original === undefined) return undefined;
      await this.refs.boundary(absolute);
      const actual = await this.refs.physical.io(() => lstat(absolute, { bigint: true }));
      if (!this.refs.same(original.facts, actual))
        throw new Error("单文件原精确名字实体/版本变化，未探测同级别名。");
      return absolute;
    }
    await this.#checkRoot();
    let rawParent = this.refs.sourceRoot(),
      aliasParent = root;
    const parts = relative(root, absolute).split(sep).filter(Boolean);
    if (parts.length === 0) return rawParent;
    for (let index = 0; index < parts.length; index++) {
      this.#current();
      const parent = this.refs.entries.get(rawParent);
      if (parent === undefined) throw new Error("原native名字依赖未捕获/opaque祖先");
      await this.refs.boundary(rawParent);
      const current = await this.refs.physical.io(() => lstat(rawParent, { bigint: true }));
      if (!this.refs.same(parent.facts, current) || current.isSymbolicLink())
        throw new Error("原native名字祖先实体/版本变化");
      if (current.isDirectory() && parent.names === undefined)
        throw new Error("原native名字依赖未扫描/排除目录，不能签不存在");
      const part = parts[index];
      if (part === undefined) throw new Error("原native名字缺实际原组件");
      const alias = join(aliasParent, part);
      if (!contains(root, alias, false)) throw new Error("原native别名探测超已有根授权");
      const actual = await this.#probe(alias);
      if ("code" in actual) {
        if (this.#negative.size >= 100_000) throw new RangeError("原native负事实超10万预算");
        this.refs.metadata(Buffer.byteLength(alias) + 64);
        this.#negative.set(alias, {
          parent: rawParent,
          facts: parent.facts,
          code: actual.code,
        });
        return undefined;
      }
      if (!current.isDirectory() || parent.names === undefined)
        throw new Error("原native名字依赖未扫描/排除目录，不能签不存在");
      const candidates =
        this.#directory(rawParent, parent.names).get(this.#entityKey(actual)) ?? [];
      const matches = candidates
        .map((name) => join(rawParent, name))
        .filter((path) => {
          const entry = this.refs.entries.get(path);
          return entry !== undefined && this.refs.same(entry.facts, actual);
        });
      if (matches.length !== 1)
        throw new Error("原native名字与已捕raw实体未一对一闭合，或目标未选/opaque");
      const rawPath = matches[0];
      if (rawPath === undefined) throw new Error("原native名字与已捕raw实体未闭合");
      const previous = this.#aliases.get(alias);
      if (previous === undefined) this.refs.metadata(Buffer.byteLength(alias) + 32);
      if (
        previous !== undefined &&
        (previous.rawPath !== rawPath || !this.refs.same(previous.facts, actual))
      )
        throw new Error("原native别名实体绑定变化");
      this.#aliases.set(alias, { rawPath, facts: this.refs.facts(actual) });
      if (index + 1 < parts.length && actual.isSymbolicLink())
        throw new Error("原native中间链接须先由真实链接解析器展开");
      rawParent = rawPath;
      aliasParent = alias;
    }
    return rawParent;
  }
  bindSelection(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    entry: GitSelectionEntry,
  ): Promise<GitSelectionPath> {
    this.#bindOwner(git, context, objects);
    this.refs.assertSelection(entry);
    const saved = this.#bindings.get(entry.path);
    if (saved !== undefined) return Promise.resolve(saved);
    return this.#retain(async () => {
      this.#current();
      this.refs.assertSelection(entry);
      const candidates = this.#stages.get(this.#key(entry.repositoryPath));
      if (
        this.refs.requestedPath?.() !== undefined &&
        [...(candidates?.keys() ?? [])].some((path) => path !== entry.repositoryPath)
      )
        throw new Error("单文件 native 名字存在未确认的大小写/Unicode别名，请扩大查询范围。");
      const matched: { path: string; candidate: Candidate }[] = [];
      const ordered: [string, Candidate][] = [];
      const exact = candidates?.get(entry.repositoryPath);
      if (exact !== undefined) ordered.push([entry.repositoryPath, exact]);
      for (const [path, candidate] of candidates ?? [])
        if (path !== entry.repositoryPath) ordered.push([path, candidate]);
      for (const [path, candidate] of ordered)
        if ((await this.#resolve(path)) === entry.path) matched.push({ path, candidate });
      if (matched.length > 1) throw new Error("两个native index名字绑定同raw实体，拒歧义");
      const match = matched[0],
        stages = match?.candidate.stages ?? [];
      const stage = [0, 2, 1, 3]
        .map((value) => stages.find((item) => item.stage === value))
        .find((item) => item !== undefined);
      const cap: GitSelectionPath = Object.freeze({
        entry,
        repositoryPath: match?.path ?? entry.repositoryPath,
        rawPath: entry.repositoryPath,
        ...(stage === undefined ? {} : { stage }),
        tracked: stages.length !== 0,
        trackedParent: match?.candidate.parent ?? false,
        gitlink: stages.some((item) => item.mode === "160000"),
      });
      this.#selected.set(entry.path, entry);
      this.#bindings.set(entry.path, cap);
      this.#native.set(cap.repositoryPath, cap);
      return cap;
    });
  }
  ignoreDirectory(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    path: string,
  ): string {
    this.#bindOwner(git, context, objects);
    this.#path(path, true);
    const repositoryRoot = context.worktree.root;
    if (repositoryRoot === null) throw new Error("原Git名字绑定缺实际worktree根");
    const absolute = resolve(repositoryRoot, ...path.split("/"));
    const binding = this.#bindings.get(absolute);
    if (binding !== undefined) {
      this.refs.assertSelection(binding.entry);
      if (binding.entry.kind !== "directory") throw new Error("原ignore父目录不是已签directory");
      return binding.repositoryPath;
    }
    const candidates = this.#stages.get(this.#key(path));
    if (candidates !== undefined && [...candidates.keys()].some((value) => value !== path))
      throw new Error("原ancestor ignore native spelling缺已有精确目录别名证明/read-scope");
    return path;
  }

  resolveNative(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    path: string,
    selection?: GitWorkingSelection,
  ): Promise<GitSelectionPath | undefined> {
    this.#bindOwner(git, context, objects);
    this.#path(path);
    const stage = this.#stages.get(this.#key(path))?.get(path);
    if (stage === undefined || stage.stages.length === 0) {
      if (selection === undefined) throw new Error("原native path缺实际index或other row issuer");
      git.assertWorkingSelection(selection);
      if (
        selection.context !== context ||
        selection.objects !== objects ||
        selection.nativePath(path) === undefined
      )
        throw new Error("原native other路径不是同固定child真实stdout记录");
    }
    const saved = this.#native.get(path);
    if (saved !== undefined) {
      this.refs.assertSelection(saved.entry);
      return Promise.resolve(saved);
    }
    return this.#retain(async () => {
      const raw = await this.#resolve(path);
      if (raw === undefined) return undefined;
      const entry = this.#selected.get(raw),
        prior = this.#bindings.get(raw);
      if (entry === undefined || prior === undefined)
        throw new Error("原native输出目标未有同选择entry issuer");
      this.refs.assertSelection(entry);
      const old = this.#native.get(path);
      if (old !== undefined && old.entry !== entry) throw new Error("原native输出名字冲突");
      if (prior.tracked && prior.repositoryPath !== path)
        throw new Error("原native输出与同tracked名字矛盾");
      const cap =
        prior.repositoryPath === path ? prior : Object.freeze({ ...prior, repositoryPath: path });
      this.#bindings.set(raw, cap);
      this.#native.set(path, cap);
      return cap;
    });
  }
  execution(
    baseline: GitWorkingBaseline,
    git: HuntGit,
    objects: GitObjectInputs | undefined,
    entry: WorkingBaselineEntry,
  ): Promise<GitWorkingPath> {
    if (objects === undefined) {
      git.assertSource();
      if (this.#context !== undefined || (this.#git !== undefined && this.#git !== git))
        throw new Error("原FS名字owner换源");
      this.#git = git;
    } else this.#bindOwner(git, objects.context, objects);
    if (this.#baseline === undefined) {
      this.refs.assertBaseline(baseline);
      this.#baseline = baseline;
      for (const item of baseline.entries) this.#workingEntries.set(item.path, item);
    }
    if (this.#baseline !== baseline || this.#workingEntries.get(entry.path) !== entry)
      throw new Error("原执行名字缺同baseline实际entry");
    baseline.assertCurrent();
    const saved = this.#working.get(entry);
    if (saved !== undefined) return Promise.resolve(saved);
    return this.#retain(async () => {
      this.#current();
      baseline.assertCurrent();
      const absolute =
        entry.path === "."
          ? baseline.sourceRoot
          : join(baseline.sourceRoot, ...entry.path.split("/"));
      const cap = this.#bindings.get(absolute);
      if (cap === undefined && this.#context !== undefined)
        throw new Error("原执行名字缺已闭合selection/native输出绑定");
      const repositoryPath = cap?.repositoryPath ?? (entry.path === "." ? "" : entry.path);
      const actual = await this.#resolve(repositoryPath);
      if (actual !== absolute) throw new Error("原执行名字实体/版本不再对应baseline");
      const value: GitWorkingPath = Object.freeze({
        entry,
        repositoryPath,
        rawPath: entry.path,
        ...(cap?.stage === undefined ? {} : { stage: cap.stage }),
      });
      this.#issued.add(value);
      this.#working.set(entry, value);
      return value;
    });
  }
  assertExecution(cap: GitWorkingPath): void {
    this.#current();
    this.#baseline?.assertCurrent();
    if (!this.#issued.has(cap) || this.#working.get(cap.entry) !== cap)
      throw new Error("执行名字不是同Snapshot实际发行能力");
  }
  resolveWorking(
    baseline: GitWorkingBaseline,
    path: string,
  ): Promise<WorkingBaselineEntry | undefined> {
    if (this.#baseline !== baseline) {
      this.refs.assertBaseline(baseline);
      if (this.#baseline !== undefined) throw new Error("原链接baseline换源");
      this.#baseline = baseline;
      for (const entry of baseline.entries) this.#workingEntries.set(entry.path, entry);
    }
    this.#path(path, true);
    baseline.assertCurrent();
    return this.#retain(async () => {
      this.#current();
      await this.#checkRoot();
      const context = this.#context;
      let prefix = "";
      if (context !== undefined) {
        const repositoryRoot = context.worktree.root;
        if (repositoryRoot === null) throw new Error("原Git名字绑定缺实际worktree根");
        prefix = relative(repositoryRoot, baseline.sourceRoot).split(sep).join("/");
      }
      const raw = await this.#resolve(prefix === "" ? path : prefix + "/" + path);
      if (raw === undefined) return undefined;
      const item = this.#workingEntries.get(
        relative(baseline.sourceRoot, raw).split(sep).join("/") || ".",
      );
      if (item === undefined) throw new Error("原link目标存在但未选/opaque，不签dangling");
      return item;
    });
  }
  absence(baseline: GitWorkingBaseline, path: string): Promise<void> {
    return this.#retain(async () => {
      if ((await this.resolveWorking(baseline, path)) !== undefined)
        throw new Error("原link目标实际存在，不能签dangling");
    });
  }
  aliases(baseline: GitWorkingBaseline): Promise<readonly string[]> {
    this.refs.assertBaseline(baseline);
    if (this.#baseline === undefined) {
      this.#baseline = baseline;
      for (const entry of baseline.entries) this.#workingEntries.set(entry.path, entry);
    }
    if (this.#baseline !== baseline) throw new Error("原已授权root aliases换baseline");
    return this.#retain(async () => {
      await this.#checkRoot();
      return Object.freeze([...this.#roots()]);
    });
  }
  check(): Promise<void> {
    if (this.#git === undefined && this.#baseline === undefined) return Promise.resolve();
    return this.#retain(async () => {
      await this.#checkRoot();
      for (const [path, binding] of this.#aliases) {
        this.#current();
        await this.refs.boundary(binding.rawPath);
        const original = this.refs.entries.get(binding.rawPath);
        const actual = await this.#probe(path);
        if (
          original === undefined ||
          "code" in actual ||
          !this.refs.same(binding.facts, actual) ||
          !this.refs.same(original.facts, actual)
        )
          throw new Error("原native别名实体/版本变化");
      }
      for (const [path, proof] of this.#negative) {
        this.#current();
        await this.refs.boundary(proof.parent);
        const current = await this.refs.physical.io(() => lstat(proof.parent, { bigint: true }));
        const actual = await this.#probe(path);
        if (
          !this.refs.same(proof.facts, current) ||
          !("code" in actual) ||
          actual.code !== proof.code
        )
          throw new Error("原native名字负事实变化");
      }
    });
  }
}
