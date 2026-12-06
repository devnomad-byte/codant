import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setImmediate as yieldRead } from "node:timers/promises";
import {
  assertGitSourceOwnership,
  assertPrivateRuntimePath,
  filesystemPathKey,
} from "@codant/core/platform";

export type HuntInventoryVersion = Readonly<
  Record<"dev" | "ino" | "mode" | "uid" | "nlink" | "size" | "mtimeNs" | "ctimeNs", string>
>;
export interface HuntInventoryLocation {
  readonly id: string;
  readonly category: "artifacts" | "worktrees";
  readonly name: string;
  readonly path: string;
  readonly kind: "directory" | "file" | "other";
  readonly version: HuntInventoryVersion;
}
export interface HuntInventoryFileRead {
  readonly path: string;
  readonly version: HuntInventoryVersion;
  readonly bytes: number;
  readonly sha256: string;
}
export interface HuntManifestRead extends HuntInventoryFileRead {
  readonly records: number;
  readonly incompleteTail: boolean;
}
type Resource = {
  readonly opening: Promise<FileHandle | Dir>;
  handle?: FileHandle | Dir;
  firstClose?: Promise<void>;
  closeFailed?: unknown;
};
const fields = ["dev", "ino", "mode", "uid", "nlink", "size", "mtimeNs", "ctimeNs"] as const;
export function inventoryVersion(facts: BigIntStats): HuntInventoryVersion {
  return Object.freeze(
    Object.fromEntries(fields.map((key) => [key, facts[key].toString()])) as Record<
      (typeof fields)[number],
      string
    >,
  );
}
export function sameInventoryVersion(a: HuntInventoryVersion, b: HuntInventoryVersion): boolean {
  return fields.every((key) => a[key] === b[key]);
}
export function inventoryDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export class HuntInventoryChanged extends Error {}

