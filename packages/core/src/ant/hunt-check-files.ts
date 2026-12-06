import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, readlink, symlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { FileHandle } from "node:fs/promises";

import { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { Held } from "./hunt-snapshot-io.js";

export type HuntCheckInput = Readonly<{
  path: string;
  kind: "file" | "directory" | "symlink" | "absent";
  version: string | null;
  bytes: number;
  sha256: string;
}>;
const version = (s: BigIntStats): string =>
  JSON.stringify(
    [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].map(String),
  );
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Final synchronous named-entry check after the original bytes and FD close were confirmed. */
export function assertHuntCheckVersion(fact: HuntCheckInput): void {
  const current = lstatSync(fact.path, { bigint: true, throwIfNoEntry: false });
  if (
    (current === undefined ? null : version(current)) !== fact.version ||
    (current === undefined) !== (fact.kind === "absent")
  )
    throw new Error("原检查输入版本已变化。");
}

/** Reads and report writes retain original accepted IO and the first FD/Dir close independently. */
export class HuntCheckFiles {
  readonly #held = new Set<Held>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #io: HuntSnapshotIO;
  readonly #issued = new WeakSet<HuntCheckInput>();
  readonly #optionalStat = new Map<Promise<unknown>, string>();
  #failure: unknown;
  #hasFailure = false;
  #closing: Promise<void> | undefined;
  #revoked = false;
  readonly #abort = (): void => {
    this.#revoked = true;
    for (const held of this.#held) this.#requestClose(held);
  };
  constructor(
    private readonly deps: {
      signal: AbortSignal;
      assertCurrent: () => void;
      progress: () => void;
    },
  ) {
    this.#io = new HuntSnapshotIO({
      handles: this.#held,
      operations: this.#operations,
      guard: () => this.#guard(),
      notify: () => deps.progress(),
      rejectIO: (original, error) => {
        const path = this.#optionalStat.get(original);
        if (
          path !== undefined &&
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT" &&
          "syscall" in error &&
          error.syscall === "lstat" &&
          "path" in error &&
          error.path === path
        )
          return;
        if (!this.#hasFailure) this.#failure = error;
        this.#hasFailure = true;
      },
      rejectClose: (error) => {
        if (!this.#hasFailure) this.#failure = error;
        this.#hasFailure = true;
      },
    });
    deps.signal.addEventListener("abort", this.#abort, { once: true });
    if (deps.signal.aborted) this.#abort();
  }
  get failure(): unknown {
    return this.#failure;
  }
  get hasFailure(): boolean {
    return this.#hasFailure;
  }
  #guard(): void {
    if (this.#revoked || this.#closing !== undefined)
      throw new Error("原检查文件owner已撤准入，保留原实体", { cause: this.#failure });
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#hasFailure) throw this.#failure;
  }
  #requestClose(held: Held): void {
    const request = () => {
      void this.#io.close(held).catch((error: unknown) => {
        if (!this.#hasFailure) this.#failure = error;
        this.#hasFailure = true;
        this.deps.progress();
      });
    };
    if (held.handle !== undefined) request();
    else void held.opening.then(request, () => {});
  }
  #file(held: Held): FileHandle {
    const handle = held.handle;
    if (handle === undefined || !("stat" in handle)) throw new Error("原检查FD未登记");
    return handle;
  }
  async capture(
    path: string,
    maxBytes = 32 * 1024 * 1024,
    retainBytes = true,
  ): Promise<{ fact: HuntCheckInput; bytes?: Buffer }> {
    this.#guard();
    let before: BigIntStats;
    this.#guard();
    let originalStat: Promise<BigIntStats> | undefined;
    try {
      before = await this.#io.io(() => {
        originalStat = lstat(path, { bigint: true });
        this.#optionalStat.set(originalStat, path);
        return originalStat;
      });
    } catch (error) {
      // Optional absence is captured through an actual lstat, never a failed read fallback.
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT" ||
        !("syscall" in error) ||
        error.syscall !== "lstat" ||
        !("path" in error) ||
        error.path !== path
      )
        throw error;
      this.#guard();
      const fact: HuntCheckInput = Object.freeze({
        path,
        kind: "absent",
        version: null,
        bytes: 0,
        sha256: sha(Buffer.from("absent")),
      });
      this.#issued.add(fact);
      return { fact };
    } finally {
      if (originalStat !== undefined) this.#optionalStat.delete(originalStat);
    }
    this.#guard();
    if (before.isSymbolicLink()) {
      const bytes = await this.#io.io(() => readlink(path, { encoding: "buffer" }));
      const after = await this.#io.io(() => lstat(path, { bigint: true }));
      this.#guard();
      if (version(before) !== version(after)) throw new Error("检查原链接输入读取期间变化");
      const fact: HuntCheckInput = Object.freeze({
        path,
        kind: "symlink",
        version: version(after),
        bytes: bytes.length,
        sha256: sha(bytes),
      });
      this.#issued.add(fact);
      return { fact, bytes };
    }
    if (
      (!before.isFile() && !before.isDirectory()) ||
      (await this.#io.io(() => realpath(path))) !== path
    )
      throw new Error(`检查输入不是获准直接文件或目录：${path}`);
    let bytes: Buffer | undefined;
    let completeBytes = 0,
      completeSHA256 = "";
    const held = await this.#io.acquire(() =>
      before.isDirectory()
        ? opendir(path)
        : open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
    );
    if (this.#revoked) this.#requestClose(held);
    let primary: unknown;
    try {
      this.#guard();
      if (before.isDirectory()) {
        const dir = held.handle;
        if (dir === undefined || !("read" in dir) || "stat" in dir)
          throw new Error("原检查Dir未登记");
        const names: string[] = [];
        for (;;) {
          const entry = await this.#io.io(() => (dir as Dir).read());
          this.#guard();
          if (entry === null) break;
          if (names.length >= 100000) throw new Error("检查目录超过当前完整输入预算");
          names.push(entry.name);
        }
        bytes = Buffer.from(JSON.stringify(names.sort()), "utf8");
        completeBytes = bytes.length;
        completeSHA256 = sha(bytes);
      } else {
        const file = this.#file(held);
        const first = await this.#io.io(() => file.stat({ bigint: true }));
        if (
          version(first) !== version(before) ||
          !Number.isSafeInteger(Number(first.size)) ||
          first.size < 0n ||
          first.size > BigInt(maxBytes)
        )
          throw new Error(`检查原FD输入版本或预算不匹配：${path}`);
        completeBytes = Number(first.size);
        bytes = retainBytes ? Buffer.alloc(completeBytes) : undefined;
        const buffer = Buffer.alloc(64 * 1024),
          hash = createHash("sha256");
        let offset = 0;
        while (offset < completeBytes) {
          const count = Math.min(buffer.length, completeBytes - offset);
          const result = await this.#io.io(() => file.read(buffer, 0, count, offset));
          this.#guard();
          if (
            !Number.isSafeInteger(result.bytesRead) ||
            result.bytesRead < 1 ||
            result.bytesRead > count
          )
            throw new Error("检查输入完整字节读取未确认");
          const raw = buffer.subarray(0, result.bytesRead);
          hash.update(raw);
          bytes?.set(raw, offset);
          offset += result.bytesRead;
        }
        completeSHA256 = hash.digest("hex");
        const after = await this.#io.io(() => file.stat({ bigint: true }));
        if (version(after) !== version(before)) throw new Error("检查原FD在读取期间变化");
      }
      this.#guard();
      const after = await this.#io.io(() => lstat(path, { bigint: true }));
      if (version(after) !== version(before) || (await this.#io.io(() => realpath(path))) !== path)
        throw new Error("检查输入路径实体或目录在读取期间变化");
      const fact: HuntCheckInput = Object.freeze({
        path,
        kind: before.isFile() ? "file" : "directory",
        version: version(before),
        bytes: completeBytes,
        sha256: completeSHA256,
      });
      await this.#io.close(held);
      this.#guard();
      this.#issued.add(fact);
      return { fact, ...(bytes === undefined ? {} : { bytes }) };
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await this.#io.close(held);
      } catch (error) {
        throw primary === undefined
          ? error
          : new AggregateError([primary, error], "原读取和首次close失败", { cause: primary });
      }
    }
  }
  async verify(fact: HuntCheckInput): Promise<void> {
    this.#guard();
    if (!this.#issued.has(fact)) throw new Error("检查输入不是同原owner签发");
    const actual = (await this.capture(fact.path, Math.max(fact.bytes, 32 * 1024 * 1024), false))
      .fact;
    if (
      actual.kind !== fact.kind ||
      actual.version !== fact.version ||
      actual.bytes !== fact.bytes ||
      actual.sha256 !== fact.sha256
    )
      throw new Error(`原检查输入版本已变化：${fact.path}`);
  }
  async createDirectory(path: string): Promise<void> {
    this.#guard();
    await this.#io.io(() => mkdir(path, { mode: 0o700 }));
    const stat = await this.#io.io(() => lstat(path, { bigint: true }));
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await this.#io.io(() => realpath(path))) !== path
    )
      throw new Error("原host检查目录不是本次新建直接实体");
    this.#guard();
  }
  async createReadonlyLink(
    path: string,
    target: string,
    type: "file" | "dir",
  ): Promise<HuntCheckInput> {
    this.#guard();
    if (
      !isAbsolute(path) ||
      !isAbsolute(target) ||
      resolve(path) !== path ||
      resolve(target) !== target
    )
      throw new Error("原检查namespace链接需要准确绝对路径");
    const parent = await this.capture(dirname(path), undefined, false);
    if (parent.fact.kind !== "directory") throw new Error("原检查namespace链接parent不是直接目录");
    const before = await this.capture(path, undefined, false);
    if (before.fact.kind !== "absent") throw new Error("原检查namespace链接不是本次新建实体");
    this.#guard();
    await this.#io.io(() =>
      symlink(target, path, process.platform === "win32" && type === "dir" ? "junction" : type),
    );
    this.#guard();
    const actual = await this.capture(path, undefined, false);
    if (actual.fact.kind !== "symlink") throw new Error("原检查namespace链接原实体未确认");
    return actual.fact;
  }
  async copyReadonlyFile(source: HuntCheckInput, path: string): Promise<HuntCheckInput> {
    this.#guard();
    if (
      !this.#issued.has(source) ||
      source.kind !== "file" ||
      source.bytes > 32 * 1024 * 1024 ||
      source.version === null
    )
      throw new Error("检查namespace副本缺同原owner完整获准file事实");
    const read = await this.capture(source.path, 32 * 1024 * 1024, true);
    if (
      read.bytes === undefined ||
      read.fact.kind !== source.kind ||
      read.fact.version !== source.version ||
      read.fact.bytes !== source.bytes ||
      read.fact.sha256 !== source.sha256
    )
      throw new Error("原namespace复制源版本/内容变化");
    const metadata: unknown = JSON.parse(source.version);
    if (
      !Array.isArray(metadata) ||
      metadata.length !== 9 ||
      typeof metadata[4] !== "string" ||
      !/^[0-9]+$/u.test(metadata[4])
    )
      throw new Error("原namespace文件mode无同捕获事实");
    const mode = Number(BigInt(metadata[4]) & 0o777n);
    const report = await this.createReport(path, mode);
    for (let at = 0; at < read.bytes.length; at += 65536)
      await report.append(read.bytes.subarray(at, at + 65536));
    const firstClose = report.close();
    const closed = await firstClose;
    if (closed.bytes !== source.bytes || closed.sha256 !== source.sha256)
      throw new Error("原namespace wx副本完整字节未闭合");
    await this.verify(source);
    const target = (await this.capture(path, undefined, false)).fact;
    if (target.kind !== "file" || target.bytes !== source.bytes || target.sha256 !== source.sha256)
      throw new Error("原namespace副本FD事实不匹配");
    return target;
  }
  async createReport(path: string, mode = 0o600): Promise<HuntCheckReport> {
    this.#guard();
    if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777)
      throw new Error("原检查wx file mode越界");
    const held = await this.#io.acquire(() =>
      open(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        mode,
      ),
    );
    if (this.#revoked) this.#requestClose(held);
    const file = this.#file(held);
    const first = await this.#io.io(() => file.stat({ bigint: true }));
    if (!first.isFile() || first.nlink !== 1n || first.size !== 0n)
      throw new Error("检查报告不是本次wx原实体");
    return new HuntCheckReport({
      path,
      file,
      version: version(first),
      guard: () => this.#guard(),
      io: (operation) => this.#io.io(operation),
      close: () => this.#io.close(held),
    });
  }
  finish(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#revoked = true;
    for (const held of this.#held) this.#requestClose(held);
    this.#closing = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.#held].map((held) => this.#io.close(held)));
      await Promise.allSettled([...this.#operations]);
      this.deps.signal.removeEventListener("abort", this.#abort);
      this.assertSettled();
    });
    return this.#closing;
  }
  assertSettled(): void {
    this.#io.assertSettled(undefined, undefined);
  }
}

/** One host report FD holds complete raw bytes; it never reconstructs a truncated display. */
export class HuntCheckReport {
  #pending: Promise<void> = Promise.resolve();
  #offset = 0;
  #acceptedBytes = 0;
  #failure: unknown;
  #hasFailure = false;
  #closing:
    Promise<Readonly<{ path: string; bytes: number; sha256: string; version: string }>> | undefined;
  readonly #hash = createHash("sha256");
  constructor(
    private readonly refs: {
      path: string;
      file: FileHandle;
      version: string;
      guard: () => void;
      io: <T>(operation: () => Promise<T>) => Promise<T>;
      close: () => Promise<void>;
    },
  ) {}
  append(raw: Buffer): Promise<void> {
    this.refs.guard();
    if (this.#closing !== undefined) throw new Error("原报告已关闭准入");
    const bytes = Buffer.from(raw);
    if (bytes.length > 64 * 1024 || this.#acceptedBytes + bytes.length > 32 * 1024 * 1024)
      throw new Error("检查原完整报告超过保留预算，不能采用截断结果");
    this.#acceptedBytes += bytes.length;
    const original = this.#pending.then(async () => {
      this.refs.guard();
      let offset = 0;
      while (offset < bytes.length) {
        const result = await this.refs.io(() =>
          this.refs.file.write(bytes, offset, bytes.length - offset, this.#offset + offset),
        );
        this.refs.guard();
        if (
          !Number.isSafeInteger(result.bytesWritten) ||
          result.bytesWritten < 1 ||
          result.bytesWritten > bytes.length - offset
        )
          throw new Error("检查原报告完整写入未确认");
        offset += result.bytesWritten;
      }
      this.#hash.update(bytes);
      this.#offset += bytes.length;
    });
    this.#pending = original;
    void original.catch((error: unknown) => {
      if (!this.#hasFailure) this.#failure = error;
      this.#hasFailure = true;
    });
    return original;
  }
  close(): Promise<Readonly<{ path: string; bytes: number; sha256: string; version: string }>> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closing = Promise.resolve().then(async () => {
      try {
        await this.#pending;
        this.refs.guard();
        await this.refs.io(() => this.refs.file.sync());
        const stat = await this.refs.io(() => this.refs.file.stat({ bigint: true }));
        const original = JSON.parse(this.refs.version);
        const current = JSON.parse(version(stat));
        if (
          !Array.isArray(original) ||
          !Array.isArray(current) ||
          original.slice(0, 6).join(":") !== current.slice(0, 6).join(":") ||
          !stat.isFile() ||
          stat.nlink !== 1n ||
          stat.size !== BigInt(this.#offset)
        )
          throw new Error("检查报告原实体/完整字节数已变化");
        const digest = this.#hash.digest("hex");
        const check = createHash("sha256"),
          buffer = Buffer.alloc(64 * 1024);
        let offset = 0;
        while (offset < this.#offset) {
          const size = Math.min(buffer.length, this.#offset - offset);
          const result = await this.refs.io(() => this.refs.file.read(buffer, 0, size, offset));
          if (
            !Number.isSafeInteger(result.bytesRead) ||
            result.bytesRead < 1 ||
            result.bytesRead > size
          )
            throw new Error("检查报告原完整字节终核未确认");
          check.update(buffer.subarray(0, result.bytesRead));
          offset += result.bytesRead;
        }
        const after = await this.refs.io(() => this.refs.file.stat({ bigint: true }));
        const named = await this.refs.io(() => lstat(this.refs.path, { bigint: true }));
        if (
          version(named) !== version(after) ||
          named.isSymbolicLink() ||
          version(after) !== version(stat) ||
          check.digest("hex") !== digest
        )
          throw new Error("检查报告原内容/版本终核失败");
        await this.refs.close();
        return Object.freeze({
          path: this.refs.path,
          bytes: this.#offset,
          sha256: digest,
          version: version(after),
        });
      } catch (error) {
        if (!this.#hasFailure) this.#failure = error;
        this.#hasFailure = true;
        throw error;
      } finally {
        try {
          await this.refs.close();
        } catch (error) {
          throw !this.#hasFailure
            ? error
            : new AggregateError([this.#failure, error], "原报告及首次close失败", {
                cause: this.#failure,
              });
        }
      }
    });
    return this.#closing;
  }
}
