import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import type { HuntArtifactData } from "./hunt-artifact.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import { contains } from "./read-boundary.js";

type Facts = SnapshotEntry["facts"];
type FilesystemRefs = {
  physical: HuntSnapshotIO;
  entries: Map<string, SnapshotEntry>;
  keys: Set<string>;
  entities: Set<string>;
  limits: { entries: number; pathBytes: number; sourceBytes: number };
  root: () => string | undefined;
  artifactDir: () => string;
  protectedPath?: (path: string) => string | undefined;
  guard: () => void;
  incrementVisited: () => number;
  sourceBytes: () => number;
  addSourceBytes: (bytes: number) => void;
  metadata: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  version: (facts: Facts) => Extract<HuntArtifactData, { kind: "snapshot-entry" }>["version"];
  same: (before: Facts, after: Facts) => boolean;
  boundary: (path: string) => Promise<void>;
  file: (
    path: string,
    facts: BigIntStats,
  ) => Promise<{ path: string; bytes: number; sha256: string }>;
  record: (data: HuntArtifactData) => Promise<void>;
};

/** Filesystem traversal borrows original Snapshot maps, counters, IO and close facts. */
export class HuntSnapshotFilesystem {
  constructor(private readonly refs: FilesystemRefs) {}

  async captureSelection(
    selected: readonly GitSelectionEntry[],
    assertSelected: (entry: GitSelectionEntry) => void,
  ): Promise<void> {
    const root = this.refs.root();
    if (root === undefined) throw new Error("原WIP缺实际源根");
    for (const cap of selected) {
      this.refs.guard();
      assertSelected(cap);
      if (this.refs.incrementVisited() > this.refs.limits.entries)
        throw new RangeError("原选中WIP超过10万预算");
      const original = this.refs.entries.get(cap.path);
      if (original === undefined) throw new Error("原WIP缺同选择cap登记facts");
      const facts = await this.refs.physical.io(() => lstat(cap.path, { bigint: true }));
      if (!this.refs.same(original.facts, facts)) throw new Error("原选中WIP版本已变化");
      const rel = relative(root, cap.path).split(sep).join("/") || ".";
      const data: Extract<HuntArtifactData, { kind: "snapshot-entry" }> = {
        kind: "snapshot-entry",
        path: rel,
        pathBytes: Buffer.from(rel).toString("base64"),
        type: "directory",
        mode: String(facts.mode),
        version: this.refs.version(facts),
        resourcesClosed: true,
      };
      if (facts.isSymbolicLink()) {
        await this.refs.boundary(cap.path);
        const target = await this.refs.physical.io(() =>
          readlink(cap.path, { encoding: "buffer" }),
        );
        if (
          original.target === undefined ||
          !target.equals(original.target) ||
          target.length > this.refs.limits.pathBytes
        )
          throw new Error("原选中link真实文本变化");
        if (this.refs.sourceBytes() + target.length > this.refs.limits.sourceBytes)
          throw new RangeError("原link超2GiB预算");
        this.refs.addSourceBytes(target.length);
        data.type = "symlink";
        data.targetBytes = target.toString("base64");
      } else {
        const entity = `${facts.dev}:${facts.ino}`;
        if (this.refs.entities.has(entity)) throw new Error("原WIP重复真实实体");
        this.refs.entities.add(entity);
        if (facts.isFile()) {
          data.type = "file";
          data.payload = await this.refs.file(cap.path, facts);
        } else if (!facts.isDirectory()) throw new Error("原选中WIP含未支持设备/socket/FIFO");
      }
      if (
        !this.refs.same(
          original.facts,
          await this.refs.physical.io(() => lstat(cap.path, { bigint: true })),
        )
      )
        throw new Error("原选中WIP读取期间版本变化");
      assertSelected(cap);
      await this.refs.record(data);
    }
  }

