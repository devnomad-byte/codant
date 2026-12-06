import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  assertPrivateRuntimePath,
  createWindowsInputQueueObject,
  dataRoot,
  filesystemPathKey,
  usesNativeWindowsPrivateStorage,
  WindowsPrivateStoragePins,
} from "@codant/core/platform";

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid
  );
}

function failure(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("Queue file operation failed", { cause: error });
}

/** Construct and retain this owner before open; failed admission can still own an original FD. */
export class SessionQueueFile {
  readonly path: string;
  readonly #root: string;
  readonly #directory: string;
  readonly #directories: Array<{ path: string; facts: BigIntStats }> = [];
  readonly #startupPins = new WindowsPrivateStoragePins();
  #creation: ReturnType<typeof createWindowsInputQueueObject> | undefined;
  #file: FileHandle | undefined;
  #facts: BigIntStats | undefined;
  #opening: Promise<void> | undefined;
  #pending: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #originalClose: Promise<void> | undefined;
  #operationFailure: Error | undefined;
  #closePending = false;
  #ready = false;
  #stopped = false;

  constructor(
    dataDirectory?: string,
    private readonly access: "read-write" | "read-only" = "read-write",
  ) {
    this.#root = dataRoot(dataDirectory);
    this.#directory = join(this.#root, "inputs");
    this.path = join(this.#directory, "input-queue.sqlite");
  }

  get physicallyClosed(): boolean {
    return (
      this.#file === undefined &&
      this.#creation === undefined &&
      this.#startupPins.physicallyClosed &&
      this.#pending === undefined &&
      !this.#closePending
    );
  }

  open(): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("Queue file owner is closed"));
    if (this.#operationFailure !== undefined) return Promise.reject(this.#operationFailure);
    if (this.#pending !== undefined && this.#pending !== this.#opening)
      return Promise.reject(new Error("Queue file verification is still pending"));
    this.#opening ??= this.#own(async () => {
      const readOnly = this.access === "read-only";
      let createdDirectory = false;
      for (const path of [this.#root, this.#directory]) {
        await this.#checkDirectories();
        try {
          await lstat(path, { bigint: true });
        } catch (error) {
          if (
            readOnly ||
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "ENOENT"
          )
            throw error;
          // Do not follow aliases or recursively create an unexamined ancestor chain.
          const parent = dirname(path);
          const facts = await lstat(parent, { bigint: true });
          if (
            !facts.isDirectory() ||
            facts.isSymbolicLink() ||
            filesystemPathKey(await realpath(parent)) !== filesystemPathKey(parent)
          )
            throw new Error("Queue directory parent is not canonical");
          this.#assertOpen();
          if (path === this.#directory && usesNativeWindowsPrivateStorage()) {
            const original = this.#directories[0]?.facts;
            if (original === undefined || !sameObject(original, facts))
              throw new Error("Original queue data root changed before creation");
            await this.#createWindows(path, original, true);
            createdDirectory = true;
          } else await mkdir(path, { mode: 0o700 });
        }
        const facts = await this.#checkPath(path, true);
        this.#directories.push({ path, facts });
        if (readOnly && usesNativeWindowsPrivateStorage())
          this.#startupPins.pin(path, facts, true, "existing");
        this.#assertOpen();
      }
      await this.#checkDirectories();
      await this.#checkSidecars();
      let named: BigIntStats | undefined;
      try {
        named = await lstat(this.path, { bigint: true });
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      if (readOnly) {
        if (named === undefined || named.size === 0n)
          throw new Error("Saved queue database is missing or empty");
        named = await this.#checkPath(this.path, false);
        if (usesNativeWindowsPrivateStorage())
          this.#startupPins.pin(this.path, named, false, "freeze");
      } else if (createdDirectory && named !== undefined) {
        throw new Error("Unexpected database in the newly created queue directory");
      } else if (named === undefined && (createdDirectory || usesNativeWindowsPrivateStorage())) {
        const directory = this.#directories[1]?.facts;
        if (directory === undefined) throw new Error("Original queue directory is unavailable");
        if (!createdDirectory) this.#startupPins.pin(this.#directory, directory, true);
        await this.#createWindows(this.path, directory, false);
        named = await this.#checkPath(this.path, false);
      } else if (named !== undefined) named = await this.#checkPath(this.path, false);
      this.#assertOpen();
      // Either the native exclusive creation is pinned, or the original open is exclusive.
      const flags =
        (readOnly ? constants.O_RDONLY : constants.O_RDWR) |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) |
        (named === undefined ? constants.O_CREAT | constants.O_EXCL : 0);
      this.#file = await open(this.path, flags, 0o600);
      this.#facts = await this.#file.stat({ bigint: true });
      if (
        (named !== undefined && !sameObject(named, this.#facts)) ||
        (named === undefined && this.#facts.size !== 0n)
      )
        throw new Error("Queue file changed during original open");
      await this.#verify();
      this.#assertOpen();
      this.#ready = true;
    });
    return this.#opening;
  }

  async #createWindows(path: string, parent: BigIntStats, directory: boolean): Promise<void> {
    this.#assertOpen();
    const original = createWindowsInputQueueObject(path, parent, () => this.#assertOpen());
    this.#creation = original;
    const receipt = await original.ready;
    original.assertSettled();
    this.#creation = undefined;
    this.#assertOpen();
    // Keep the original identity across both SQLite connections, including their async handoff.
    this.#startupPins.pin(path, { dev: BigInt(receipt.dev), ino: BigInt(receipt.ino) }, directory);
  }

  /** Quiescent SQLite path-open boundary only; this does not authorize a concurrent transaction. */
  verify(): Promise<void> {
    if (!this.#ready || this.#stopped || this.#pending !== undefined || this.#operationFailure)
      return Promise.reject(new Error("Queue file owner is not available for verification"));
    return this.#own(async () => {
      await this.#verify();
      this.#assertOpen();
    });
  }

  #assertOpen(): void {
    if (this.#stopped) throw new Error("Queue file owner stopped during admission");
  }

  #own(operation: () => Promise<void>): Promise<void> {
    const pending = Promise.resolve()
      .then(operation)
      .catch((error: unknown) => {
        this.#ready = false;
        this.#operationFailure ??= failure(error);
        throw this.#operationFailure;
      })
      .finally(() => {
        if (this.#pending === pending) this.#pending = undefined;
      });
    this.#pending = pending;
    void pending.catch(() => undefined);
    return pending;
  }

  async #checkPath(path: string, directory: boolean, fd?: number): Promise<BigIntStats> {
    const before = await lstat(path, { bigint: true });
    if (
      (directory ? !before.isDirectory() : !before.isFile()) ||
      before.isSymbolicLink() ||
      filesystemPathKey(await realpath(path)) !== filesystemPathKey(path)
    )
      throw new Error("Queue storage path is not a canonical ordinary object");
    await assertPrivateRuntimePath(path, before, fd);
    const after = await lstat(path, { bigint: true });
    if (!sameObject(before, after) || before.nlink !== after.nlink)
      throw new Error("Queue storage object changed during privacy checks");
    return after;
  }

  async #checkDirectories(): Promise<void> {
    for (const original of this.#directories)
      if (!sameObject(original.facts, await this.#checkPath(original.path, true)))
        throw new Error("Original queue directory was replaced");
  }

  async #checkSidecars(): Promise<void> {
    for (const name of await readdir(this.#directory)) {
      if (!filesystemPathKey(name).startsWith(filesystemPathKey(basename(this.path) + "-")))
        continue;
      await this.#checkPath(join(this.#directory, name), false);
      // Even an empty/private journal has no confirmed database lineage here. No recovery/delete.
      throw new Error("Queue SQLite sidecar ownership or recovery is unconfirmed");
    }
  }

  async #checkOriginal(): Promise<BigIntStats> {
    await this.#checkDirectories();
    const file = this.#file,
      original = this.#facts;
    if (file === undefined || original === undefined)
      throw new Error("Original queue descriptor is unavailable");
    const descriptor = await file.stat({ bigint: true });
    const named = await this.#checkPath(this.path, false, file.fd);
    await assertPrivateRuntimePath(this.path, descriptor, file.fd);
    const after = await file.stat({ bigint: true });
    if (
      !sameObject(original, descriptor) ||
      !sameObject(original, named) ||
      !sameObject(descriptor, after) ||
      descriptor.nlink !== 1n ||
      after.nlink !== 1n ||
      named.nlink !== 1n
    )
      throw new Error("Original queue file identity or link count changed");
    return after;
  }

  async #verify(): Promise<void> {
    const before = await this.#checkOriginal();
    await this.#checkSidecars();
    const file = this.#file;
    if (file === undefined) throw new Error("Original queue descriptor is unavailable");
    if (before.size !== 0n) {
      if (before.size < 100n) throw new Error("Queue SQLite header is incomplete");
      const header = Buffer.alloc(100);
      let offset = 0;
      while (offset < header.length) {
        const { bytesRead } = await file.read(header, offset, header.length - offset, offset);
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > header.length - offset)
          throw new Error("Queue SQLite header read is unconfirmed");
        offset += bytesRead;
      }
      if (
        !header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")) ||
        header[18] !== 1 ||
        header[19] !== 1
      )
        throw new Error("Queue file is not a confirmed rollback-mode SQLite database");
    }
    await this.#checkSidecars();
    const after = await this.#checkOriginal();
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new Error("Queue file changed during header verification");
  }

