import { randomUUID } from "node:crypto";
import { realpath as callbackRealpath } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ModelRequestLogEvent, ModelRequestLogObserver } from "@codant/core/model";
import {
  assertPrivateRuntimePath,
  createWindowsRuntimeLogObject,
  filesystemPathKey,
  usesNativeWindowsPrivateStorage,
  WindowsPrivateStoragePins,
} from "@codant/core/platform";
import { assertRuntimeAncestorIntegrity } from "@codant/core/runtime-ancestor-integrity";
import {
  logRecordSchema,
  memoryDiagnosticSchema,
  shutdownDiagnosticSchema,
} from "./log-protocol.js";
import type {
  LogRecord,
  DaemonLogCode,
  LogKind,
  LogStatusResponse,
  NetworkLogRecord,
  LogListParams,
  LogListResponse,
  LogReadParams,
  LogReadResponse,
  ShutdownDiagnostic,
} from "./log-protocol.js";
import { LogReader } from "./log-reader.js";
import { memoryDetailRecordSchema, memoryDetailSchema } from "./memory-detail-schema.js";

const SEGMENT_BYTES = 8 * 1024 * 1024;
const QUEUE_BYTES = 1024 * 1024;
// Bun's promise realpath drops the separator from a Windows volume root.
const nativeDirectoryRealpath = promisify(callbackRealpath.native);
interface Segment {
  handle: FileHandle;
  day: string;
  bytes: number;
  original?: {
    path: string;
    facts: BigIntStats;
    directories: readonly PrivateDirectory[];
  };
}
interface RecordWrite {
  kind: LogKind | "memory-detail";
  day: string;
  bytes: Buffer;
  detailRunId?: string;
  shutdown?: ShutdownDiagnostic;
}
type PrivateDirectory = Readonly<{ path: string; facts: BigIntStats; ancestor?: true }>;
class MemoryDetailCollisionError extends Error {}

function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    (a.nlink === b.nlink || (a.isDirectory() && b.isDirectory()))
  );
}

async function verifiedDirectory(path: string, ancestor = false): Promise<PrivateDirectory> {
  const before = await lstat(path, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("Unsafe log directory");
  if (filesystemPathKey(await nativeDirectoryRealpath(path)) !== filesystemPathKey(path))
    throw new Error("Log directory path changed");
  if (ancestor) await assertRuntimeAncestorIntegrity(path, before);
  else await assertPrivateRuntimePath(path, before);
  const after = await lstat(path, { bigint: true });
  if (!after.isDirectory() || after.isSymbolicLink() || !sameObject(before, after))
    throw new Error("Log directory identity changed");
  return { path, facts: after, ...(ancestor ? { ancestor: true } : {}) };
}

async function privateDirectory(path: string): Promise<PrivateDirectory> {
  return verifiedDirectory(path);
}

async function verifyPrivateDirectories(directories: readonly PrivateDirectory[]): Promise<void> {
  for (const directory of directories) {
    const current = await verifiedDirectory(directory.path, directory.ancestor === true);
    if (!sameObject(directory.facts, current.facts)) throw new Error("Log directory changed");
  }
}

/** Create missing data-root components only after checking their original ancestors. */
async function privateRoot(path: string): Promise<PrivateDirectory[]> {
  if (
    !isAbsolute(path) ||
    /^\\\\(?!\?\\[a-z]:\\)/iu.test(path) ||
    filesystemPathKey(resolve(path)) !== filesystemPathKey(path)
  )
    throw new Error("Log data root is not an absolute canonical path");
  const ancestors: string[] = [];
  for (let current = dirname(path); current !== path; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) break;
  }
  const directories: PrivateDirectory[] = [];
  for (const current of ancestors.reverse()) {
    await verifyPrivateDirectories(directories);
    try {
      await lstat(current, { bigint: true });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (creation) {
        if (!(creation instanceof Error && "code" in creation && creation.code === "EEXIST"))
          throw creation;
      }
    }
    await verifyPrivateDirectories(directories);
    directories.push(await verifiedDirectory(current, true));
  }
  await verifyPrivateDirectories(directories);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  await verifyPrivateDirectories(directories);
  directories.push(await privateDirectory(path));
  return directories;
}

