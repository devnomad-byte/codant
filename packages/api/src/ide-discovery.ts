/** Exclusive, private discovery identity; all file operations stay with this bridge owner. */
import { randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import {
  assertPrivateRuntimePath,
  dataRoot,
  filesystemPathKey,
  runtimePaths,
} from "@codant/core/platform";

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function discoveryFailure(error: unknown): Error {
  return error instanceof Error ? error : new Error("IDE discovery failed", { cause: error });
}

async function readBounded(file: FileHandle): Promise<Buffer> {
  const output = Buffer.alloc(4097);
  let offset = 0;
  while (offset < output.length) {
    const { bytesRead } = await file.read(output, offset, output.length - offset, offset);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > output.length - offset) {
      throw new Error("IDE discovery returned an invalid read length");
    }
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset > 4096) throw new Error("IDE discovery exceeds 4 KiB");
  return output.subarray(0, offset);
}

export class IdeDiscovery {
  readonly path: string;
  readonly endpoint: string;
  readonly #root: string;
  readonly #run: string;
  readonly #nonce = randomUUID();
  #directories: Array<{ path: string; facts: BigIntStats }> = [];
  #file: FileHandle | undefined;
  #facts: BigIntStats | undefined;
  #token: string | undefined;
  #expected = Buffer.alloc(0);
  #written = 0;
  #pending: Promise<void> | undefined;
  #reserved = false;
  #stopped = false;
  #release: Promise<void> | undefined;
  #releasePending = false;
  #operationFailure: Error | undefined;
  #originalClose: Promise<void> | undefined;
  #originalClosed = true;