  close(): Promise<void> {
    this.#stopped = true;
    this.#ready = false;
    if (this.#closing === undefined) {
      this.#closePending = true;
      this.#closing = this.#finishClose().finally(() => {
        this.#closePending = false;
      });
      void this.#closing.catch(() => undefined);
    }
    return this.#closing;
  }

  drain(): Promise<void> {
    return this.close();
  }

  async #finishClose(): Promise<void> {
    try {
      await this.#pending;
    } catch (error) {
      this.#operationFailure ??= failure(error);
    }
    const closeFailures: Error[] = [];
    if (this.#creation !== undefined) {
      try {
        await this.#creation.drain();
        this.#creation = undefined;
      } catch (error) {
        closeFailures.push(failure(error));
      }
    }
    const file = this.#file;
    if (file !== undefined) {
      try {
        // Only the FIRST native close Promise is evidence; fd=-1/events/retries are not.
        this.#originalClose ??= Promise.resolve().then(() => file.close());
        await this.#originalClose;
        this.#file = undefined;
      } catch (error) {
        closeFailures.push(failure(error));
      }
    }
    if (this.#file === undefined) {
      try {
        this.#startupPins.close();
      } catch (error) {
        closeFailures.push(failure(error));
      }
    }
    if (closeFailures.length !== 0)
      throw new AggregateError(
        [this.#operationFailure, ...closeFailures].filter((item) => item !== undefined),
        "Queue file operation or physical close is unconfirmed",
      );
    if (this.#operationFailure !== undefined) throw this.#operationFailure;
  }
}
