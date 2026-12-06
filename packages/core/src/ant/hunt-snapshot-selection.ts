import { createHash } from "node:crypto";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { getSystemErrorMap } from "node:util";

import { filesystemPathKey } from "../platform.js";
import type { GitSelectionPath } from "./hunt-snapshot-names.js";
import type { GitInputVersion } from "./hunt-git-inputs.js";
import type { GitIgnoreAnswer } from "./hunt-git-ignore.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import { contains } from "./read-boundary.js";

type Facts = SnapshotEntry["facts"];
export type GitSelectionEntry = Readonly<{
  path: string;
  repositoryPath: string;
  kind: "file" | "directory" | "symlink" | "other";
  version: GitInputVersion;
  assert: () => void;
}>;
export type GitSelectionProof = Readonly<{
  entries: number;
  names: number;
  directories: number;
  ignored: number;
  opaque: number;
  namesSHA256: string;
}>;

type StagePath = Readonly<{ path: string; mode: string }>;
type SelectionRefs = {
  physical: HuntSnapshotIO;
  limits?: Readonly<{ entries: number; pathBytes: number }>;
  entries: Map<string, SnapshotEntry>;
  keys: Set<string>;
  guard: () => void;
  metadata: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  same: (before: Facts, after: Facts) => boolean;
  boundary: (path: string) => Promise<void>;
  sourceRoot: () => string;
  managedRoot: () => string;
  protectedPath?: (path: string) => string | undefined;
  requestedPath?: () => string | undefined;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
  recordExcluded: (path: string, reason: string) => Promise<void>;
};
export type GitSelectionPlan = Readonly<{
  repositoryRoot: string;
  assert: () => void;
  stages: readonly StagePath[];
  bindPath: (entry: GitSelectionEntry) => Promise<GitSelectionPath>;
  initialExcluded: boolean;
  prepareIgnore: (repositoryDirectory: string, participates: boolean) => Promise<void>;
  mapKind: (entry: GitSelectionEntry) => Promise<void>;
  nestedRepository: (entry: GitSelectionEntry) => Promise<boolean>;
  query: (paths: readonly string[]) => Promise<readonly GitIgnoreAnswer[]>;
}>;

/** Names and no-follow kinds use the original Snapshot Dir/FD ownership; WIP bytes are captured later. */
export class HuntSnapshotSelection {
  readonly #registered = new Set<GitSelectionEntry>();
  readonly #selected = new Map<string, GitSelectionEntry>();
  readonly #tracked = new Set<string>();
  readonly #parents = new Set<string>();
  readonly #gitlinks = new Set<string>();
  readonly #opaquePaths = new Set<string>();
  readonly #namesHash = createHash("sha256");
  readonly #requestedAbsent = new Set<string>();
  readonly #nativeErrors = getSystemErrorMap();
  #capture: Promise<readonly GitSelectionEntry[]> | undefined;
  #rootCapture: Promise<GitSelectionEntry> | undefined;
  #visited = 0;
  #names = 0;
  #directories = 0;
  #ignored = 0;
  #opaque = 0;

  constructor(private readonly refs: SelectionRefs) {}

  get provenance(): Readonly<{
    entries: number;
    names: number;
    directories: number;
    ignored: number;
    opaque: number;
    namesSHA256: string;
  }> {
    return {
      entries: this.#visited,
      names: this.#names,
      directories: this.#directories,
      ignored: this.#ignored,
      opaque: this.#opaque,
      namesSHA256: this.#namesHash.copy().digest("hex"),
    };
  }