  constructor(dataDirectory?: string) {
    this.#root = dataRoot(dataDirectory);
    const paths = runtimePaths(this.#root);
    this.#run = paths.directory;
    this.path = join(this.#run, `ide-bridge-${this.#nonce}.json`);
    this.endpoint = paths.endpoint;
  }

  get token(): string {
    if (this.#token === undefined || this.#stopped) throw new Error("IDE discovery is not ready");
    return this.#token;
  }

  get physicallyClosed(): boolean {
    return this.#originalClosed && this.#pending === undefined && !this.#releasePending;
  }

  stop(): void {
    this.#stopped = true;
  }

  async reserve(): Promise<void> {
    if (this.#reserved || this.#stopped) throw new Error("IDE discovery cannot be reserved again");
    this.#reserved = true;
    this.#pending = this.#reserve();
    try {
      await this.#pending;
    } catch (error) {
      this.#operationFailure ??= discoveryFailure(error);
      throw this.#operationFailure;
    } finally {
      this.#pending = undefined;
    }
  }

  async #reserve(): Promise<void> {
    for (const path of [this.#root, this.#run]) {
      try {
        await lstat(path, { bigint: true });
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        await mkdir(path, { recursive: true, mode: 0o700 });
      }
      const facts = await this.#checkPath(path);
      if (!facts.isDirectory()) throw new Error("IDE discovery requires a private directory");
      this.#directories.push({ path, facts });
      if (this.#stopped) throw new Error("IDE discovery stopped before reservation");
    }
    await this.#checkDirectories();
    if (this.#stopped) throw new Error("IDE discovery stopped before reservation");
    // wx+ keeps O_EXCL and permits bounded identity reads through the original descriptor.
    this.#file = await open(this.path, "wx+", 0o600);
    this.#originalClosed = false;
    this.#facts = await this.#file.stat({ bigint: true });
    await this.#checkOriginal();
    if (this.#facts.size !== 0n || (await readBounded(this.#file)).length !== 0) {
      throw new Error("IDE discovery reservation was changed before publication");
    }
    if (this.#stopped) throw new Error("IDE discovery stopped before publication");
    this.#token = randomBytes(32).toString("hex");
  }

  async publish(port: number, instanceId: string): Promise<void> {
    if (
      this.#pending !== undefined ||
      this.#file === undefined ||
      this.#token === undefined ||
      this.#stopped ||
      this.#expected.length !== 0
    ) {
      throw new Error("IDE discovery cannot publish this owner");
    }
    if (
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65535 ||
      instanceId.length < 1 ||
      instanceId.length > 128 ||
      /[\x00-\x1f\x7f]/u.test(instanceId)
    ) {
      throw new Error("IDE discovery has an invalid endpoint identity");
    }
    this.#expected = Buffer.from(
      JSON.stringify({
        version: 1,
        port,
        pid: process.pid,
        at: Date.now(),
        instanceId,
        nonce: this.#nonce,
        token: this.#token,
      }) + "\n",
    );
    if (this.#expected.length > 4096) throw new Error("IDE discovery record exceeds 4 KiB");
    this.#pending = this.#publish();
    try {
      await this.#pending;
    } catch (error) {
      this.#operationFailure ??= discoveryFailure(error);
      throw this.#operationFailure;
    } finally {
      this.#pending = undefined;
    }
  }

  async #publish(): Promise<void> {
    const file = this.#file;
    if (file === undefined) throw new Error("IDE discovery lost its original descriptor");
    await this.#checkOriginal();
    if ((await readBounded(file)).length !== 0)
      throw new Error("IDE discovery reservation is no longer empty");
    while (this.#written < this.#expected.length) {
      if (this.#stopped) throw new Error("IDE discovery stopped during publication");
      const remaining = this.#expected.length - this.#written;
      const { bytesWritten } = await file.write(
        this.#expected,
        this.#written,
        remaining,
        this.#written,
      );
      if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 1 || bytesWritten > remaining)
        throw new Error("IDE discovery returned an invalid write length");
      this.#written += bytesWritten;
    }
    await file.sync();
    await this.#checkOriginal();
    if (!(await readBounded(file)).equals(this.#expected) || this.#stopped)
      throw new Error("IDE discovery publication could not be confirmed");
  }

  async #checkPath(path: string, fd?: number): Promise<BigIntStats> {
    const before = await lstat(path, { bigint: true });
    if (filesystemPathKey(await realpath(path)) !== filesystemPathKey(path))
      throw new Error("IDE discovery path contains a link or alias");
    await assertPrivateRuntimePath(path, before, fd);
    const after = await lstat(path, { bigint: true });
    if (
      !sameFile(before, after) ||
      before.mode !== after.mode ||
      before.uid !== after.uid ||
      before.nlink !== after.nlink
    )
      throw new Error("IDE discovery object changed during privacy checks");
    return after;
  }

  async #checkDirectories(): Promise<void> {
    for (const original of this.#directories) {
      if (!sameFile(original.facts, await this.#checkPath(original.path)))
        throw new Error("IDE discovery directory was replaced");
    }
  }

  async #checkOriginal(): Promise<void> {
    await this.#checkDirectories();
    const file = this.#file,
      original = this.#facts;
    if (file === undefined || original === undefined)
      throw new Error("IDE discovery original identity is unknown");
    const descriptor = await file.stat({ bigint: true });
    const path = await this.#checkPath(this.path, file.fd);
    if (!sameFile(original, descriptor) || !sameFile(original, path))
      throw new Error("IDE discovery file was replaced");
    await assertPrivateRuntimePath(this.path, descriptor, file.fd);
  }

  release(): Promise<void> {
    this.stop();
    if (this.#release === undefined) {
      this.#releasePending = true;
      this.#release = this.#finishRelease().finally(() => {
        this.#releasePending = false;
      });
    }
    return this.#release;
  }

  async #finishRelease(): Promise<void> {
    // A pending open/write remains owned; never start another reservation or close it twice.
    if (this.#pending !== undefined) {
      try {
        await this.#pending;
      } catch (error) {
        this.#operationFailure ??= discoveryFailure(error);
      }
    }
    const file = this.#file;
    let failure = this.#operationFailure;
    if (file === undefined) {
      if (failure !== undefined) throw failure;
      return;
    }
    if (failure === undefined) {
      try {
        await this.#checkOriginal();
        if (!(await readBounded(file)).equals(this.#expected.subarray(0, this.#written)))
          throw new Error("IDE discovery content or nonce was changed");
      } catch (error) {
        failure = discoveryFailure(error);
      }
    }
    // Node emits close/fd=-1 before native completion; only this FIRST Promise is evidence.
    try {
      this.#originalClose ??= file.close();
      await this.#originalClose;
      this.#originalClosed = true;
    } catch (error) {
      const closeFailure = discoveryFailure(error);
      throw failure === undefined
        ? closeFailure
        : new AggregateError([failure, closeFailure], "IDE discovery operation and close failed", {
            cause: failure,
          });
    }
    if (failure !== undefined) throw failure;
    // The published record and any later replacement remain untouched at their names.
  }
}
