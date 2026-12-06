import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { Dir } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import { originalDirectoryNameBytes } from "./directory-name-bytes.js";
import { sameOwnedFileMetadata as same } from "./file-version.js";
import type { OwnedFileFacts } from "./file-version.js";
import type { Held, HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntSnapshotStorage } from "./hunt-snapshot-storage.js";
import type { WorkspaceDiffPayload } from "./workspace-diff-capture-types.js";

/** Only this capture's private namespace and issued bytes; never revisits live sources. */
export class WorkspaceDiffPrivateChecks {
  constructor(
    private readonly refs: {
      dir: string;
      payloadDir: string;
      sourceSnapshot: () => boolean;
      managed: ReadonlyMap<string, OwnedFileFacts>;
      created: ReadonlyMap<string, OwnedFileFacts>;
      payloads: ReadonlyMap<string, OwnedFileFacts>;
      io: HuntSnapshotIO;
      storage: HuntSnapshotStorage;
      close: (held: Held, failure?: unknown) => Promise<void>;
    },
  ) {}

  async #names(path: string, expected: ReadonlySet<string>): Promise<void> {
    await this.refs.storage.checkManaged();
    const held = await this.refs.io.acquireDirectory(path, () =>
      opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1, recursive: false }),
    );
    const remaining = new Set(expected);
    let failure: unknown;
    try {
      for (;;) {
        await this.refs.storage.checkManaged();
        const entry = await this.refs.io.io(() => (held.handle as Dir).read());
        if (entry === null) break;
        const raw = originalDirectoryNameBytes(entry);
        if (
          raw === undefined ||
          !Buffer.from(raw.toString("ascii"), "ascii").equals(raw) ||
          !remaining.delete(raw.toString("ascii"))
        )
          throw new Error("私有差异capture根或opaque payload名称集合已变化。");
      }
      if (remaining.size !== 0) throw new Error("私有差异capture原payload名称缺失。");
      await this.refs.storage.checkManaged();
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      await this.refs.close(held, failure);
    }
  }

  async namespace(): Promise<void> {
    await this.#names(
      this.refs.dir,
      new Set(this.refs.sourceSnapshot() ? ["payloads", "baseline"] : ["payloads"]),
    );
    await this.#names(
      this.refs.payloadDir,
      new Set(
        [...this.refs.created.keys()].map((path) => path.slice(this.refs.payloadDir.length + 1)),
      ),
    );
  }

  assertRoots(roots: ReadonlyMap<string, OwnedFileFacts>): void {
    for (const [path, original] of this.refs.managed) {
      const current = lstatSync(path, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.mode !== original.mode ||
        current.uid !== original.uid ||
        filesystemPathKey(realpathSync.native(path)) !== filesystemPathKey(path)
      )
        throw new Error("原私有差异父目录或capture实体和权限已变化。");
    }
    for (const [path, original] of roots) {
      const current = lstatSync(path, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        !same(original, current) ||
        filesystemPathKey(realpathSync.native(path)) !== filesystemPathKey(path)
      )
        throw new Error("原私有capture根实体、权限、版本或名称集合已变化。");
    }
  }

  /** Preserve the complete query's original all-payload identity/privacy checks. */
  async payloads(): Promise<void> {
    for (const [path, created] of this.refs.created) {
      const current = await this.refs.io.io(() => lstat(path, { bigint: true }));
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        current.dev !== created.dev ||
        current.ino !== created.ino ||
        current.mode !== created.mode ||
        current.uid !== created.uid ||
        current.nlink !== 1n ||
        current.size < 0n ||
        current.size > BigInt(8 * 1024 * 1024)
      )
        throw new Error("原私有payload实体、owner、模式、nlink或完整预算变化。");
      await this.refs.io.io(() => assertPrivateRuntimePath(path, current));
    }
    for (const [path, original] of this.refs.payloads)
      if (!same(original, await this.refs.io.io(() => lstat(path, { bigint: true }))))
        throw new Error("原差异payload版本变化。");
  }

  /** Re-read both original issued payloads through retained FDs, without live workspace IO. */
  async payload(path: string, proof: WorkspaceDiffPayload): Promise<void> {
    const original = this.refs.payloads.get(path);
    if (
      original === undefined ||
      !Number.isSafeInteger(proof.bytes) ||
      proof.bytes < 0 ||
      proof.bytes > 8 * 1024 * 1024 ||
      original.size !== BigInt(proof.bytes)
    )
      throw new Error("原比较payload缺完整字节预算或同capture版本。");
    await this.refs.storage.checkManaged();
    const held = await this.refs.io.acquire(() => open(path, "r"));
    const file = held.handle as FileHandle;
    let failure: unknown;
    const check = async (): Promise<void> => {
      await this.refs.storage.checkManaged();
      const descriptor = await this.refs.io.io(() => file.stat({ bigint: true }));
      const named = await this.refs.io.io(() => lstat(path, { bigint: true }));
      if (
        !descriptor.isFile() ||
        !named.isFile() ||
        named.isSymbolicLink() ||
        descriptor.nlink !== 1n ||
        !same(original, descriptor) ||
        !same(original, named) ||
        filesystemPathKey(await this.refs.io.io(() => realpath(path))) !== filesystemPathKey(path)
      )
        throw new Error("原比较payload FD、名称、权限、nlink或完整版本变化。");
      await this.refs.io.io(() => assertPrivateRuntimePath(path, descriptor, file.fd));
    };
    try {
      await check();
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (position < proof.bytes) {
        const size = Math.min(buffer.length, proof.bytes - position);
        const result = await this.refs.io.io(() => file.read(buffer, 0, size, position));
        if (
          !Number.isSafeInteger(result.bytesRead) ||
          result.bytesRead < 1 ||
          result.bytesRead > size
        )
          throw new Error("原比较payload完整读取长度无效。");
        hash.update(buffer.subarray(0, result.bytesRead));
        position += result.bytesRead;
      }
      await check();
      if (position !== proof.bytes || hash.digest("hex") !== proof.sha256)
        throw new Error("原比较payload完整字节摘要变化。");
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      await this.refs.close(held, failure);
    }
  }
}