  get opaquePaths(): readonly string[] {
    return Object.freeze([...this.#opaquePaths]);
  }

  assertIssued(entry: GitSelectionEntry): void {
    this.refs.guard();
    if (!this.#registered.has(entry)) throw new Error("选择名字并非同原Snapshot实际登记capability");
    entry.assert();
  }

  async #node(path: string, repositoryRoot: string): Promise<GitSelectionEntry> {
    this.refs.guard();
    if (this.refs.protectedPath?.(path) !== undefined)
      throw new Error("原宿主数据根不能成为差异选择root。");
    if (
      ++this.#visited > (this.refs.limits?.entries ?? 100_000) ||
      Buffer.byteLength(path) > (this.refs.limits?.pathBytes ?? 4096)
    )
      throw new RangeError(
        this.refs.limits?.entries === 10_000
          ? "只读差异来源扫描超过1万条目或4KiB路径预算，未比较。"
          : "原选择扫描超过10万条目或4KiB路径预算",
      );
    const key = filesystemPathKey(path);
    if (this.refs.keys.has(key)) throw new Error("原选择名字重复或大小写别名");
    this.refs.keys.add(key);
    this.refs.metadata(Buffer.byteLength(path));
    await this.refs.boundary(path);
    const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    const original: SnapshotEntry = { facts: this.refs.facts(facts) };
    this.refs.entries.set(path, original);
    const kind = facts.isSymbolicLink()
      ? "symlink"
      : facts.isDirectory()
        ? "directory"
        : facts.isFile()
          ? "file"
          : "other";
    if (kind === "directory") {
      if (filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !== key)
        throw new Error("原选择目录真实边界变化");
    } else if (kind === "symlink") {
      original.target = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" }));
      if (original.target.length > 4096) throw new RangeError("原选择link文本超过4KiB");
      this.refs.metadata(original.target.length);
    }
    if (
      !this.refs.same(
        original.facts,
        await this.refs.physical.io(() => lstat(path, { bigint: true })),
      )
    )
      throw new Error("原选择名字或link读取期间版本变化");
    const repositoryPath = relative(repositoryRoot, path).split(sep).join("/");
    if (
      repositoryPath !== "" &&
      (repositoryPath.split("/").some((part) => part === "" || part === "." || part === "..") ||
        !contains(repositoryRoot, path, false))
    )
      throw new Error("原选择cap越过实际repositoryRoot");
    const version: GitInputVersion = Object.freeze({
      dev: String(facts.dev),
      ino: String(facts.ino),
      size: String(facts.size),
      mtimeNs: String(facts.mtimeNs),
      ctimeNs: String(facts.ctimeNs),
      mode: String(facts.mode),
      uid: String(facts.uid),
      nlink: String(facts.nlink),
    });
    const targetSHA256 =
      original.target === undefined
        ? null
        : createHash("sha256").update(original.target).digest("hex");
    const entry: GitSelectionEntry = Object.freeze({
      path,
      repositoryPath,
      kind,
      version,
      assert: () => {
        this.refs.guard();
        if (
          this.refs.entries.get(path) !== original ||
          (original.target !== undefined &&
            createHash("sha256").update(original.target).digest("hex") !== targetSHA256)
        )
          throw new Error("原选择cap对应facts或link RAM发生变化");
      },
    });
    this.#registered.add(entry);
    return entry;
  }

  async #directory(
    entry: GitSelectionEntry,
    repositoryRoot: string,
  ): Promise<readonly GitSelectionEntry[]> {
    this.assertIssued(entry);
    const original = this.refs.entries.get(entry.path);
    if (entry.kind !== "directory" || original === undefined || original.names !== undefined)
      throw new Error("原选择目录必须为首次no-follow目录cap");
    original.names = new Set<string>();
    this.#directories++;
    const held = await this.refs.physical.acquire(
      () =>
        opendir(entry.path, {
          encoding: "buffer" as BufferEncoding,
          bufferSize: 1,
          recursive: false,
        }),
      { path: entry.path, phase: "opendir" },
    );
    const children: GitSelectionEntry[] = [];
    let failure: unknown;
    try {
      for (;;) {
        await this.refs.boundary(join(entry.path, ".entry"));
        const item = await this.refs.physical.io(() => (held.handle as Dir).read());
        if (item === null) break;
        const raw = this.refs.physical.directoryNameBytes(item);
        if (raw === undefined || !Buffer.from(raw.toString("utf8")).equals(raw))
          throw new Error("原选择目录名字不能无损表达为UTF8");
        const name = raw.toString("utf8");
        if (
          name === "" ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes(sep) ||
          name.includes("\0") ||
          original.names.has(name)
        )
          throw new Error("原选择名字穿越或重复");
        if (++this.#names > (this.refs.limits?.entries ?? 100_000))
          throw new RangeError(
            this.refs.limits?.entries === 10_000
              ? "只读差异来源目录名字超过1万预算，未比较。"
              : "原选择目录名字超过10万预算",
          );
        this.refs.metadata(raw.length);
        original.names.add(name);
        const path = join(entry.path, name);
        this.#namesHash.update(Buffer.from(path));
        this.#namesHash.update(Buffer.from([0]));
        if (
          this.refs.protectedPath?.(path) !== undefined ||
          contains(this.refs.managedRoot(), path, true) ||
          filesystemPathKey(name) === filesystemPathKey(".git")
        ) {
          await this.refs.recordExcluded(
            path,
            this.refs.protectedPath?.(path) ?? "managed-artifact-or-git-metadata",
          );
        } else children.push(await this.#node(path, repositoryRoot));
      }
      if (
        !this.refs.same(
          original.facts,
          await this.refs.physical.io(() => lstat(entry.path, { bigint: true })),
        )
      )
        throw new Error("原选择目录集合读取期间版本变化");
      return children;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "原选择Dir扫描及首次close未确认",
        );
      }
    }
  }

  async #bind(entry: GitSelectionEntry, plan: GitSelectionPlan): Promise<void> {
    plan.assert();
    const path = await plan.bindPath(entry);
    if (path.entry !== entry) throw new Error("原选择名字绑定缺同entry身份");
    const key = filesystemPathKey(entry.path);
    if (path.tracked) this.#tracked.add(key);
    if (path.trackedParent) this.#parents.add(key);
    if (path.gitlink) this.#gitlinks.add(key);
  }

