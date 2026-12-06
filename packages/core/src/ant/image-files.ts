import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";

import { MAX_IMAGE_BYTES, MAX_IMAGES_BYTES } from "../model/image.js";
import { sameFileMetadata } from "./file-version.js";
import { ToolReadFailure } from "./tool-read.js";

export class ImageFileFailure extends ToolReadFailure {
  constructor(
    cause: unknown,
    readonly imageFiles: ImageFiles,
    confirmClose?: () => Promise<void>,
  ) {
    super(cause, confirmClose);
    this.name = "ImageFileFailure";
  }
}

interface OwnedImageFile {
  readonly scope: object;
  readonly confirmClose: () => Promise<void>;
  failure?: { readonly cause: unknown };
}

/** Owns pending operations and original FDs; cancellation never substitutes another file. */
export class ImageFiles {
  readonly #handles = new Map<FileHandle, OwnedImageFile>();
  readonly #closing = new Map<FileHandle, Promise<void>>();
  readonly #operations = new Map<Promise<unknown>, object>();
  #readBytes = 0;
  #draining: Promise<unknown[]> | undefined;

  get hasActiveWork(): boolean {
    return this.#operations.size > 0 || this.#handles.size > 0;
  }

  assertSettled(scope: object): void {
    for (const entry of this.#handles.values()) {
      if (entry.scope === scope && entry.failure !== undefined)
        throw new ImageFileFailure(entry.failure.cause, this, entry.confirmClose);
    }
  }

  #track<T>(scope: object, operation: () => Promise<T>): Promise<T> {
    this.assertSettled(scope);
    if (this.#draining !== undefined || this.#handles.size + this.#operations.size >= 64)
      return Promise.reject(new ImageFileFailure(new Error("图片文件正在排空或容量已满。"), this));
    const pending = Promise.resolve().then(operation);
    this.#operations.set(pending, scope);
    const clear = (): void => {
      this.#operations.delete(pending);
    };
    void pending.then(clear, clear);
    return pending;
  }

