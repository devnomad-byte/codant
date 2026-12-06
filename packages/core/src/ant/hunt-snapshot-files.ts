import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import type { GitFileInput } from "./hunt-snapshot-inputs.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { Held, HuntSnapshotIO } from "./hunt-snapshot-io.js";

type Facts = SnapshotEntry["facts"];
export type GitObjectStreamInput = Readonly<{
  kind: "object-stream";
  payloadName: string;
  boundary: () => Promise<void>;
}>;
type FileRefs = {
  physical: HuntSnapshotIO;
  acquireFile?: (path: string, operation: () => Promise<FileHandle>) => Promise<Held>;
  payloads: Map<string, Facts>;
  dir: () => string;
  boundary: (path: string) => Promise<void>;
  same: (before: Facts, after: Facts) => boolean;
  checkManaged: () => Promise<void>;
  metadata: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  sourceBytes: () => number;
  addSourceBytes: (bytes: number) => void;
  nextPayloadName: () => string;
  limits: { fileBytes: number; sourceBytes: number };
};

/** Source/payload reads borrow the original Snapshot FD registry, byte count and first-close facts. */
export class HuntSnapshotFiles {
  constructor(private readonly refs: FileRefs) {}

  #open(path: string, flags: string | number, mode?: number): Promise<Held> {
    const operation = () => open(path, flags, mode);
    return this.refs.acquireFile?.(path, operation) ?? this.refs.physical.acquire(operation);
  }

  async #checkFile(
    path: string,
    file: FileHandle,
    original: BigIntStats,
    input?: Pick<GitFileInput, "boundary">,
  ): Promise<void> {
    if (input === undefined) await this.refs.boundary(path);
    else await input.boundary();
    const descriptor = await this.refs.physical.io(() => file.stat({ bigint: true }));
    const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    if (
      !descriptor.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      !this.refs.same(original, descriptor) ||
      !this.refs.same(original, named) ||
      filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
        filesystemPathKey(path)
    )
      throw new Error("原源FD、名称实体、模式或版本变化，未读取外部字节");
  }

  async file(
    path: string,
    original: BigIntStats,
    input?: GitFileInput | GitObjectStreamInput,
  ): Promise<{ path: string; bytes: number; sha256: string }> {
    const objectStream = input !== undefined && "kind" in input;
    const limit = objectStream ? this.refs.limits.sourceBytes : this.refs.limits.fileBytes;
    if (
      objectStream &&
      (!/^object-input-[0-9]+\.blob$/u.test(input.payloadName) || input.payloadName.length > 64)
    )
      throw new Error("原object stream缺issuer固定wx文件名");
    if (
      original.size < 0n ||
      original.size > BigInt(limit) ||
      ((input === undefined || objectStream) &&
        original.size + BigInt(this.refs.sourceBytes()) > BigInt(this.refs.limits.sourceBytes))
    )
      throw new RangeError("完整基线超过32MiB单文件或2GiB输入预算，未截断");
    if (input === undefined) await this.refs.boundary(path);
    else await input.boundary();
    const source = await this.#open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    let payload: Held | undefined;
    let failure: unknown;
    const destination = join(
      this.refs.dir(),
      input === undefined
        ? this.refs.nextPayloadName()
        : "kind" in input
          ? input.payloadName
          : "git-input-" + input.purpose + ".blob",
    );
    try {
      this.refs.metadata(Buffer.byteLength(destination));
      const file = source.handle as FileHandle;
      await this.#checkFile(path, file, original, input);
      await this.refs.checkManaged();
      payload = await this.#open(destination, "wx+", 0o600);
      const output = payload.handle as FileHandle;
      const outputFacts = await this.refs.physical.io(() => output.stat({ bigint: true }));
      if (!outputFacts.isFile() || outputFacts.nlink !== 1n || outputFacts.size !== 0n)
        throw new Error("原排他payload FD实体未确认");
      await this.refs.physical.io(() =>
        assertPrivateRuntimePath(destination, outputFacts, output.fd),
      );
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let used = 0;
      for (;;) {
        await this.#checkFile(path, file, original, input);
        const size = Math.min(buffer.length, limit + 1 - used);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, used));
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > size)
          throw new Error("原源短读长度无效");
        if (bytesRead === 0) break;
        if (
          used + bytesRead > limit ||
          ((input === undefined || "kind" in input) &&
            this.refs.sourceBytes() + bytesRead > this.refs.limits.sourceBytes)
        )
          throw new RangeError("原实际输入超预算，部分payload保留");
        let written = 0;
        while (written < bytesRead) {
          await this.refs.checkManaged();
          const { bytesWritten } = await this.refs.physical.io(() =>
            output.write(buffer, written, bytesRead - written, used + written),
          );
          if (
            !Number.isSafeInteger(bytesWritten) ||
            bytesWritten < 1 ||
            bytesWritten > bytesRead - written
          )
            throw new Error("原payload短写长度无效");
          written += bytesWritten;
        }
        hash.update(buffer.subarray(0, bytesRead));
        used += bytesRead;
        if (input === undefined || "kind" in input) this.refs.addSourceBytes(bytesRead);
        else input.bytes.set(buffer.subarray(0, bytesRead), used - bytesRead);
      }
      await this.#checkFile(path, file, original, input);
      if (BigInt(used) !== original.size) throw new Error("原完整源长度发生变化");
      await this.refs.physical.io(() => output.sync());
      const digest = hash.digest("hex"),
        verify = createHash("sha256");
      let read = 0;
      while (read < used) {
        const size = Math.min(buffer.length, used - read);
        const { bytesRead } = await this.refs.physical.io(() => output.read(buffer, 0, size, read));
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
          throw new Error("原payload完整字节未确认");
        verify.update(buffer.subarray(0, bytesRead));
        read += bytesRead;
      }
      await this.refs.checkManaged();
      const end = await this.refs.physical.io(() => output.stat({ bigint: true }));
      const named = await this.refs.physical.io(() => lstat(destination, { bigint: true }));
      if (
        end.dev !== outputFacts.dev ||
        end.ino !== outputFacts.ino ||
        !end.isFile() ||
        named.dev !== end.dev ||
        named.ino !== end.ino ||
        named.isSymbolicLink() ||
        end.size !== BigInt(used) ||
        !this.refs.same(end, named) ||
        end.nlink !== 1n ||
        end.mode !== outputFacts.mode ||
        end.uid !== outputFacts.uid ||
        verify.digest("hex") !== digest
      )
        throw new Error("原payload完整实体、字节或版本变化");
      await this.refs.physical.io(() => assertPrivateRuntimePath(destination, end, output.fd));
      this.refs.payloads.set(destination, this.refs.facts(end));
      return { path: destination, bytes: used, sha256: digest };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const closed = await Promise.allSettled([
        this.refs.physical.close(source),
        ...(payload === undefined ? [] : [this.refs.physical.close(payload)]),
      ]);
      const errors = closed.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length !== 0)
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), ...errors],
          "原源/payload首次关闭未确认",
        );
    }
  }

  async readConfig(
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ): Promise<{ bytes: number; sha256: string }> {
    await boundary();
    const held = await this.#open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const file = held.handle as FileHandle,
      hash = createHash("sha256"),
      buffer = Buffer.alloc(64 * 1024);
    let used = 0,
      failure: unknown;
    try {
      for (;;) {
        await this.#checkFile(path, file, facts, { boundary });
        const size = Math.min(buffer.length, bytes.length + 1 - used);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, used));
        if (
          !Number.isSafeInteger(bytesRead) ||
          bytesRead < 0 ||
          bytesRead > size ||
          used + bytesRead > bytes.length
        )
          throw new Error("原配置实际短读或完整长度未确认");
        if (bytesRead === 0) break;
        bytes.set(buffer.subarray(0, bytesRead), used);
        hash.update(buffer.subarray(0, bytesRead));
        used += bytesRead;
      }
      await this.#checkFile(path, file, facts, { boundary });
      if (BigInt(used) !== facts.size) throw new Error("原配置长度发生变化");
      return { bytes: used, sha256: hash.digest("hex") };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "原配置读取与首次关闭未确认",
        );
      }
    }
  }
}