  async #walk(entry: GitSelectionEntry, excluded: boolean, plan: GitSelectionPlan): Promise<void> {
    plan.assert();
    this.assertIssued(entry);
    await this.#bind(entry, plan);
    this.#selected.set(entry.repositoryPath, entry);
    if (entry.kind !== "directory") return;
    const key = filesystemPathKey(entry.path);
    const trackedChildren = this.#parents.has(key);
    if (this.#gitlinks.has(key)) {
      this.#opaque++;
      this.#opaquePaths.add(entry.repositoryPath);
      await this.refs.recordExcluded(entry.path, "gitlink-opaque");
      return;
    }
    if (excluded && !trackedChildren) return;
    const children = await this.#directory(entry, plan.repositoryRoot);
    const names = this.refs.entries.get(entry.path)?.names;
    if (
      entry.repositoryPath !== "" &&
      names !== undefined &&
      [...names].some((name) => filesystemPathKey(name) === filesystemPathKey(".git")) &&
      (await plan.nestedRepository(entry))
    ) {
      this.#opaque++;
      this.#opaquePaths.add(entry.repositoryPath);
      await this.refs.recordExcluded(entry.path, "nested-repository-opaque");
      if (!trackedChildren) return;
      excluded = true;
    }
    await plan.prepareIgnore(entry.repositoryPath, !excluded);
    const candidates: GitSelectionEntry[] = [];
    for (const child of children) {
      this.assertIssued(child);
      await this.#bind(child, plan);
      const tracked =
        this.#tracked.has(filesystemPathKey(child.path)) ||
        this.#parents.has(filesystemPathKey(child.path));
      if (excluded) {
        if (tracked) await this.#walk(child, true, plan);
        else {
          this.#ignored++;
          await this.refs.recordExcluded(child.path, "ignored-parent");
        }
      } else if (child.kind === "directory") {
        await plan.mapKind(child);
        candidates.push(child);
      } else if (tracked) await this.#walk(child, false, plan);
      else candidates.push(child);
    }
    for (let begin = 0; begin < candidates.length; begin += 1024) {
      this.refs.guard();
      plan.assert();
      const batch = candidates.slice(begin, begin + 1024);
      const answers = await plan.query(batch.map((child) => child.repositoryPath));
      if (answers.length !== batch.length) throw new Error("原选择native回答与同批cap数量矛盾");
      for (let index = 0; index < batch.length; index++) {
        const child = batch[index],
          answer = answers[index];
        if (child === undefined || answer === undefined || child.repositoryPath !== answer.path)
          throw new Error("原选择native回答并非同序cap名字");
        const tracked =
          this.#tracked.has(filesystemPathKey(child.path)) ||
          this.#parents.has(filesystemPathKey(child.path));
        if (answer.ignored && !tracked) {
          this.#ignored++;
          await this.refs.recordExcluded(child.path, "git-ignore");
        } else {
          if (child.kind !== "directory") await plan.mapKind(child);
          await this.#walk(child, answer.ignored, plan);
        }
      }
    }
  }

  #nativeAbsent(error: unknown, path: string): boolean {
    return (
      error instanceof Error &&
      "errno" in error &&
      typeof error.errno === "number" &&
      Number.isInteger(error.errno) &&
      error.errno < 0 &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR") &&
      this.#nativeErrors.get(error.errno)?.[0] === error.code &&
      "syscall" in error &&
      error.syscall === "lstat" &&
      "path" in error &&
      error.path === path
    );
  }

  async #requested(entry: GitSelectionEntry, path: string, plan: GitSelectionPlan): Promise<void> {
    let parent = entry,
      excluded = plan.initialExcluded;
    await this.#bind(parent, plan);
    this.#selected.set(parent.repositoryPath, parent);
    const parts = path.split("/");
    for (let index = 0; index < parts.length; index++) {
      plan.assert();
      this.assertIssued(parent);
      if (parent.kind !== "directory")
        throw new Error("单文件来源中间组件不是目录；未跟随链接或扩大扫描。");
      if (
        this.#gitlinks.has(filesystemPathKey(parent.path)) ||
        (parent.path !== this.refs.sourceRoot() && (await plan.nestedRepository(parent)))
      ) {
        this.#opaque++;
        this.#opaquePaths.add(parent.repositoryPath);
        await this.refs.recordExcluded(parent.path, "single-file-opaque-repository");
        return;
      }
      await plan.prepareIgnore(parent.repositoryPath, !excluded);
      const name = parts[index];
      if (name === undefined || name === "" || name === "." || name === "..")
        throw new Error("单文件来源缺原始相对名字组件。");
      const next = join(parent.path, name);
      if (
        this.refs.protectedPath?.(next) !== undefined ||
        contains(this.refs.managedRoot(), next, true) ||
        filesystemPathKey(name) === filesystemPathKey(".git")
      ) {
        await this.refs.recordExcluded(
          next,
          this.refs.protectedPath?.(next) ?? "managed-or-git-metadata",
        );
        return;
      }
      let child: GitSelectionEntry;
      try {
        child = await this.#node(next, plan.repositoryRoot);
      } catch (error) {
        if (!this.#nativeAbsent(error, next)) throw error;
        this.#requestedAbsent.add(next);
        this.#namesHash.update(Buffer.from(next));
        this.#namesHash.update(Buffer.from([0, 0]));
        return;
      }
      this.#names++;
      this.#namesHash.update(Buffer.from(next));
      this.#namesHash.update(Buffer.from([0, 1]));
      await this.#bind(child, plan);
      const tracked =
        this.#tracked.has(filesystemPathKey(child.path)) ||
        this.#parents.has(filesystemPathKey(child.path));
      const answers = excluded ? undefined : await plan.query([child.repositoryPath]);
      const answer = answers?.[0];
      if (!excluded && (answers?.length !== 1 || answer?.path !== child.repositoryPath))
        throw new Error("单文件 native ignore 回答缺同原名字顺序。");
      excluded ||= answer?.ignored === true;
      if (excluded && !tracked) {
        this.#ignored++;
        await this.refs.recordExcluded(child.path, "single-file-git-ignore");
        return;
      }
      await plan.mapKind(child);
      this.#selected.set(child.repositoryPath, child);
      if (index + 1 === parts.length && child.kind === "directory") {
        if (
          !this.#gitlinks.has(filesystemPathKey(child.path)) &&
          !(await plan.nestedRepository(child))
        )
          throw new Error("单文件查询指向普通目录，请明确文件路径或查询完整现场。");
        this.#opaque++;
        this.#opaquePaths.add(child.repositoryPath);
        await this.refs.recordExcluded(child.path, "single-file-opaque-repository");
      }
      parent = child;
    }
  }

  async checkRequestedPath(): Promise<void> {
    for (const path of this.#requestedAbsent) {
      this.refs.guard();
      await this.refs.boundary(path);
      try {
        await this.refs.physical.io(() => lstat(path, { bigint: true }));
      } catch (error) {
        if (this.#nativeAbsent(error, path)) continue;
        throw error;
      }
      throw new Error("单文件来源原始缺失事实已变化，未签干净结果。");
    }
  }

  prepareRoot(repositoryRoot: string): Promise<GitSelectionEntry> {
    this.refs.guard();
    if (this.#rootCapture !== undefined) return this.#rootCapture;
    this.refs.beginRetain();
    const original = this.#node(this.refs.sourceRoot(), repositoryRoot);
    this.#rootCapture = original;
    this.refs.holdRetain(original);
    return original;
  }

  capture(plan: GitSelectionPlan): Promise<readonly GitSelectionEntry[]> {
    this.refs.guard();
    if (this.#capture !== undefined) throw new Error("原选择扫描不得重派");
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      plan.assert();
      const root = this.refs.sourceRoot();
      if (!contains(plan.repositoryRoot, root, true))
        throw new Error("原选择sourceRoot不属实际repository");
      const entry = await this.prepareRoot(plan.repositoryRoot);
      await plan.mapKind(entry);
      const requested = this.refs.requestedPath?.();
      if (requested === undefined) await this.#walk(entry, plan.initialExcluded, plan);
      else await this.#requested(entry, requested, plan);
      return Object.freeze([...this.#selected.values()]);
    });
    this.#capture = original;
    this.refs.holdRetain(original);
    return original;
  }
}