  async #open(path: string, mode: "r" | "wx", scope: object): Promise<FileHandle> {
    const file = await open(path, mode, mode === "wx" ? 0o600 : undefined);
    this.#handles.set(file, { scope, confirmClose: () => this.#close(file) });
    return file;
  }

  #close(file: FileHandle): Promise<void> {
    const pending = this.#closing.get(file);
    if (pending !== undefined) return pending;
    const entry = this.#handles.get(file);
    if (entry === undefined) return Promise.resolve();
    const closing = Promise.resolve()
      .then(() => file.close())
      .then(
        () => {
          this.#handles.delete(file);
        },
        (cause: unknown) => {
          entry.failure ??= { cause };
          throw cause;
        },
      );
    this.#closing.set(file, closing);
    const clear = (): void => {
      if (this.#closing.get(file) === closing) this.#closing.delete(file);
    };
    void closing.then(clear, clear);
    return closing;
  }

  async #finish(file: FileHandle, primary?: { readonly cause: unknown }): Promise<void> {
    try {
      await this.#close(file);
    } catch (close) {
      const cause =
        primary === undefined
          ? close
          : new AggregateError([primary.cause, close], "图片操作及原文件关闭均未确认。", {
              cause: primary.cause,
            });
      const entry = this.#handles.get(file);
      if (entry !== undefined) entry.failure = { cause };
      throw new ImageFileFailure(cause, this, entry?.confirmClose);
    }
  }

  read(path: string, scope: object, signal?: AbortSignal, expected?: BigIntStats): Promise<Buffer> {
    return this.#track(scope, async () => {
      signal?.throwIfAborted();
      const captured = await lstat(path, { bigint: true });
      if (
        !captured.isFile() ||
        captured.isSymbolicLink() ||
        (expected !== undefined && !sameFileMetadata(expected, captured))
      )
        throw new ImageFileFailure(new Error("图片须为原普通文件，来源已变化。"), this);
      signal?.throwIfAborted();
      const file = await this.#open(path, "r", scope);
      let primary: { readonly cause: unknown } | undefined;
      let charged = 0;
      try {
        signal?.throwIfAborted();
        const before = await file.stat({ bigint: true });
        if (
          !before.isFile() ||
          !sameFileMetadata(captured, before) ||
          before.size < 1n ||
          before.size > BigInt(MAX_IMAGE_BYTES)
        )
          throw new Error("图片身份或大小无效；单图最多5MiB decoded。");
        const size = Number(before.size);
        if (this.#readBytes + size > MAX_IMAGES_BYTES)
          throw new Error("当前图片文件读取超过20MiB容量；请稍后重试。");
        this.#readBytes += size;
        charged = size;
        const raw = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          signal?.throwIfAborted();
          const length = Math.min(64 * 1024, size - offset);
          const { bytesRead } = await file.read(raw, offset, length, offset);
          if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > length)
            throw new Error("原图片文件读取返回长度无效。");
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        const current = await lstat(path, { bigint: true });
        signal?.throwIfAborted();
        if (
          offset !== size ||
          !sameFileMetadata(before, after) ||
          !current.isFile() ||
          current.isSymbolicLink() ||
          !sameFileMetadata(before, current)
        )
          throw new Error("图片在读取期间变化；本轮未交付图片。");
        return raw;
      } catch (cause) {
        primary = { cause };
        throw new ImageFileFailure(cause, this);
      } finally {
        try {
          await this.#finish(file, primary);
        } finally {
          this.#readBytes -= charged;
        }
      }
    });
  }

  write(path: string, bytes: Uint8Array, scope: object, signal?: AbortSignal): Promise<void> {
    return this.#track(scope, async () => {
      signal?.throwIfAborted();
      if (bytes.byteLength < 1 || bytes.byteLength > MAX_IMAGE_BYTES)
        throw new ImageFileFailure(new Error("图片附件须为非空且不超过5MiB。"), this);
      const file = await this.#open(path, "wx", scope);
      let primary: { readonly cause: unknown } | undefined;
      try {
        const initial = await file.stat({ bigint: true });
        if (!initial.isFile() || initial.size !== 0n) throw new Error("原图片附件不是新普通文件。");
        let offset = 0;
        while (offset < bytes.byteLength) {
          signal?.throwIfAborted();
          const length = Math.min(64 * 1024, bytes.byteLength - offset);
          const { bytesWritten } = await file.write(bytes, offset, length, offset);
          if (!Number.isInteger(bytesWritten) || bytesWritten < 1 || bytesWritten > length)
            throw new Error("原图片附件未确认写入进度。");
          offset += bytesWritten;
        }
        await file.sync();
        const current = await file.stat({ bigint: true });
        const currentPath = await lstat(path, { bigint: true });
        signal?.throwIfAborted();
        if (
          !current.isFile() ||
          current.dev !== initial.dev ||
          current.ino !== initial.ino ||
          current.size !== BigInt(bytes.byteLength) ||
          !currentPath.isFile() ||
          currentPath.isSymbolicLink() ||
          !sameFileMetadata(current, currentPath)
        )
          throw new Error("图片附件原身份或写入长度不匹配。");
      } catch (cause) {
        primary = { cause };
        throw new ImageFileFailure(cause, this);
      } finally {
        await this.#finish(file, primary);
      }
    });
  }

  drain(): Promise<unknown[]> {
    if (this.#draining !== undefined) return this.#draining;
    const draining = Promise.resolve().then(async () => {
      const pending = await Promise.allSettled([...this.#operations.keys()]);
      const failures: unknown[] = pending.flatMap((entry) =>
        entry.status === "rejected" ? [entry.reason] : [],
      );
      for (const [file, entry] of this.#handles) {
        try {
          await this.#close(file);
        } catch (cause) {
          failures.push(
            new ImageFileFailure(
              new AggregateError([entry.failure?.cause, cause], "原图片文件仍未确认关闭。", {
                cause: entry.failure?.cause,
              }),
              this,
              entry.confirmClose,
            ),
          );
        }
      }
      return failures;
    });
    this.#draining = draining;
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }
}