/** One bounded host queue; physical writes, sync and close never enter model admission. */
export class RuntimeLogs {
  readonly directory: string;
  readonly runtimeId: string;
  readonly modelObserver: ModelRequestLogObserver;
  readonly #root: string;
  readonly #report = process.stderr.write.bind(process.stderr);
  #observerFailures: (() => number) | undefined;
  readonly #reader: LogReader;
  #queries: Promise<unknown> = Promise.resolve();
  readonly #segments = new Map<string, Segment>();
  readonly #startupPins = new WindowsPrivateStoragePins();
  #creation: ReturnType<typeof createWindowsRuntimeLogObject> | undefined;
  readonly #queue: RecordWrite[] = [];
  #bytes = 0;
  #sequence = 0;
  #confirmed = 0;
  #dropped = 0;
  #unconfirmed = 0;
  #failure: unknown;
  #detailFailure: unknown;
  #detailBlocked = false;
  #invalid = false;
  #state: "open" | "closing" | "close_failed" | "closed" = "open";
  #writing: Promise<void> | undefined;
  #closing: Promise<void> | undefined;

  constructor(root: string, runtimeId = randomUUID()) {
    if (!/^[a-f0-9-]{36}$/u.test(runtimeId)) throw new Error("Invalid runtime log identity");
    this.#root = root;
    this.#reader = new LogReader(root);
    this.directory = join(root, "logs");
    this.runtimeId = runtimeId;
    this.modelObserver = Object.freeze({
      runtimeId,
      emit: (event: Readonly<ModelRequestLogEvent>) => {
        this.#record("model", event);
      },
    });
  }

