import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { assertGitSourceOwnership, filesystemPathKey } from "../platform.js";
import type { HuntColdFile, HuntColdVersion } from "./hunt-cold-types.js";
import { originalDirectoryNameBytes } from "./directory-name-bytes.js";

type Held = {
  opening: Promise<FileHandle | Dir>;
  handle?: FileHandle | Dir;
  firstClose?: Promise<void>;
  closeAttempted: boolean;
  failure?: unknown;
};
const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "uid", "nlink"] as const;
export function coldVersion(stat: BigIntStats): HuntColdVersion {
  return Object.freeze(
    Object.fromEntries(fields.map((key) => [key, stat[key].toString()])) as Record<
      (typeof fields)[number],
      string
    >,
  );
}
export function sameColdVersion(left: HuntColdVersion, right: HuntColdVersion): boolean {
  return fields.every((key) => left[key] === right[key]);
}
/** Owns only new read-only FD/Dir operations; old close evidence is checked by the API source issuer. */
export class HuntColdReader {
  readonly #held = new Set<Held>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #failures: unknown[] = [];
  readonly #entities = new Map<
    string,
    {
      version: HuntColdVersion;
      type: "file" | "directory" | "symlink";
      link?: Buffer;
      names?: readonly string[];
    }
  >();
  readonly #files = new Map<string, { file: HuntColdFile; maximum: number }>();
  #closing: Promise<void> | undefined;
  #stopping = false;
  constructor(
    readonly root: string,
    private readonly guard: () => void,
  ) {
    if (!isAbsolute(root) || root.includes("\0") || resolve(root) !== root)
      throw new Error("冷读取器缺实际绝对原工件根");
  }
  #current(): void {
    this.guard();
    if (this.#stopping) throw new Error("冷读取器已撤准入；原输入保留");
  }
  #observe<T>(original: Promise<T>): Promise<T> {
    this.#operations.add(original);
    void original.then(
      () => this.#operations.delete(original),
      (error) => {
        this.#failures.push(error);
        this.#operations.delete(original);
      },
    );
    return original;
  }
  #io<T>(operation: () => Promise<T>): Promise<T> {
    this.#current();
    return this.#observe(operation());
  }
  async #acquire(operation: () => Promise<FileHandle | Dir>): Promise<Held> {
    this.#current();
    const held: Held = { opening: operation(), closeAttempted: false };
    this.#held.add(held);
    try {
      held.handle = await this.#observe(held.opening);
      return held;
    } catch (error) {
      this.#held.delete(held);
      throw error;
    }
  }
  async #close(held: Held): Promise<void> {
    if (held.handle === undefined) throw new Error("冷读取原opening未确认");
    if (!held.closeAttempted) {
      held.closeAttempted = true;
      try {
        held.firstClose = held.handle.close();
      } catch (error) {
        held.failure = error;
        this.#failures.push(error);
        throw error;
      }
    }
    if (held.firstClose === undefined)
      throw new Error("冷读取原首次close未确认", { cause: held.failure });
    try {
      await held.firstClose;
      this.#held.delete(held);
    } catch (error) {
      held.failure = error;
      this.#failures.push(error);
      throw error;
    }
  }
  #inside(path: string): void {
    const rel = relative(this.root, path);
    if (
      !isAbsolute(path) ||
      path.includes("\0") ||
      Buffer.byteLength(path) > 4096 ||
      resolve(path) !== path ||
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(".." + sep)
    )
      throw new Error("冷读取路径超原工件闭包");
  }
  async #stat(path: string): Promise<BigIntStats> {
    this.#inside(path);
    const stat = await this.#io(() => lstat(path, { bigint: true }));
    const type = stat.isSymbolicLink()
      ? "symlink"
      : stat.isDirectory()
        ? "directory"
        : stat.isFile()
          ? "file"
          : undefined;
    if (type === undefined || (type === "file" && stat.nlink !== 1n))
      throw new Error("冷工件实体类型或hardlink无效");
    if (type !== "symlink")
      await this.#io(() =>
        assertGitSourceOwnership(path, stat, { home: undefined, windows: "current" }),
      );
    else {
      const parent = this.#entities.get(dirname(path));
      if (parent?.type !== "directory" || stat.uid.toString() !== parent.version.uid)
        throw new Error("冷link原owner与已核私有祖先不一致");
    }
    const before = this.#entities.get(path),
      version = coldVersion(stat);
    if (before !== undefined && (before.type !== type || !sameColdVersion(before.version, version)))
      throw new Error("冷工件原实体8facts变化");
    this.#entities.set(path, { ...before, type, version });
    return stat;
  }
  async #ancestors(path: string): Promise<void> {
    this.#inside(path);
    let own = path === this.root ? path : dirname(path);
    for (;;) {
      const stat = await this.#stat(own);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        filesystemPathKey(await this.#io(() => realpath(own))) !== filesystemPathKey(own)
      )
        throw new Error("冷工件祖先不是原无alias目录");
      if (own === this.root) return;
      const next = dirname(own);
      if (next === own) throw new Error("冷工件祖先越界");
      own = next;
    }
  }
  async file(
    path: string,
    expected: { bytes: number; sha256: string },
    accept: (raw: Buffer) => Promise<void> = async () => undefined,
    maximum: 33554432 | 2147483648 = 33554432,
  ): Promise<HuntColdFile> {
    await this.#ancestors(path);
    const named = await this.#stat(path);
    if (
      !named.isFile() ||
      named.isSymbolicLink() ||
      !Number.isSafeInteger(expected.bytes) ||
      expected.bytes < 0 ||
      expected.bytes > maximum ||
      named.size !== BigInt(expected.bytes) ||
      !/^[a-f0-9]{64}$/u.test(expected.sha256)
    )
      throw new Error("冷文件长度/hash/32MiB预算不闭合");
    const held = await this.#acquire(() =>
      open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
    );
    let failure: unknown;
    let primaryFailed = false;
    try {
      const fd = held.handle as FileHandle;
      const before = await this.#io(() => fd.stat({ bigint: true }));
      if (!before.isFile() || !sameColdVersion(coldVersion(named), coldVersion(before)))
        throw new Error("冷文件named/FD原版本不一致");
      await this.#io(() =>
        assertGitSourceOwnership(path, before, { home: undefined, windows: "current" }),
      );
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(65536);
      let offset = 0;
      for (;;) {
        const result = await this.#io(() => fd.read(buffer, 0, buffer.length, offset));
        if (result.bytesRead === 0) break;
        offset += result.bytesRead;
        if (offset > expected.bytes) throw new Error("冷文件实际原FD字节超signed长度");
        const raw = Buffer.from(buffer.subarray(0, result.bytesRead));
        hash.update(raw);
        await this.#observe(
          Promise.resolve().then(() => {
            this.#current();
            return accept(raw);
          }),
        );
      }
      if (offset !== expected.bytes || hash.digest("hex") !== expected.sha256)
        throw new Error("冷文件完整FD/hash不一致");
      if (
        !sameColdVersion(
          coldVersion(before),
          coldVersion(await this.#io(() => fd.stat({ bigint: true }))),
        )
      )
        throw new Error("冷文件FD版本变化");
      await this.#ancestors(path);
      await this.#stat(path);
      const value = Object.freeze({
        path,
        bytes: offset,
        sha256: expected.sha256,
        version: coldVersion(before),
      });
      this.#files.set(path, { file: value, maximum });
      return value;
    } catch (error) {
      primaryFailed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.#close(held);
      } catch (error) {
        throw new AggregateError(
          [...(primaryFailed ? [failure] : []), error],
          "冷文件读取/首次close未确认",
        );
      }
    }
  }
  async directory(path: string): Promise<readonly string[]> {
    await this.#ancestors(path);
    if (!(await this.#stat(path)).isDirectory()) throw new Error("冷目录实体变化");
    const held = await this.#acquire(() =>
      opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1, recursive: false }),
    );
    let failure: unknown;
    let primaryFailed = false;
    const names = new Set<string>();
    try {
      for (;;) {
        const value = await this.#io(() => (held.handle as Dir).read());
        if (value === null) break;
        const raw = originalDirectoryNameBytes(value);
        if (raw === undefined || !Buffer.from(raw.toString("utf8")).equals(raw))
          throw new Error("冷目录原名字非完整UTF8");
        const name = raw.toString("utf8");
        if (
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes(sep) ||
          names.has(name) ||
          names.size >= 100000
        )
          throw new Error("冷目录名字重复/超预算");
        names.add(name);
      }
      await this.#stat(path);
      const ordered = Object.freeze(
        [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
      );
      const fact = this.#entities.get(path);
      if (fact === undefined) throw new Error("冷目录缺原实体登记");
      if (
        fact.names !== undefined &&
        (fact.names.length !== ordered.length ||
          fact.names.some((name, index) => ordered[index] !== name))
      )
        throw new Error("冷目录完整names变化");
      this.#entities.set(path, { ...fact, names: ordered });
      return ordered;
    } catch (error) {
      primaryFailed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.#close(held);
      } catch (error) {
        throw new AggregateError(
          [...(primaryFailed ? [failure] : []), error],
          "冷目录读取/首次close未确认",
        );
      }
    }
  }
  async link(path: string): Promise<Buffer> {
    await this.#ancestors(path);
    if (!(await this.#stat(path)).isSymbolicLink()) throw new Error("冷link原实体变化");
    const raw = await this.#io(() => readlink(path, { encoding: "buffer" }));
    if (raw.length > 4096 || raw.includes(0)) throw new Error("冷link原字节超预算");
    const fact = this.#entities.get(path);
    if (fact === undefined || (fact.link !== undefined && !fact.link.equals(raw)))
      throw new Error("冷link原文本变化");
    this.#entities.set(path, { ...fact, link: Buffer.from(raw) });
    await this.#stat(path);
    return raw;
  }
  version(path: string): HuntColdVersion {
    this.#current();
    const value = this.#entities.get(path);
    if (value === undefined) throw new Error("冷实体缺真实版本登记");
    return value.version;
  }
  async check(): Promise<void> {
    this.#current();
    for (const [path, value] of [...this.#entities]) {
      await this.#stat(path);
      if (value.names !== undefined) await this.directory(path);
      if (value.link !== undefined) await this.link(path);
    }
    for (const value of this.#files.values())
      await this.file(
        value.file.path,
        value.file,
        undefined,
        value.maximum as 33554432 | 2147483648,
      );
    this.assertPhysicalSettled();
  }
  assertPhysicalSettled(): void {
    if (this.#held.size !== 0 || this.#operations.size !== 0)
      throw new Error("冷读取原资源首次close/accepted Promise尚未确认");
  }
  finish(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#stopping = true;
    return (this.#closing = (async () => {
      await Promise.allSettled([...this.#operations]);
      for (const held of this.#held) {
        if (held.handle === undefined) {
          try {
            held.handle = await held.opening;
          } catch {
            continue;
          }
        }
        try {
          await this.#close(held);
        } catch (error) {
          this.#failures.push(error);
        }
      }
      this.assertPhysicalSettled();
      if (this.#failures.length !== 0)
        throw new AggregateError(this.#failures, "冷读取失败事实保留");
    })());
  }
}
