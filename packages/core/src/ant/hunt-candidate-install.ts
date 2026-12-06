import { createHash } from "node:crypto";
import { lstat, mkdir, open, opendir, readlink, realpath, rename, symlink } from "node:fs/promises";
import type { BigIntStats, Dir } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { filesystemPathKey, nativeExecutableBits, nativePublicationMode } from "../platform.js";
import { sameFileMetadata } from "./file-version.js";
import { gitStagePathText } from "./hunt-git-index.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import { HuntCandidatePublication } from "./hunt-candidate-publication.js";
import type {
  HuntPublicationInstallation,
  HuntPublicationParentChange,
} from "./hunt-candidate-publication.js";
type Facts = SnapshotEntry["facts"];
export type HuntCandidateInstallationInput = Pick<
  HuntMergeCandidate,
  "artifactId" | "ours" | "nodes" | "changedPaths" | "complete" | "status" | "check" | "pump"
>;
type InstallRefs = {
  purpose?: "predecessor";
  runtimeGuard?: () => void;
  physical: HuntSnapshotIO;
  guard: () => void;
  sourceRoot: string;
  sourceEntries: ReadonlyMap<string, SnapshotEntry>;
  assertCandidate: (cap: HuntCandidateInstallationInput) => void;
  parent: { root: HuntExecutionRoot; artifactRoot: string; guard: () => void } | null;
};
/** The approval and actual installer share the same original SourceFacts projection. */
export function huntPublicationFactsSHA256(entries: ReadonlyMap<string, SnapshotEntry>): string {
  const rows = [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, entry]) => [
      path,
      {
        facts: Object.fromEntries(
          Object.entries(entry.facts).map(([key, value]) => [key, String(value)]),
        ),
        names: entry.names === undefined ? null : [...entry.names].sort(),
        target: entry.target?.toString("base64") ?? null,
      },
    ]);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}