  observeFailures(source: () => number): void {
    this.#observerFailures = source;
  }
  daemon(code: DaemonLogCode, bytes?: number): void {
    this.#record("daemon", {
      version: 1,
      source: "daemon",
      runtimeId: this.runtimeId,
      atMs: Date.now(),
      code,
      ...(bytes === undefined ? {} : { bytes }),
    });
  }
  memoryDiagnostic(diagnostic: unknown): void {
    const parsed = memoryDiagnosticSchema.safeParse(diagnostic);
    if (!parsed.success) {
      this.#invalid = true;
      this.#dropped++;
      return;
    }
    this.#record("daemon", {
      version: 1,
      source: "daemon",
      runtimeId: this.runtimeId,
      atMs: Date.now(),
      code: "diagnostic",
      diagnostic: parsed.data,
    });
  }
  memoryDetail(diagnostic: unknown): void {
    if (this.#state !== "open" || this.#failure !== undefined || this.#detailBlocked) {
      this.#dropped++;
      return;
    }
    try {
      const value = memoryDetailRecordSchema.parse({
        version: 1,
        source: "memory-detail",
        runtimeId: this.runtimeId,
        atMs: Date.now(),
        ...memoryDetailSchema.parse(diagnostic),
      });
      const bytes = Buffer.from(JSON.stringify(value) + "\n", "utf8");
      if (bytes.length > 8192) throw new Error("Memory detail exceeds budget");
      this.#enqueue({
        kind: "memory-detail",
        day: new Date(value.atMs).toISOString().slice(0, 10),
        detailRunId: value.runId,
        bytes,
      });
    } catch {
      this.#invalid = true;
      this.#dropped++;
    }
  }
  shutdownDiagnostic(diagnostic: unknown): void {
    try {
      const parsed = shutdownDiagnosticSchema.safeParse(diagnostic);
      if (!parsed.success) {
        this.#invalid = true;
        this.#dropped++;
        return;
      }
      if (
        !this.#record("daemon", {
          version: 1,
          source: "daemon",
          runtimeId: this.runtimeId,
          atMs: Date.now(),
          code: "diagnostic",
          diagnostic: parsed.data,
        })
      )
        this.#reportShutdown(parsed.data);
    } catch {
      // A diagnostic boundary must not replace the original shutdown failure.
      this.#invalid = true;
      this.#dropped++;
    }
  }
  #reportShutdown(diagnostic: ShutdownDiagnostic): void {
    try {
      this.#report(JSON.stringify(diagnostic) + "\n");
    } catch {
      // Keep the original resource error even when stderr cannot accept the safe projection.
    }
  }
  network(record: Omit<NetworkLogRecord, "version" | "runtimeId" | "source">): void {
    this.#record("network", {
      version: 1,
      source: "network",
      runtimeId: this.runtimeId,
      ...record,
    });
  }
  #record(kind: LogKind, record: LogRecord): boolean {
    if (this.#state !== "open" || this.#failure !== undefined) {
      this.#dropped++;
      return false;
    }
    try {
      const value = logRecordSchema.parse(record);
      if (value.runtimeId !== this.runtimeId) throw new Error("Foreign log runtime");
      const bytes = Buffer.from(JSON.stringify(value) + "\n", "utf8");
      if (bytes.length > 8192) throw new Error("Log record exceeds budget");
      return this.#enqueue({
        kind,
        day: new Date(value.atMs).toISOString().slice(0, 10),
        bytes,
        ...(value.source === "daemon" && value.diagnostic?.component === "shutdown"
          ? { shutdown: value.diagnostic }
          : {}),
      });
    } catch {
      this.#invalid = true;
      this.#dropped++;
      return false;
    }
  }
  #enqueue(next: RecordWrite): boolean {
    if (this.#queue.length >= 1024 || this.#bytes + next.bytes.length > QUEUE_BYTES) {
      this.#dropped++;
      return false;
    }
    this.#queue.push(next);
    this.#bytes += next.bytes.length;
    this.#start();
    return true;
  }
  #start(): void {
    if (this.#writing !== undefined) return;
    const operation = Promise.resolve()
      .then(async () => {
        while (this.#queue.length > 0 && this.#failure === undefined) {
          const next = this.#queue[0];
          if (next === undefined) break;
          if (next.kind === "memory-detail" && this.#detailBlocked) {
            this.#dropped++;
            this.#queue.shift();
            this.#bytes -= next.bytes.length;
            continue;
          }
          try {
            await this.#writeWithPins(next);
            this.#confirmed++;
          } catch (error) {
            if (next.kind === "memory-detail") {
              this.#detailFailure = error;
              if (!(error instanceof MemoryDetailCollisionError)) this.#detailBlocked = true;
            } else this.#failure = error;
            if (error instanceof MemoryDetailCollisionError) this.#dropped++;
            else this.#unconfirmed++;
            if (next.shutdown !== undefined) this.#reportShutdown(next.shutdown);
            try {
              this.#report(
                "日志写入失败；原文件保留。请使用 codant logs status 查看遗漏和未确认数。\n",
              );
            } catch {
              /* Keep the original file owner even without a terminal. */
            }
          }
          this.#queue.shift();
          this.#bytes -= next.bytes.length;
        }
        if (this.#failure !== undefined) {
          for (const next of this.#queue)
            if (next.shutdown !== undefined) this.#reportShutdown(next.shutdown);
          this.#dropped += this.#queue.length;
          this.#queue.length = 0;
          this.#bytes = 0;
        }
      })
      .finally(() => {
        if (this.#writing === operation) this.#writing = undefined;
        if (this.#queue.length > 0 && this.#failure === undefined) this.#start();
      });
    this.#writing = operation;
  }
  async #writeWithPins(next: RecordWrite): Promise<void> {
    try {
      await this.#write(next);
    } catch (error) {
      try {
        this.#startupPins.close();
      } catch (close) {
        throw new AggregateError([error, close], "Original log write and storage close failed", {
          cause: error,
        });
      }
      throw error;
    }
    this.#startupPins.close();
  }

  async #createWindows(path: string, parent: PrivateDirectory, directory: boolean) {
    const assertCurrent = () => {
      if (this.#state === "closed" || this.#state === "close_failed")
        throw new Error("Original log writer has stopped");
    };
    assertCurrent();
    if (this.#creation !== undefined || dirname(path) !== parent.path)
      throw new Error("Original log creation or parent identity is unconfirmed");
    if (!directory) this.#startupPins.pin(parent.path, parent.facts, true);
    const original = createWindowsRuntimeLogObject(path, parent.facts, assertCurrent);
    this.#creation = original;
    let receipt: Awaited<typeof original.ready>;
    try {
      receipt = await original.ready;
      original.assertSettled();
    } catch (error) {
      if (original.hasClosedNameCollision(error)) {
        this.#creation = undefined;
        return undefined;
      }
      try {
        original.assertSettled();
        this.#creation = undefined;
      } catch {
        // The original helper stays owned for shutdown when its first close is unconfirmed.
      }
      throw error;
    }
    this.#creation = undefined;
    const identity = { dev: BigInt(receipt.dev), ino: BigInt(receipt.ino) };
    this.#startupPins.pin(path, identity, directory);
    return identity;
  }

  async #directory(path: string, parents: readonly PrivateDirectory[]): Promise<PrivateDirectory> {
    await verifyPrivateDirectories(parents);
    let identity: { dev: bigint; ino: bigint } | undefined;
    if (usesNativeWindowsPrivateStorage()) {
      try {
        await lstat(path);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        const parent = parents.at(-1);
        if (parent === undefined) throw new Error("Missing original log directory parent");
        identity = await this.#createWindows(path, parent, true);
      }
    } else {
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
    }
    await verifyPrivateDirectories(parents);
    const directory = await privateDirectory(path);
    if (
      identity !== undefined &&
      (directory.facts.dev !== identity.dev || directory.facts.ino !== identity.ino)
    )
      throw new Error("New log directory identity changed after creation");
    return directory;
  }

  async #openSegment(
    path: string,
    key: string,
    day: string,
    directories: readonly PrivateDirectory[],
    detail = false,
  ): Promise<Segment> {
    let identity: { dev: bigint; ino: bigint } | undefined;
    if (usesNativeWindowsPrivateStorage()) {
      const parent = directories.at(-1);
      if (parent === undefined) throw new Error("Missing original log file parent");
      identity = await this.#createWindows(path, parent, false);
      if (identity === undefined) {
        if (detail) throw new MemoryDetailCollisionError("Memory detail already exists");
        throw new Error("Log segment already exists");
      }
    }
    let handle: FileHandle;
    try {
      handle = await open(path, identity === undefined ? "wx" : "r+", 0o600);
    } catch (error) {
      if (detail && error instanceof Error && "code" in error && error.code === "EEXIST")
        throw new MemoryDetailCollisionError("Memory detail already exists");
      throw error;
    }
    const segment: Segment = { handle, day, bytes: 0 };
    this.#segments.set(key, segment);
    const facts = await handle.stat({ bigint: true });
    if (identity !== undefined && (facts.dev !== identity.dev || facts.ino !== identity.ino))
      throw new Error("New log file identity changed after creation");
    segment.original = { path, facts, directories };
    return segment;
  }
  async #verifySegment(segment: Segment): Promise<void> {
    const original = segment.original;
    if (original === undefined) throw new Error("Original log segment was not verified");
    await verifyPrivateDirectories(original.directories);
    const descriptor = await segment.handle.stat({ bigint: true });
    const named = await lstat(original.path, { bigint: true });
    if (
      !descriptor.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      descriptor.nlink !== 1n ||
      named.nlink !== 1n ||
      descriptor.size !== BigInt(segment.bytes) ||
      named.size !== descriptor.size ||
      !sameObject(original.facts, descriptor) ||
      !sameObject(descriptor, named) ||
      filesystemPathKey(await realpath(original.path)) !== filesystemPathKey(original.path)
    )
      throw new Error("Original log segment identity or length changed");
    await assertPrivateRuntimePath(original.path, descriptor, segment.handle.fd);
    const after = await segment.handle.stat({ bigint: true });
    const afterName = await lstat(original.path, { bigint: true });
    if (
      !sameObject(descriptor, after) ||
      !sameObject(after, afterName) ||
      after.size !== descriptor.size ||
      afterName.size !== descriptor.size
    )
      throw new Error("Original log segment changed during privacy checks");
  }
  async #write(next: RecordWrite): Promise<void> {
    if (next.kind === "memory-detail") {
      await this.#writeMemoryDetail(next);
      return;
    }
    let segment = this.#segments.get(next.kind);
    if (
      segment &&
      (segment.day !== next.day || segment.bytes + next.bytes.length > SEGMENT_BYTES)
    ) {
      await this.#verifySegment(segment);
      await segment.handle.sync();
      await segment.handle.close();
      this.#segments.delete(next.kind);
      segment = undefined;
    }
    if (segment === undefined) {
      const directories = await privateRoot(this.#root);
      directories.push(await this.#directory(this.directory, directories));
      const dayDirectory = join(this.directory, next.day);
      directories.push(await this.#directory(dayDirectory, directories));
      const sequence = String(++this.#sequence).padStart(10, "0");
      if (sequence.length !== 10) throw new Error("Log segment sequence exhausted");
      const path = join(dayDirectory, `${next.kind}-${this.runtimeId}-${sequence}.jsonl`);
      segment = await this.#openSegment(path, next.kind, next.day, directories);
    }
    await this.#verifySegment(segment);
    let offset = 0;
    while (offset < next.bytes.length) {
      const result = await segment.handle.write(
        next.bytes,
        offset,
        next.bytes.length - offset,
        segment.bytes,
      );
      if (result.bytesWritten <= 0) throw new Error("Log write made no progress");
      offset += result.bytesWritten;
      segment.bytes += result.bytesWritten;
    }
    await segment.handle.sync();
    await this.#verifySegment(segment);
  }
  async #writeMemoryDetail(next: RecordWrite): Promise<void> {
    const runId = next.detailRunId;
    if (runId === undefined || !isAbsolute(this.#root) || resolve(this.#root) !== this.#root)
      throw new Error("Invalid memory detail destination");
    const directories: PrivateDirectory[] = [await privateDirectory(this.#root)];
    for (const path of [
      this.directory,
      join(this.directory, "memory-details"),
      join(this.directory, "memory-details", runId.slice(0, 2)),
    ]) {
      directories.push(await this.#directory(path, directories));
    }
    await verifyPrivateDirectories(directories);
    const bucket = directories[3];
    if (bucket === undefined) throw new Error("Missing memory detail directory");
    const path = join(bucket.path, `${runId}.jsonl`);
    const key = `memory-detail:${runId}`;
    const segment = await this.#openSegment(path, key, next.day, directories, true);
    const handle = segment.handle;
    await this.#verifySegment(segment);
    while (segment.bytes < next.bytes.length) {
      const result = await handle.write(
        next.bytes,
        segment.bytes,
        next.bytes.length - segment.bytes,
        segment.bytes,
      );
      if (result.bytesWritten <= 0) throw new Error("Memory detail write made no progress");
      segment.bytes += result.bytesWritten;
    }
    await handle.sync();
    await this.#verifySegment(segment);
    await handle.close();
    this.#segments.delete(key);
  }
  status(): LogStatusResponse {
    return {
      mode: "online",
      runtimeId: this.runtimeId,
      directory: this.directory,
      legacyFile: join(this.#root, "run", "daemon.log"),
      legacyFormat: "original-stderr-preserved",
      state:
        this.#state !== "open"
          ? this.#state
          : this.#failure !== undefined || this.#detailFailure !== undefined || this.#invalid
            ? "failed"
            : this.#queue.length
              ? "pending"
              : "ready",
      observerFailures: this.#observerFailures?.() ?? 0,
      confirmed: this.#confirmed,
      dropped: this.#dropped,
      pending: this.#queue.length,
      unconfirmed: this.#unconfirmed,
      reason:
        this.#failure !== undefined || this.#detailFailure !== undefined
          ? "io_failed"
          : this.#invalid
            ? "invalid_record"
            : "none",
    };
  }
  get physicallyClosed(): boolean {
    return this.#state === "closed";
  }
  #query<T>(read: () => Promise<T>): Promise<T> {
    if (this.#state !== "open") return Promise.reject(new Error("日志查询准入已关闭。"));
    const query = this.#queries.then(read);
    this.#queries = query.catch(() => undefined);
    return query;
  }
  list(params: LogListParams): Promise<LogListResponse> {
    return this.#query(() => this.#reader.list(params));
  }
  read(params: LogReadParams): Promise<LogReadResponse> {
    return this.#query(() => this.#reader.read(params));
  }
  async drain(): Promise<void> {
    while (this.#writing !== undefined || this.#queue.length > 0) {
      if (this.#writing === undefined) this.#start();
      await this.#writing;
    }
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#state = "closing";
    const operation = Promise.resolve()
      .then(async () => {
        await this.drain();
        const failures: unknown[] = [];
        await this.#queries;
        if (this.#creation !== undefined) {
          try {
            await this.#creation.drain();
            this.#creation = undefined;
          } catch (error) {
            failures.push(error);
          }
        }
        try {
          this.#startupPins.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          await this.#reader.close();
        } catch (error) {
          failures.push(error);
        }
        for (const [kind, segment] of this.#segments) {
          try {
            await segment.handle.sync();
            await segment.handle.close();
            this.#segments.delete(kind);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) {
          this.#state = "close_failed";
          try {
            this.#report("日志原文件关闭未确认；保留原资源，不声明已完整退出。\n");
          } catch {
            /* The retained owner and its close capability remain observable to the host. */
          }
          throw new AggregateError(failures, "日志原文件关闭尚未确认");
        }
        this.#state = "closed";
      })
      .finally(() => {
        if (this.#closing === operation) this.#closing = undefined;
      });
    this.#closing = operation;
    return operation;
  }
}