  async walk(path: string): Promise<void> {
    this.refs.guard();
    if (
      this.refs.incrementVisited() > this.refs.limits.entries ||
      Buffer.byteLength(path) > this.refs.limits.pathBytes
    )
      throw new RangeError("完整基线超过10万条目或4KiB路径预算");
    this.refs.metadata(Buffer.byteLength(path));
    const key = filesystemPathKey(path);
    if (this.refs.keys.has(key)) throw new Error("原路径重复或大小写碰撞");
    this.refs.keys.add(key);
    const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    const entry: SnapshotEntry = { facts: this.refs.facts(facts) };
    this.refs.entries.set(path, entry);
    const root = this.refs.root();
    if (root === undefined) throw new Error("原根未确认");
    const rel = relative(root, path).split(sep).join("/") || ".";
    const data: Extract<HuntArtifactData, { kind: "snapshot-entry" }> = {
      kind: "snapshot-entry",
      path: rel,
      pathBytes: Buffer.from(rel).toString("base64"),
      type: "directory",
      mode: String(facts.mode),
      version: this.refs.version(facts),
      resourcesClosed: true,
    };
    if (facts.isSymbolicLink()) {
      await this.refs.boundary(path);
      entry.target = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" }));
      if (entry.target.length > this.refs.limits.pathBytes)
        throw new RangeError("原link文本超过4KiB");
      this.refs.metadata(entry.target.length);
      if (this.refs.sourceBytes() + entry.target.length > this.refs.limits.sourceBytes)
        throw new RangeError("原link输入超过2GiB预算");
      this.refs.addSourceBytes(entry.target.length);
      data.type = "symlink";
      data.targetBytes = entry.target.toString("base64");
    } else {
      const entity = `${facts.dev}:${facts.ino}`;
      if (this.refs.entities.has(entity)) throw new Error("基线中重复真实目标，未猜测独立实体");
      this.refs.entities.add(entity);
      if (facts.isFile()) {
        data.type = "file";
        data.payload = await this.refs.file(path, facts);
      } else if (facts.isDirectory()) {
        if (filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !== key)
          throw new Error("源目录真实边界变化");
        entry.names = new Set<string>();
        const held = await this.refs.physical.acquire(
          () =>
            opendir(path, {
              // Node22 supports raw buffer names; installed @types/node narrows this runtime option.
              encoding: "buffer" as BufferEncoding,
              bufferSize: 1,
              recursive: false,
            }),
          { path, phase: "opendir" },
        );
        let failure: unknown;
        try {
          for (;;) {
            await this.refs.boundary(join(path, ".entry"));
            const item = await this.refs.physical.io(() => (held.handle as Dir).read());
            if (item === null) break;
            const raw = this.refs.physical.directoryNameBytes(item);
            if (raw === undefined || !Buffer.from(raw.toString("utf8")).equals(raw))
              throw new Error("原目录路径不能无损表达为UTF8");
            const name = raw.toString("utf8");
            if (
              !name ||
              name === "." ||
              name === ".." ||
              name.includes("/") ||
              name.includes(sep) ||
              name.includes("\0") ||
              entry.names.has(name)
            )
              throw new Error("原目录条目路径穿越或重复");
            this.refs.metadata(raw.length);
            entry.names.add(name);
            const child = join(path, name);
            if (
              this.refs.protectedPath?.(child) !== undefined ||
              contains(this.refs.artifactDir(), child, true) ||
              filesystemPathKey(name) === filesystemPathKey(".git")
            ) {
              if (this.refs.incrementVisited() > this.refs.limits.entries)
                throw new RangeError("原排除条目也超过10万预算");
              this.refs.metadata(Buffer.byteLength(child));
              await this.refs.record({
                kind: "snapshot-excluded",
                path: relative(root, child),
                reason: this.refs.protectedPath?.(child) ?? "managed-artifact-or-git-metadata",
              });
            } else await this.walk(child);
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
              "原目录扫描与首次关闭失败",
            );
          }
        }
      } else throw new Error("源含未支持的设备/socket/FIFO，未冒称完整基线");
    }
    if (!this.refs.same(facts, await this.refs.physical.io(() => lstat(path, { bigint: true }))))
      throw new Error("原源条目版本发生变化");
    await this.refs.record(data);
  }
}