/** Read-only resources belong to this daemon scan, never to an earlier artifact/task owner. */
export class HuntArtifactReader {
  readonly root: string;
  readonly #held = new Set<Resource>();
  readonly #jobs = new Set<Promise<unknown>>();
  readonly #failures: unknown[] = [];
  #stopping = false;
  constructor(
    root: string,
    private readonly guard: () => void,
  ) {
    this.root = resolve(root);
  }
  #current(signal?: AbortSignal): void {
    this.guard();
    if (this.#stopping) throw new Error("工件库存只读owner正在关闭");
    signal?.throwIfAborted();
  }
  #run<T>(operation: () => Promise<T>): Promise<T> {
    this.#current();
    const original = operation();
    this.#jobs.add(original);
    void original.then(
      () => this.#jobs.delete(original),
      (error) => {
        this.#failures.push(error);
        this.#jobs.delete(original);
      },
    );
    return original;
  }
  async #acquire(operation: () => Promise<FileHandle | Dir>): Promise<Resource> {
    this.#current();
    const resource: Resource = { opening: operation() };
    this.#held.add(resource);
    try {
      resource.handle = await resource.opening;
      return resource;
    } catch (error) {
      this.#held.delete(resource);
      this.#failures.push(error);
      throw error;
    }
  }
  async #close(resource: Resource): Promise<void> {
    if (resource.handle === undefined) throw new Error("原工件库存opening尚未确认");
    if (resource.firstClose === undefined && resource.closeFailed === undefined) {
      try {
        resource.firstClose = resource.handle.close();
      } catch (error) {
        resource.closeFailed = error;
        this.#failures.push(error);
        throw error;
      }
    }
    if (resource.firstClose === undefined)
      throw new Error("库存原首次close未确认", { cause: resource.closeFailed });
    try {
      await resource.firstClose;
      this.#held.delete(resource);
    } catch (error) {
      resource.closeFailed = error;
      this.#failures.push(error);
      throw error;
    }
  }
  async #named(path: string): Promise<BigIntStats | undefined> {
    return lstat(path, { bigint: true }).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        return undefined;
      throw error;
    });
  }
  async #directory(path: string): Promise<BigIntStats> {
    const facts = await lstat(path, { bigint: true });
    if (!facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("库存目录实体不是原无链接目录");
    await assertGitSourceOwnership(path, facts, { home: undefined, windows: "current" });
    if (filesystemPathKey(await realpath(path)) !== filesystemPathKey(path))
      throw new Error("库存目录出现canonical别名");
    return facts;
  }
  async #route(
    category: "artifacts" | "worktrees",
    originalRoot?: BigIntStats,
  ): Promise<{ path: string; root: BigIntStats; facts?: BigIntStats }> {
    const root = originalRoot ?? (await this.#directory(this.root)),
      path = join(this.root, category),
      named = await this.#named(path);
    if (named === undefined) return { path, root };
    const facts = await this.#directory(path);
    return { path, root, facts };
  }
  async #checkDirectory(path: string, version: HuntInventoryVersion): Promise<void> {
    if (!sameInventoryVersion(version, inventoryVersion(await this.#directory(path))))
      throw new HuntInventoryChanged("库存目录在原读取期间变化，请重新查询");
  }
  async locations(
    signal?: AbortSignal,
  ): Promise<{ locations: readonly HuntInventoryLocation[]; sha256: string }> {
    return this.#run(async () => {
      const root = await this.#directory(this.root);
      const rootVersion = inventoryVersion(root);
      const routes: {
        category: HuntInventoryLocation["category"];
        path: string;
        version: HuntInventoryVersion | undefined;
      }[] = [];
      for (const category of ["artifacts", "worktrees"] as const) {
        this.#current(signal);
        const { path, facts } = await this.#route(category, root);
        routes.push({ category, path, version: facts && inventoryVersion(facts) });
      }
      // The shared data root also contains independently changing logs and state.
      await this.#checkEntity(this.root, rootVersion);
      const locations: HuntInventoryLocation[] = [];
      let metadata = 0;
      for (const { category, path: directory, version } of routes) {
        this.#current(signal);
        if (version === undefined) continue;
        const held = await this.#acquire(() => opendir(directory, { bufferSize: 32 }));
        const dir = held.handle as Dir;
        let readingFailed = false;
        let readingFailure: unknown;
        try {
          await this.#checkDirectory(directory, version);
          for (;;) {
            this.#current(signal);
            const entry = await dir.read();
            if (entry === null) break;
            const name = entry.name;
            if (
              !name ||
              name === "." ||
              name === ".." ||
              name.includes("\0") ||
              join(directory, name) !== resolve(directory, name)
            )
              throw new Error("库存原目录名无效");
            metadata += Buffer.byteLength(name) + 512;
            if (metadata > 32 * 1024 * 1024 || locations.length >= 100_000)
              throw new Error("只读库存目录超过32MiB/10万项分页来源预算，保留全部原工件");
            const path = join(directory, name),
              facts = await lstat(path, { bigint: true });
            locations.push(
              Object.freeze({
                id: inventoryDigest([category, name]),
                category,
                name,
                path,
                kind: facts.isDirectory() ? "directory" : facts.isFile() ? "file" : "other",
                version: inventoryVersion(facts),
              }),
            );
            if (locations.length % 128 === 0) await yieldRead();
          }
        } catch (error) {
          readingFailed = true;
          readingFailure = error;
          throw error;
        } finally {
          try {
            await this.#close(held);
          } catch (closeError) {
            if (readingFailed)
              throw new AggregateError(
                [readingFailure, closeError],
                "库存目录读取和原首次关闭均失败",
                { cause: readingFailure },
              );
            throw closeError;
          }
        }
      }
      for (const { path, version } of routes) {
        this.#current(signal);
        if (version !== undefined) await this.#checkDirectory(path, version);
        else if ((await this.#named(path)) !== undefined)
          throw new HuntInventoryChanged("库存原缺失目录已出现");
      }
      await this.#checkEntity(this.root, rootVersion);
      locations.sort(
        (a, b) =>
          a.category.localeCompare(b.category) ||
          Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
      );
      return { locations: Object.freeze(locations), sha256: inventoryDigest(locations) };
    });
  }
  async #checkEntity(path: string, version: HuntInventoryVersion): Promise<void> {
    const current = inventoryVersion(await this.#directory(path));
    if (
      ["dev", "ino", "mode", "uid"].some(
        (key) =>
          current[key as keyof HuntInventoryVersion] !== version[key as keyof HuntInventoryVersion],
      )
    )
      throw new HuntInventoryChanged("库存原行政祖先实体/owner已改变");
  }
  async relatedLocations(
    names: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly HuntInventoryLocation[]> {
    return this.#run(async () => {
      const route = await this.#route("artifacts");
      if (route.facts === undefined) {
        if (names.length !== 0) throw new Error("相关原工件命名空间缺失，保留未知发布门");
        return [];
      }
      const rootVersion = inventoryVersion(route.root),
        categoryVersion = inventoryVersion(route.facts),
        locations: HuntInventoryLocation[] = [];
      for (const name of names) {
        this.#current(signal);
        const path = join(route.path, name);
        if (!name || resolve(route.path, name) !== path || dirname(path) !== route.path)
          throw new Error("原证据工件名不是exact直属路径");
        const facts = await lstat(path, { bigint: true });
        locations.push(
          Object.freeze({
            id: inventoryDigest(["artifacts", name]),
            category: "artifacts",
            name,
            path,
            kind: facts.isDirectory() ? "directory" : facts.isFile() ? "file" : "other",
            version: inventoryVersion(facts),
          }),
        );
        if (locations.length % 128 === 0) await yieldRead();
      }
      await this.#checkEntity(route.path, categoryVersion);
      await this.#checkEntity(this.root, rootVersion);
      return Object.freeze(locations);
    });
  }
  #manifestPath(location: HuntInventoryLocation): string {
    const expected = join(this.root, location.category, location.name);
    if (
      location.id !== inventoryDigest([location.category, location.name]) ||
      expected !== location.path ||
      !["artifacts", "worktrees"].includes(location.category)
    )
      throw new Error("库存位置不属于当前原dataRoot");
    if (location.category === "artifacts" && location.kind === "directory")
      return join(expected, "manifest.jsonl");
    if (location.kind === "file" && location.name.endsWith(".jsonl")) return expected;
    throw new Error("旧/陌生目录没有已签manifest全文来源；工件保留待核");
  }
  async #readFile(
    location: HuntInventoryLocation,
    consume: (bytes: Buffer, offset: number) => void,
    signal?: AbortSignal,
    exactRoute = false,
  ): Promise<HuntInventoryFileRead> {
    return this.#run(async () => {
      const path = this.#manifestPath(location),
        parent = dirname(path),
        route = await this.#route(location.category);
      if (route.facts === undefined) throw new HuntInventoryChanged("原工件命名空间已缺失");
      const categoryVersion = inventoryVersion(route.facts),
        rootVersion = inventoryVersion(route.root);
      const parentFacts = await this.#directory(parent),
        parentVersion = inventoryVersion(parentFacts);
      const locationFacts = await lstat(location.path, { bigint: true });
      if (!sameInventoryVersion(location.version, inventoryVersion(locationFacts)))
        throw new HuntInventoryChanged("原工件位置版本已变化");
      const named = await lstat(path, { bigint: true });
      if (
        !named.isFile() ||
        named.isSymbolicLink() ||
        named.nlink !== 1n ||
        named.size > 2n * 1024n ** 3n
      )
        throw new Error("原manifest不是有界单链接普通文件");
      await assertGitSourceOwnership(path, named, { home: undefined, windows: "current" });
      if (location.category === "artifacts" && location.kind === "directory") {
        await assertPrivateRuntimePath(parent, parentFacts);
        await assertPrivateRuntimePath(path, named);
      }
      const held = await this.#acquire(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW));
      const file = held.handle as FileHandle,
        version = inventoryVersion(named),
        hash = createHash("sha256"),
        block = Buffer.alloc(64 * 1024);
      let offset = 0;
      let readingFailed = false;
      let readingFailure: unknown;
      try {
        if (!sameInventoryVersion(version, inventoryVersion(await file.stat({ bigint: true }))))
          throw new HuntInventoryChanged("manifest原FD不是命名版本");
        while (offset < Number(named.size)) {
          this.#current(signal);
          const count = Math.min(block.length, Number(named.size) - offset),
            read = await file.read(block, 0, count, offset);
          if (read.bytesRead === 0) throw new HuntInventoryChanged("原manifest出现短读");
          const bytes = block.subarray(0, read.bytesRead);
          hash.update(bytes);
          consume(bytes, offset);
          offset += read.bytesRead;
          await yieldRead();
        }
        if (
          !sameInventoryVersion(version, inventoryVersion(await file.stat({ bigint: true }))) ||
          !sameInventoryVersion(version, inventoryVersion(await lstat(path, { bigint: true })))
        )
          throw new HuntInventoryChanged("原manifest在读取期间变化");
        await this.#checkDirectory(parent, parentVersion);
        if (exactRoute) {
          await this.#checkEntity(route.path, categoryVersion);
        } else {
          await this.#checkDirectory(route.path, categoryVersion);
        }
        await this.#checkEntity(this.root, rootVersion);
        return Object.freeze({
          path,
          version,
          bytes: offset,
          sha256: hash.digest("hex"),
        });
      } catch (error) {
        readingFailed = true;
        readingFailure = error;
        throw error;
      } finally {
        try {
          await this.#close(held);
        } catch (closeError) {
          if (readingFailed)
            throw new AggregateError(
              [readingFailure, closeError],
              "原manifest读取和原首次关闭均失败",
              { cause: readingFailure },
            );
          throw closeError;
        }
      }
    });
  }
  async manifest(
    location: HuntInventoryLocation,
    consume: (record: unknown, offset: number, bytes: number, raw: Buffer, error?: string) => void,
    signal?: AbortSignal,
    exactRoute = false,
  ): Promise<HuntManifestRead> {
    let lineOffset = 0,
      records = 0,
      pending: Buffer = Buffer.alloc(0);
    const read = await this.#readFile(
      location,
      (bytes) => {
        pending = Buffer.concat([pending, bytes]);
        for (let newline = pending.indexOf(10); newline >= 0; newline = pending.indexOf(10)) {
          if (newline + 1 > 64 * 1024) throw new Error("原manifest记录超过64KiB");
          const raw = pending.subarray(0, newline + 1);
          let record: unknown, parseError: string | undefined;
          try {
            record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
          } catch {
            parseError = "原JSONL记录不是完整有效UTF-8/JSON，保留原字节待核";
          }
          consume(record, lineOffset, newline + 1, raw, parseError);
          records++;
          lineOffset += newline + 1;
          pending = pending.subarray(newline + 1);
        }
        if (pending.length >= 64 * 1024) throw new Error("原manifest未终止记录超过64KiB");
      },
      signal,
      exactRoute,
    );
    if (pending.length !== 0)
      consume(undefined, lineOffset, pending.length, pending, "原JSONL末记录尚未完成");
    return Object.freeze({ ...read, records, incompleteTail: pending.length !== 0 });
  }
  /** Raw history remains reachable even when UTF-8/JSONL parsing or line-size admission failed. */
  async rawPage(
    location: HuntInventoryLocation,
    start: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{
    read: HuntInventoryFileRead;
    chunks: readonly { offset: number; bytes: number; base64: string }[];
    next: number;
  }> {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 2
    )
      throw new Error("原manifest raw字节页参数无效");
    const chunks: { offset: number; bytes: number; base64: string }[] = [];
    let next = start;
    const read = await this.#readFile(
      location,
      (raw, offset) => {
        const end = offset + raw.length;
        while (next < end && next >= offset && chunks.length < limit) {
          const from = next - offset,
            count = Math.min(8192, end - next);
          chunks.push(
            Object.freeze({
              offset: next,
              bytes: count,
              base64: raw.subarray(from, from + count).toString("base64"),
            }),
          );
          next += count;
        }
      },
      signal,
    );
    if (start > read.bytes || (start < read.bytes && chunks.length === 0))
      throw new Error("原manifest raw游标未落实际完整FD来源");
    return Object.freeze({ read, chunks: Object.freeze(chunks), next });
  }
  get hasUnconfirmedClose(): boolean {
    return [...this.#held].some((resource) => resource.closeFailed !== undefined);
  }
  get resourcesConfirmed(): boolean {
    return this.#held.size === 0 && this.#jobs.size === 0;
  }
  get failures(): readonly unknown[] {
    return this.#failures;
  }
  async drain(): Promise<void> {
    this.#stopping = true;
    await Promise.allSettled([...this.#jobs]);
    if (!this.resourcesConfirmed)
      throw new Error("库存原FD/Dir/首次close尚未确认", { cause: [...this.#held][0]?.firstClose });
  }
}