/** Original captured facts + exact parent ticket surround ordered writes; every displaced entity is retained. */
export class HuntCandidateInstaller {
  readonly #entries = new Map<string, SnapshotEntry>();
  #original: Promise<void> | undefined;
  #pending = false;
  #sequence = 0;
  #publication: HuntCandidatePublication | undefined;
  #installed: HuntCandidateInstallationInput | undefined;
  constructor(private readonly refs: InstallRefs) {
    for (const [path, entry] of refs.sourceEntries)
      this.#entries.set(path, {
        facts: entry.facts,
        ...(entry.names ? { names: new Set(entry.names) } : {}),
        ...(entry.target ? { target: Buffer.from(entry.target) } : {}),
      });
  }
  #guard(settled = false): void {
    if (settled) {
      if (this.refs.runtimeGuard === undefined)
        throw new Error("installed seed lacks original runtime guard");
      this.refs.runtimeGuard();
    } else {
      this.refs.guard();
      this.refs.parent?.guard();
    }
  }
  #io<T>(operation: () => Promise<T>, settled = false): Promise<T> {
    this.#guard(settled);
    return this.refs.physical.io(() => {
      this.#guard(settled);
      return operation();
    });
  }
  #same(a: Facts, b: Facts): boolean {
    return sameFileMetadata(a, b) && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;
  }
  #facts(s: BigIntStats): Facts {
    return Object.freeze({
      dev: s.dev,
      ino: s.ino,
      size: s.size,
      mtimeNs: s.mtimeNs,
      ctimeNs: s.ctimeNs,
      mode: s.mode,
      uid: s.uid,
      nlink: s.nlink,
    });
  }
  #path(raw: string): string {
    if (raw === ".") return this.refs.sourceRoot;
    gitStagePathText(Buffer.from(raw), false);
    return join(this.refs.sourceRoot, ...raw.split("/"));
  }
  async #names(path: string, settled = false): Promise<Set<string>> {
    this.#guard(settled);
    const held = await this.refs.physical.acquire(() =>
      opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1, recursive: false }),
    );
    let failure: unknown;
    const names = new Set<string>();
    try {
      for (;;) {
        const item = await this.#io(() => (held.handle as Dir).read(), settled);
        if (item === null) break;
        const raw = this.refs.physical.directoryNameBytes(item);
        if (raw === undefined || !Buffer.from(raw.toString("utf8")).equals(raw))
          throw new Error("parent交接目录缺原UTF8名字");
        const name = raw.toString("utf8");
        if (names.has(name) || names.size >= 100000) throw new Error("parent交接名字重复/超限");
        names.add(name);
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "parent交接Dir首次close未确认",
        );
      }
    }
    return names;
  }
  async #current(path: string, settled = false): Promise<void> {
    const expected = this.#entries.get(path);
    if (expected === undefined) throw new Error("parent交接缺同captured实际实体");
    const stat = await this.#io(() => lstat(path, { bigint: true }), settled);
    if (!this.#same(expected.facts, stat)) throw new Error("parent交接原8facts或合法写后事实变化");
    if (expected.names) {
      const names = await this.#names(path, settled);
      if (
        names.size !== expected.names.size ||
        [...names].some((name) => !expected.names?.has(name))
      )
        throw new Error("parent交接完整names发生外部变化");
    }
    if (
      expected.target &&
      !expected.target.equals(await this.#io(() => readlink(path, { encoding: "buffer" }), settled))
    )
      throw new Error("parent交接原link文本变化");
  }
  async #ancestors(path: string): Promise<void> {
    this.#guard();
    if (
      filesystemPathKey(await this.#io(() => realpath(this.refs.sourceRoot))) !==
      filesystemPathKey(this.refs.sourceRoot)
    )
      throw new Error("parent交接真实root变化");
    let parent = dirname(path);
    for (;;) {
      const entry = this.#entries.get(parent);
      if (entry?.names === undefined) throw new Error("parent交接祖先不是同原真实directory");
      await this.#current(parent);
      if (parent === this.refs.sourceRoot) break;
      const next = dirname(parent);
      if (next === parent) throw new Error("parent交接越过sourceRoot");
      parent = next;
    }
  }
  async #refreshParent(path: string, remove: boolean): Promise<void> {
    const parent = dirname(path),
      entry = this.#entries.get(parent),
      name = relative(parent, path);
    if (entry?.names === undefined || name.includes(sep) || !name)
      throw new Error("parent交接合法names更新缺原parent");
    const names = new Set(entry.names);
    if (remove) {
      if (!names.delete(name)) throw new Error("parent交接移出名字不在原集合");
    } else {
      if (names.has(name)) throw new Error("parent交接新增名字原已存在");
      names.add(name);
    }
    const stat = await this.#io(() => lstat(parent, { bigint: true }));
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      entry.facts.dev !== stat.dev ||
      entry.facts.ino !== stat.ino ||
      entry.facts.uid !== stat.uid ||
      entry.facts.mode !== stat.mode
    )
      throw new Error("parent合法names写后实体变化");
    const actual = await this.#names(parent);
    if (actual.size !== names.size || [...actual].some((name) => !names.has(name)))
      throw new Error("parent交接写期间有其他名字变化");
    this.#entries.set(parent, { facts: this.#facts(stat), names });
  }
  async #write(node: HuntMergeNode, candidate: HuntCandidateInstallationInput): Promise<void> {
    const path = this.#path(node.path);
    await this.#ancestors(path);
    if (node.type === "directory") {
      await this.#io(() => mkdir(path, { mode: 0o700 }));
      await this.#refreshParent(path, false);
      const facts = await this.#io(() => lstat(path, { bigint: true }));
      if (!facts.isDirectory() || facts.isSymbolicLink())
        throw new Error("parent新目录实际type未确认");
      this.#entries.set(path, { facts: this.#facts(facts), names: new Set() });
      return;
    }
    if (node.type === "symlink") {
      if (node.materializedTargetBytes === undefined)
        throw new Error("候选link缺实际materialized目标");
      const text = Buffer.from(node.materializedTargetBytes, "base64");
      // Absolute original intents remain confined to the parent isolation root by the candidate graph.
      if (node.materializedLinkType === undefined)
        throw new Error("候选link缺真实materializedtype");
      await this.#io(() => symlink(text, path, node.materializedLinkType));
      await this.#refreshParent(path, false);
      const stat = await this.#io(() => lstat(path, { bigint: true }));
      if (
        !stat.isSymbolicLink() ||
        !text.equals(await this.#io(() => readlink(path, { encoding: "buffer" })))
      )
        throw new Error("parent新link字节未确认");
      this.#entries.set(path, { facts: this.#facts(stat), target: text });
      return;
    }
    this.#guard();
    const held = await this.refs.physical.acquire(() => {
      this.#guard();
      return open(path, "wx+", 0o600);
    });
    let failure: unknown;
    try {
      const file = held.handle as FileHandle,
        hash = createHash("sha256");
      let offset = 0;
      const opened = await this.#io(() => file.stat({ bigint: true }));
      if (!opened.isFile() || opened.nlink !== 1n)
        throw new Error("parent新file FD类型/链接数未确认");
      await this.#refreshParent(path, false);
      await candidate.pump(node, async (raw) => {
        if (!Buffer.isBuffer(raw) || raw.length > 65536 || raw.length === 0)
          throw new Error("parent新file写入不属于有界原pump");
        await this.#ancestors(path);
        this.#guard();
        const before = await this.#io(() => file.stat({ bigint: true }));
        if (
          before.dev !== opened.dev ||
          before.ino !== opened.ino ||
          before.uid !== opened.uid ||
          before.nlink !== 1n
        )
          throw new Error("parent新file FD写期间身份变化");
        let at = 0;
        while (at < raw.length) {
          const { bytesWritten } = await this.#io(() =>
            file.write(raw, at, raw.length - at, offset + at),
          );
          if (bytesWritten < 1 || bytesWritten > raw.length - at)
            throw new Error("parent新file部分write未确认");
          at += bytesWritten;
        }
        offset += raw.length;
        hash.update(raw);
      });
      if (offset !== node.bytes || hash.digest("hex") !== node.sha256)
        throw new Error("parent新file完整bytes/SHA未确认");
      const completeMode =
        this.refs.purpose === "predecessor" ? nativePublicationMode(BigInt(node.mode)) : undefined;
      if (completeMode !== undefined || nativeExecutableBits())
        await this.#io(() => file.chmod(completeMode ?? Number(BigInt(node.mode) & 0o777n)));
      await this.#io(() => file.sync());
      const final = await this.#io(() => file.stat({ bigint: true })),
        named = await this.#io(() => lstat(path, { bigint: true }));
      if (
        !final.isFile() ||
        final.dev !== opened.dev ||
        final.ino !== opened.ino ||
        final.nlink !== 1n ||
        !this.#same(final, named) ||
        (completeMode !== undefined && (final.mode & 0o7777n) !== BigInt(completeMode))
      )
        throw new Error("parent新file FD/name完整版本未确认");
      const readHash = createHash("sha256"),
        buffer = Buffer.alloc(65536);
      let read = 0;
      while (read < offset) {
        const { bytesRead } = await this.#io(() =>
          file.read(buffer, 0, Math.min(buffer.length, offset - read), read),
        );
        if (bytesRead < 1 || bytesRead > offset - read) throw new Error("parent新file回读未确认");
        readHash.update(buffer.subarray(0, bytesRead));
        read += bytesRead;
      }
      if (
        readHash.digest("hex") !== node.sha256 ||
        !this.#same(final, await this.#io(() => file.stat({ bigint: true })))
      )
        throw new Error("parent新file回读SHA或版本变化");
      this.#entries.set(path, { facts: this.#facts(final) });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "parentfile写与首次close未确认",
        );
      }
    }
  }
  install(candidate: HuntCandidateInstallationInput): Promise<void> {
    this.#guard();
    this.refs.assertCandidate(candidate);
    if (this.#original !== undefined) return this.#original;
    this.#pending = true;
    const original = this.#install(candidate);
    this.#original = original;
    void original.then(
      () => {
        this.#pending = false;
      },
      () => {
        this.#pending = false;
      },
    );
    return original;
  }
  async #install(candidate: HuntCandidateInstallationInput): Promise<void> {
    this.refs.assertCandidate(candidate);
    const parent = this.refs.parent;
    if (parent === null) throw new Error("原parent安装入口不能借用publication目的");
    if (
      !candidate.complete ||
      candidate.status !== "clean" ||
      filesystemPathKey(candidate.ours.sourceRoot) !== filesystemPathKey(this.refs.sourceRoot) ||
      filesystemPathKey(this.refs.sourceRoot) !== filesystemPathKey(parent.root.executionRoot)
    )
      throw new Error("parent交接缺同真实完整target/candidate/source root");
    await candidate.check();
    for (const path of this.#entries.keys()) await this.#current(path);
    const backup = join(
      parent.artifactRoot,
      (this.refs.purpose === "predecessor" ? "predecessor-install-" : "handoff-") +
        candidate.artifactId,
    );
    this.#guard();
    await this.#io(() => mkdir(backup, { mode: 0o700 }));
    if (filesystemPathKey(await this.#io(() => realpath(backup))) !== filesystemPathKey(backup))
      throw new Error("parent备份目录真实边界变化");
    const nodes = new Map(candidate.nodes.map((node) => [node.path, node])),
      ours = new Map(candidate.ours.entries.map((entry) => [entry.path, entry]));
    const replaced: string[] = [];
    for (const raw of [...candidate.changedPaths].sort(
      (a, b) => a.split("/").length - b.split("/").length,
    )) {
      this.#guard();
      if (raw === "." || replaced.some((path) => raw.startsWith(path + "/"))) continue;
      const old = ours.get(raw),
        next = nodes.get(raw);
      if (old === undefined) continue;
      if (old.type === "directory" && next?.type === "directory") continue;
      const path = this.#path(raw);
      await this.#ancestors(path);
      await this.#current(path);
      await this.#io(() => rename(path, join(backup, String(this.#sequence++) + ".entity")));
      await this.#refreshParent(path, true);
      for (const stored of [...this.#entries.keys()])
        if (stored === path || stored.startsWith(path + sep)) this.#entries.delete(stored);
      replaced.push(raw);
    }
    const affected = candidate.nodes.filter(
      (node) =>
        candidate.changedPaths.includes(node.path) ||
        replaced.some((raw) => node.path === raw || node.path.startsWith(raw + "/")),
    );
    for (const node of [...affected].sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length,
    )) {
      if (node.path === "." || this.#entries.has(this.#path(node.path))) continue;
      await this.#write(node, candidate);
    }
    for (const node of [...affected]
      .filter((node) => node.type === "directory")
      .sort((a, b) => b.path.split("/").length - a.path.split("/").length)) {
      if (this.refs.purpose === "predecessor" && node.path === ".") continue; // Preserve the new isolation root; its business mode is separately projected.
      const completeMode =
        this.refs.purpose === "predecessor" ? nativePublicationMode(BigInt(node.mode)) : undefined;
      if (completeMode === undefined && !nativeExecutableBits()) continue;
      const path = this.#path(node.path);
      await this.#current(path);
      this.#guard();
      const held = await this.refs.physical.acquire(() => open(path, "r"));
      let failure: unknown;
      try {
        const file = held.handle as FileHandle,
          before = this.#entries.get(path);
        if (before === undefined) throw new Error("parentmode缺同实际目录");
        const current = await this.#io(() => file.stat({ bigint: true }));
        if (!this.#same(before.facts, current)) throw new Error("parentmode FD原实体变化");
        await this.#io(() => file.chmod(completeMode ?? Number(BigInt(node.mode) & 0o777n)));
        const stat = await this.#io(() => file.stat({ bigint: true }));
        if (
          stat.dev !== current.dev ||
          stat.ino !== current.ino ||
          (completeMode === undefined
            ? (stat.mode & 0o777n) !== (BigInt(node.mode) & 0o777n)
            : (stat.mode & 0o7777n) !== BigInt(completeMode))
        )
          throw new Error("parentmode原值未确认");
        this.#entries.set(path, { ...before, facts: this.#facts(stat) });
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "parentmode/首次close未确认",
          );
        }
      }
    }
    for (const path of this.#entries.keys()) await this.#current(path);
    this.#guard();
    this.#installed = candidate;
  }
  async checkInstalled(candidate: HuntCandidateInstallationInput): Promise<void> {
    this.#guard(true);
    this.refs.assertCandidate(candidate);
    if (this.#pending || candidate !== this.#installed)
      throw new Error("seed install lacks original fulfilled target proof");
    for (const path of this.#entries.keys()) await this.#current(path, true);
    this.#guard(true);
  }
  installedRootMode(candidate: HuntCandidateInstallationInput): string {
    this.#guard(true);
    this.refs.assertCandidate(candidate);
    if (candidate !== this.#installed || this.#pending)
      throw new Error("seed root mode lacks completed original installer");
    const root = this.#entries.get(this.refs.sourceRoot);
    if (root?.names === undefined) throw new Error("seed root mode lacks actual directory facts");
    return String(root.facts.mode);
  }
  installPublication(
    candidate: HuntMergeCandidate,
    publication: HuntPublicationInstallation,
  ): Promise<void> {
    this.#guard();
    this.refs.assertCandidate(candidate);
    if (this.refs.parent !== null) throw new Error("原private parent分支不能变成用户publication");
    if (publication.plan.targetFactsSHA256 !== huntPublicationFactsSHA256(this.refs.sourceEntries))
      throw new Error("发布审批指纹未绑定同原完整target8facts/names/link，未派发物理写入");
    this.#publication ??= new HuntCandidatePublication({
      physical: this.refs.physical,
      root: this.refs.sourceRoot,
      entries: this.#entries,
      originalEntries: this.refs.sourceEntries,
      guard: () => this.#guard(),
      io: (operation) => this.#io(operation),
      facts: (value) => this.#facts(value),
      same: (a, b) => this.#same(a, b),
      path: (raw) => this.#path(raw),
      names: (path) => this.#names(path),
      current: (path) => this.#current(path),
      ancestors: (path) => this.#ancestors(path),
      refreshParent: (path, remove) => this.#refreshParent(path, remove),
    });
    return this.#publication.install(candidate, publication);
  }
  assertPublicationParentChange(change: HuntPublicationParentChange): void {
    this.#guard();
    if (this.#publication === undefined) throw new Error("实际publication issuer尚未创建");
    this.#publication.assertParentChange(change);
  }
  assertSettled(): void {
    this.#publication?.assertSettled();
    if (this.#pending) throw new Error("原parent交接业务Promise尚未返回");
  }
  async finish(): Promise<void> {
    await this.#publication?.finish();
    await (this.#original?.then(
      () => undefined,
      () => undefined,
    ) ?? Promise.resolve());
  }
}
