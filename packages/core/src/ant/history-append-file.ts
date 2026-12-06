import { createHash, randomUUID, type Hash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { ConfigError } from "../model/types.js";
import { sessionGuidancePreparedSchema } from "../context/session-guidance-schema.js";
import type {
  SessionGuidancePrepared,
  SessionGuidanceRecovery,
  SessionHistoryCheckpoint,
} from "../context/session-guidance-schema.js";
import { readSessionGuidance } from "./session-guidance-reader.js";
import {
  assertHistorySource,
  historySourceInfo,
  readHistoryBytes,
} from "./session-history-source.js";

const PAYLOAD_BYTES = 64 * 1024 * 1024;
const META_BYTES = 2 * PAYLOAD_BYTES + 4096;
const EXISTING_APPEND = constants.O_RDWR | constants.O_APPEND;
const BATCH_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/u;
interface Batch {
  version: 1;
  sessionId: string;
  batchId: string;
  offset: number;
  dev: string;
  ino: string;
  prefixHash: string;
  separator: boolean;
  payload: string;
  hash: string;
}
type File = Awaited<ReturnType<typeof open>>;
interface WrittenBatch {
  batchId: string;
  intent: string;
  intentHash: string;
  witness: File;
  beforeClose: BigIntStats;
  sha256: string;
  resample: boolean;
  confirmed?: BigIntStats;
}
interface ConfirmedSource {
  stat: BigIntStats;
  sha256: string;
}
const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const batchHash = (batch: Batch): string =>
  digest(
    JSON.stringify([
      batch.version,
      batch.sessionId,
      batch.batchId,
      batch.offset,
      batch.dev,
      batch.ino,
      batch.prefixHash,
      batch.separator,
      batch.hash,
    ]),
  );
function sameAppendObject(info: BigIntStats, before: BigIntStats): boolean {
  return (
    info.isFile() &&
    !info.isSymbolicLink() &&
    info.dev === before.dev &&
    info.ino === before.ino &&
    info.size === before.size &&
    info.birthtimeNs === before.birthtimeNs &&
    info.mode === before.mode &&
    info.nlink === before.nlink &&
    info.uid === before.uid &&
    info.gid === before.gid
  );
}
async function hashCompleteFile(file: File, end: number): Promise<Hash> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < end;) {
    const bytes = await readHistoryBytes(file, offset, Math.min(64 * 1024, end - offset));
    hash.update(bytes);
    offset += bytes.length;
  }
  return hash;
}
const code = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
function validId(id: string): boolean {
  return (
    id.length > 0 &&
    id !== "." &&
    id !== ".." &&
    !id.includes(".arc-") &&
    !/[\0/\\:]/u.test(id) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id)
  );
}

/** One manager-owned append stream; accepted bytes and failed-close handles keep their owner. */
export class HistoryAppendFile {
  readonly dir: string;
  readonly #handles = new Set<File>();
  #tail: Promise<void> = Promise.resolve();
  #verified = false;
  #request: string | undefined;
  #pending: Batch | undefined;
  #written: WrittenBatch | undefined;
  #lastRequest: string | undefined;
  #directoryRoot: string | undefined;
  #source: BigIntStats | undefined;
  // Kept apart from the prefix cache, which can be rewound or cleared after a failed operation.
  #confirmedSource: ConfirmedSource | undefined;
  #prefix: Hash = createHash("sha256");
  #hashed = 0;
  #acceptedEnd = 0;
  get acceptedEnd(): number {
    return this.#acceptedEnd;
  }
  get lastPayload(): string | undefined {
    return this.#lastRequest;
  }

  get hasUnconfirmedWork(): boolean {
    return (
      this.#handles.size > 0 ||
      this.#request !== undefined ||
      this.#pending !== undefined ||
      this.#written !== undefined
    );
  }

  constructor(
    dir: string,
    readonly sessionId: string,
  ) {
    if (!validId(sessionId)) throw new ConfigError("会话追加ID无效，历史未改动");
    this.dir = resolve(dir);
  }
  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  /** Establish an empty original stream without inventing a message. */
  ensure(): Promise<void> {
    return this.#queue(async () => {
      await this.#release();
      await this.#directory(true);
      await this.#recover();
      if (this.#source === undefined) {
        const path = this.#rawPath();
        const stat = await this.#file(path, "ax+", async (file) => {
          const initial = await historySourceInfo(file, path);
          this.#source = initial;
          await file.sync();
          return initial;
        });
        if (process.platform === "win32" && stat.size === 0n)
          this.#confirmedSource = { stat, sha256: digest("") };
      }
    });
  }
  append(payload: string): Promise<void> {
    if (!payload.endsWith("\n") || Buffer.byteLength(payload) > PAYLOAD_BYTES + 1)
      return Promise.reject(new ConfigError("历史追加批次无完整末行或超过64MiB，未截断保存"));
    return this.#queue(async () => {
      await this.#release();
      if (this.#request !== undefined && this.#request !== payload)
        throw new ConfigError("前一历史批次尚未确认，请先完成原批次，勿重发任务");
      if (this.#request === undefined) {
        await this.#recover();
        if (this.#lastRequest === payload) {
          const path = this.#rawPath();
          await this.#file(path, "r", async (file) =>
            this.#checkSource(await historySourceInfo(file, path)),
          );
          return;
        }
        this.#request = payload;
      }
      await this.#finish();
    });
  }
  /** Read-only confirmation is serialized behind original writes and waits for the same FD close. */
  checkpoint(allowIncompleteLegacyTail = false): Promise<SessionHistoryCheckpoint> {
    return this.#queue(async () => {
      if (!this.#verified || this.#source === undefined || this.hasUnconfirmedWork)
        throw new ConfigError("原历史前缀尚未确认，不能提供指导采用基点");
      const path = this.#rawPath();
      const checkpoint = await this.#file(path, "r", async (file) => {
        const info = await historySourceInfo(file, path);
        this.#checkSource(info);
        const bytes = Number(info.size);
        if (
          !allowIncompleteLegacyTail &&
          bytes > 0 &&
          (await readHistoryBytes(file, bytes - 1, 1))[0] !== 10
        )
          throw new ConfigError("原历史末行尚未完整，不能提供指导采用基点");
        const sha256 = await this.#prefixAt(file, bytes);
        assertHistorySource(await historySourceInfo(file, path), info);
        return Object.freeze({ sessionId: this.sessionId, bytes, sha256 });
      });
      return checkpoint;
    });
  }

  /** Exact prepared lookup; prefix verification is O(bytes), even after a later compaction. */
  readGuidance(prepared: SessionGuidancePrepared): Promise<SessionGuidanceRecovery> {
    const expected = sessionGuidancePreparedSchema.parse(prepared);
    return this.#queue(async () => {
      if (
        expected.source.activity.sessionId !== this.sessionId ||
        !this.#verified ||
        this.#source === undefined ||
        this.hasUnconfirmedWork
      )
        throw new ConfigError("原指导查询缺已确认历史owner，未重建或替换");
      const path = this.#rawPath();
      return this.#file(path, "r", async (file) => {
        const info = await historySourceInfo(file, path);
        this.#checkSource(info);
        const end = expected.base.bytes;
        if (
          end > Number(info.size) ||
          (end > 0 && (await readHistoryBytes(file, end - 1, 1))[0] !== 10) ||
          (await this.#prefixAt(file, end)) !== expected.base.sha256
        )
          throw new ConfigError("原指导查询基点的完整前缀不符，未确认采用");
        const result = await readSessionGuidance(file, Number(info.size), expected);
        assertHistorySource(await historySourceInfo(file, path), info);
        return result;
      });
    });
  }

  /** Recovery owns storage only: it never dispatches a model or tool. */
  recover(): Promise<void> {
    return this.#queue(async () => {
      await this.#release();
      try {
        await this.#recover();
        if (this.#request !== undefined) await this.#finish();
      } catch (cause) {
        this.#prefix = createHash("sha256");
        this.#hashed = 0;
        throw new ConfigError("历史追加恢复未确认，原受理来源及元件保留，未重建或重执行任务", {
          cause,
        });
      }
    });
  }
  drain(): Promise<void> {
    return this.recover();
  }

  /** Bounded discovery only; a selected session still undergoes full recovery verification. */
  hasPending(): Promise<boolean> {
    return this.#queue(async () => {
      await this.#release();
      const directory = await this.#directory(false);
      if (this.#request !== undefined) return true;
      if (directory === undefined) return false;
      const verified = this.#verified;
      this.#verified = false; // A discovered conflict must make even an existing owner re-verify.
      const names = await readdir(directory);
      for (const name of names) {
        if (BATCH_NAME.test(name)) {
          if (!names.includes(name.replace(/\.json$/u, ".done"))) return true;
          continue;
        }
        const intent = name.replace(/\.done$/u, ".json");
        if (!BATCH_NAME.test(intent) || !names.includes(intent)) return true;
        const complete = await this.#file(join(directory, name), "r", async (file) => {
          const info = await historySourceInfo(file, join(directory, name)),
            size = Number(info.size);
          if (size > 256) return false;
          const text = (await readHistoryBytes(file, 0, size)).toString("utf8");
          assertHistorySource(await historySourceInfo(file, join(directory, name)), info);
          const match =
            /^\{"version":1,"batchId":"([0-9a-f-]{36})","hash":"[0-9a-f]{64}"\}\n$/u.exec(text);
          return match !== null && match[1] + ".done" === name;
        });
        if (!complete) return true;
      }
      if (names.length > 0) {
        const path = this.#rawPath();
        await this.#file(path, "r", async (file) =>
          this.#checkSource(await historySourceInfo(file, path)),
        );
      }
      this.#verified = verified;
      return false;
    });
  }

  #rawPath(): string {
    return join(this.#directoryRoot ?? this.dir, this.sessionId + ".jsonl");
  }

  async #directory(create: boolean): Promise<string | undefined> {
    if (create) await mkdir(this.dir, { recursive: true });
    let directory: string;
    try {
      directory = await realpath(this.dir);
    } catch (error) {
      if (!create && code(error) === "ENOENT" && this.#directoryRoot === undefined)
        return undefined;
      throw error;
    }
    const rootInfo = await lstat(directory);
    if (
      !rootInfo.isDirectory() ||
      rootInfo.isSymbolicLink() ||
      (this.#directoryRoot !== undefined && this.#directoryRoot !== directory)
    )
      throw new ConfigError("历史追加根目录来源不符，未重绑或写入");
    this.#directoryRoot = directory;
    for (const part of [".writes", this.sessionId]) {
      directory = join(directory, part);
      if (create) await mkdir(directory, { recursive: true });
      let info;
      try {
        info = await lstat(directory);
      } catch (error) {
        if (!create && code(error) === "ENOENT") return undefined;
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory)
        throw new ConfigError("历史追加元件目录来源不符，未写入");
    }
    return directory;
  }
  async #file<T>(
    path: string,
    flags: string | number,
    operation: (file: File) => Promise<T>,
  ): Promise<T> {
    const file = await open(path, flags, 0o600);
    this.#handles.add(file);
    let failed = false,
      cause: unknown;
    try {
      await historySourceInfo(file, path);
      return await operation(file);
    } catch (error) {
      failed = true;
      cause = error;
      throw error;
    } finally {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        throw failed
          ? new AggregateError([cause, error], "历史写入与关闭均失败", { cause })
          : error;
      }
    }
  }
  async #release(): Promise<void> {
    const failures: unknown[] = [];
    for (const file of this.#handles) {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "历史句柄释放未确认，可重试收尾");
  }
  async #prefixAt(file: File, end: number): Promise<string> {
    if (this.#hashed > end) {
      this.#prefix = createHash("sha256");
      this.#hashed = 0;
    }
    while (this.#hashed < end) {
      const chunk = await readHistoryBytes(
        file,
        this.#hashed,
        Math.min(64 * 1024, end - this.#hashed),
      );
      this.#prefix.update(chunk);
      this.#hashed += chunk.length;
    }
    return this.#prefix.copy().digest("hex");
  }
  #checkSource(info: BigIntStats, batch?: Batch): void {
    if (batch && (String(info.dev) !== batch.dev || String(info.ino) !== batch.ino))
      throw new ConfigError("原受理历史文件已被替换，未补写");
    if (this.#source !== undefined) assertHistorySource(info, this.#source);
  }
  async #confirmWrittenBatch(batchId?: string): Promise<void> {
    const written = this.#written;
    if (written === undefined) return;
    if (
      this.#handles.size !== 0 ||
      (batchId !== undefined && batchId !== written.batchId) ||
      (this.#pending !== undefined && batchHash(this.#pending) !== written.intentHash)
    )
      throw new ConfigError("原追加关闭凭据不属于当前批次");
    if (
      this.#pending === undefined &&
      batchHash(await this.#batch(written.intent)) !== written.intentHash
    )
      throw new ConfigError("原追加意图在确认关闭前变化");
    if (written.confirmed === undefined) {
      const path = this.#rawPath();
      const info = await historySourceInfo(written.witness, path);
      const before = written.beforeClose;
      if (!sameAppendObject(info, before))
        throw new ConfigError("历史追加关闭后原文件身份或属性变化，未确认");
      if (written.resample || info.mtimeNs !== before.mtimeNs || info.ctimeNs !== before.ctimeNs) {
        const hash = await hashCompleteFile(written.witness, Number(info.size));
        if (hash.digest("hex") !== written.sha256)
          throw new ConfigError("历史追加关闭后原字节变化，未确认");
      }
      assertHistorySource(await historySourceInfo(written.witness, path), info);
      written.confirmed = info;
      this.#handles.add(written.witness);
      await written.witness.close();
      this.#handles.delete(written.witness);
    }
    // A retry releases any retained close handle before entering this method.
    this.#source = written.confirmed;
    this.#written = undefined;
  }
  async #immutable(path: string, expected: string): Promise<void> {
    if (Buffer.byteLength(expected) > META_BYTES) throw new ConfigError("历史追加元件超硬限");
    let flags: string | number = "wx+";
    try {
      await lstat(path);
      flags = EXISTING_APPEND;
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
    }
    await this.#file(path, flags, async (file) => {
      const info = await historySourceInfo(file, path),
        size = Number(info.size),
        bytes = Buffer.from(expected);
      if (
        size > bytes.length ||
        !(await readHistoryBytes(file, 0, size)).equals(bytes.subarray(0, size))
      )
        throw new ConfigError("历史追加元件与冻结批次不符，未改动");
      assertHistorySource(await historySourceInfo(file, path), info);
      let confirmed = info;
      if (size < bytes.length) {
        await file.appendFile(bytes.subarray(size));
        confirmed = await historySourceInfo(file, path);
        if (
          confirmed.dev !== info.dev ||
          confirmed.ino !== info.ino ||
          Number(confirmed.size) !== bytes.length
        )
          throw new ConfigError("历史追加元件后原身份或准确长度不符，未确认");
      }
      await file.sync();
      assertHistorySource(await historySourceInfo(file, path), confirmed);
    });
  }
  async #batch(path: string): Promise<Batch> {
    return this.#file(path, "r", async (file) => {
      const info = await historySourceInfo(file, path),
        size = Number(info.size);
      if (size > META_BYTES) throw new ConfigError("历史追加元件超硬限，未分配读取");
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(await readHistoryBytes(file, 0, size)),
      );
      if (typeof value !== "object" || value === null) throw new ConfigError("历史追加元件损坏");
      const batch = value as Partial<Batch>;
      if (
        batch.version !== 1 ||
        batch.sessionId !== this.sessionId ||
        typeof batch.batchId !== "string" ||
        !BATCH_NAME.test(batch.batchId + ".json") ||
        !path.endsWith(batch.batchId + ".json") ||
        !Number.isSafeInteger(batch.offset) ||
        (batch.offset ?? -1) < 0 ||
        typeof batch.dev !== "string" ||
        typeof batch.ino !== "string" ||
        !/^\d+$/u.test(batch.dev) ||
        !/^\d+$/u.test(batch.ino) ||
        typeof batch.prefixHash !== "string" ||
        !/^[a-f0-9]{64}$/u.test(batch.prefixHash) ||
        typeof batch.separator !== "boolean" ||
        typeof batch.payload !== "string" ||
        !batch.payload.endsWith("\n") ||
        Buffer.byteLength(batch.payload) > PAYLOAD_BYTES + 1 ||
        typeof batch.hash !== "string" ||
        digest(batch.payload) !== batch.hash ||
        !Number.isSafeInteger((batch.offset ?? 0) + Buffer.byteLength(batch.payload))
      )
        throw new ConfigError("历史追加元件版本、来源或完整性无效，未恢复");
      assertHistorySource(await historySourceInfo(file, path), info);
      return batch as Batch;
    });
  }
  async #completion(batch: Batch, directory: string): Promise<"none" | "partial" | "complete"> {
    const path = join(directory, batch.batchId + ".done");
    let exists = false;
    try {
      await lstat(path);
      exists = true;
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
    }
    if (!exists) return "none";
    const expected = Buffer.from(
      JSON.stringify({ version: 1, batchId: batch.batchId, hash: batch.hash }) + "\n",
    );
    return this.#file(path, "r", async (file) => {
      const info = await historySourceInfo(file, path),
        size = Number(info.size);
      if (
        size > expected.length ||
        !(await readHistoryBytes(file, 0, size)).equals(expected.subarray(0, size))
      )
        throw new ConfigError("历史完成凭据版本或内容不符，未补写");
      assertHistorySource(await historySourceInfo(file, path), info);
      return size === expected.length ? "complete" : "partial";
    });
  }
  async #apply(batch: Batch, directory: string): Promise<void> {
    await this.#confirmWrittenBatch(batch.batchId);
    const completion = await this.#completion(batch, directory);
    const path = this.#rawPath();
    const end = batch.offset + Buffer.byteLength(batch.payload);
    const sha256 = await this.#file(path, EXISTING_APPEND, async (file) => {
      const info = await historySourceInfo(file, path);
      this.#checkSource(info, batch);
      this.#source ??= info;
      if (
        Number(info.size) < batch.offset ||
        (await this.#prefixAt(file, batch.offset)) !== batch.prefixHash
      )
        throw new ConfigError("原历史前缀不符或已退缩，未补写");
      const bytes = Buffer.from(batch.payload),
        present = Math.min(bytes.length, Number(info.size) - batch.offset);
      if (!(await readHistoryBytes(file, batch.offset, present)).equals(bytes.subarray(0, present)))
        throw new ConfigError("历史追加范围内容不符，所有原字节保留");
      assertHistorySource(await historySourceInfo(file, path), info);
      const append = present < bytes.length;
      let confirmed = info;
      if (append) {
        if (completion !== "none") throw new ConfigError("已写完成凭据的历史批次已退缩，未补写");
        if (Number(info.size) !== batch.offset + present)
          throw new ConfigError("不完整历史批次后出现其它数据");
        try {
          await file.appendFile(bytes.subarray(present));
          confirmed = await historySourceInfo(file, path);
          if (
            confirmed.dev !== info.dev ||
            confirmed.ino !== info.ino ||
            Number(confirmed.size) !== batch.offset + bytes.length
          )
            throw new ConfigError("历史追加后原身份或准确长度不符，未确认");
        } catch (cause) {
          // Only the original write attempt can invalidate the previously confirmed stamp.
          this.#source = undefined;
          this.#prefix = createHash("sha256");
          this.#hashed = 0;
          throw cause;
        }
      }
      try {
        if (completion !== "complete") await file.sync();
        const expected =
          append && process.platform === "win32"
            ? this.#prefix.copy().update(bytes).digest("hex")
            : undefined;
        if (!(await readHistoryBytes(file, batch.offset, bytes.length)).equals(bytes))
          throw new ConfigError("历史追加后内容未确认");
        const actual = await this.#prefixAt(file, end);
        assertHistorySource(await historySourceInfo(file, path), confirmed);
        if (expected !== undefined) {
          if (actual !== expected) throw new ConfigError("历史追加后完整原字节未确认");
          const witness = await open(path, "r");
          this.#handles.add(witness);
          const readStamp = await witness.stat({ bigint: true });
          const pathStamp = await lstat(path, { bigint: true });
          if (!sameAppendObject(readStamp, confirmed) || !sameAppendObject(pathStamp, confirmed))
            throw new ConfigError("历史追加原文件无法绑定关闭见证");
          this.#written = {
            batchId: batch.batchId,
            intent: join(directory, batch.batchId + ".json"),
            intentHash: batchHash(batch),
            witness,
            beforeClose: confirmed,
            sha256: expected,
            resample:
              readStamp.mtimeNs !== confirmed.mtimeNs ||
              readStamp.ctimeNs !== confirmed.ctimeNs ||
              pathStamp.mtimeNs !== confirmed.mtimeNs ||
              pathStamp.ctimeNs !== confirmed.ctimeNs,
          };
          this.#handles.delete(witness);
        } else {
          this.#source = confirmed;
        }
        return Number(confirmed.size) === end ? actual : undefined;
      } catch (cause) {
        this.#source = confirmed;
        throw cause;
      }
    });
    await this.#confirmWrittenBatch(batch.batchId);
    if (completion !== "complete")
      await this.#immutable(
        join(directory, batch.batchId + ".done"),
        JSON.stringify({ version: 1, batchId: batch.batchId, hash: batch.hash }) + "\n",
      );
    if (process.platform === "win32") {
      const stat = this.#source;
      this.#confirmedSource =
        stat !== undefined && sha256 !== undefined ? { stat, sha256 } : undefined;
    }
    this.#acceptedEnd = end;
    this.#lastRequest = batch.separator ? batch.payload.slice(1) : batch.payload;
  }
  async #recover(): Promise<void> {
    const canRefresh = process.platform === "win32" && !this.hasUnconfirmedWork;
    await this.#confirmWrittenBatch();
    const directory = await this.#directory(false);
    if (this.#verified) {
      if (this.#source !== undefined) {
        const path = this.#rawPath();
        const proof = this.#confirmedSource;
        const refreshed = await this.#file(path, "r", async (file) => {
          const info = await historySourceInfo(file, path);
          if (
            !canRefresh ||
            proof === undefined ||
            proof.stat !== this.#source ||
            info.ctimeNs === proof.stat.ctimeNs ||
            info.mtimeNs !== proof.stat.mtimeNs ||
            !sameAppendObject(info, proof.stat)
          ) {
            this.#checkSource(info);
            return undefined;
          }
          const prefix = await hashCompleteFile(file, Number(info.size));
          if (prefix.copy().digest("hex") !== proof.sha256)
            throw new ConfigError("历史来源变更后完整原字节不符，未确认");
          const after = await historySourceInfo(file, path);
          assertHistorySource(after, info);
          if (!sameAppendObject(after, info))
            throw new ConfigError("历史来源在复核期间发生变化，未确认");
          return { source: { stat: after, sha256: proof.sha256 }, prefix };
        });
        if (refreshed !== undefined) {
          this.#source = refreshed.source.stat;
          this.#confirmedSource = refreshed.source;
          this.#prefix = refreshed.prefix;
          this.#hashed = Number(refreshed.source.stat.size);
        }
      }
      return;
    }
    let accepted = false;
    if (directory !== undefined) {
      const selected: { path: string; offset: number }[] = [];
      const names = await readdir(directory);
      for (const name of names) {
        if (!BATCH_NAME.test(name)) {
          if (!/^[0-9a-f-]{36}\.done$/u.test(name)) throw new ConfigError("历史追加目录含未知元件");
          if (!names.includes(name.replace(/\.done$/u, ".json")))
            throw new ConfigError("历史完成凭据缺少原受理意图，未恢复");
          continue;
        }
        const path = join(directory, name),
          batch = await this.#batch(path);
        selected.push({ path, offset: batch.offset });
      }
      selected.sort((a, b) => a.offset - b.offset || a.path.localeCompare(b.path));
      accepted = selected.length > 0;
      for (const { path } of selected) await this.#apply(await this.#batch(path), directory);
    }
    const path = this.#rawPath();
    try {
      const proof = await this.#file(path, "r", async (file) => {
        const info = await historySourceInfo(file, path);
        this.#checkSource(info);
        this.#source ??= info;
        const sha256 = await this.#prefixAt(file, Number(info.size));
        assertHistorySource(await historySourceInfo(file, path), info);
        return { stat: info, sha256 };
      });
      if (process.platform === "win32") {
        this.#source = proof.stat;
        this.#confirmedSource = proof;
      }
    } catch (error) {
      if (code(error) !== "ENOENT" || accepted) throw error;
    }
    this.#verified = true;
  }
  async #finish(): Promise<void> {
    const directory = await this.#directory(true);
    if (directory === undefined || this.#request === undefined)
      throw new ConfigError("历史追加批次缺少owner");
    try {
      if (this.#pending === undefined) {
        const path = this.#rawPath();
        let flags: string | number = this.#source === undefined ? "ax+" : EXISTING_APPEND;
        try {
          await lstat(path);
          flags = EXISTING_APPEND;
        } catch (error) {
          if (code(error) !== "ENOENT") throw error;
        }
        await this.#file(path, flags, async (file) => {
          const info = await historySourceInfo(file, path);
          this.#checkSource(info);
          this.#source ??= info;
          const offset = Number(info.size),
            prefixHash = await this.#prefixAt(file, offset);
          const separator = offset > 0 && (await readHistoryBytes(file, offset - 1, 1))[0] !== 10;
          await file.sync();
          assertHistorySource(await historySourceInfo(file, path), info);
          const payload = (separator ? "\n" : "") + this.#request;
          if (!Number.isSafeInteger(offset + Buffer.byteLength(payload)))
            throw new ConfigError("历史追加范围超过安全整数边界，未写入");
          this.#pending = {
            version: 1,
            sessionId: this.sessionId,
            batchId: randomUUID(),
            offset,
            dev: String(info.dev),
            ino: String(info.ino),
            prefixHash,
            separator,
            payload,
            hash: digest(payload),
          };
          this.#source = info;
        });
      }
      const batch = this.#pending;
      if (batch === undefined) throw new ConfigError("历史受理意图未冻结，未追加");
      await this.#immutable(join(directory, batch.batchId + ".json"), JSON.stringify(batch) + "\n");
      await this.#apply(batch, directory);
      this.#pending = undefined;
      this.#request = undefined;
    } catch (cause) {
      // Unknown/partial IO invalidates the cache, never the frozen source or accepted bytes.
      this.#prefix = createHash("sha256");
      this.#hashed = 0;
      throw new ConfigError("历史保存收尾未确认，原文和待写批次保留；可恢复追加，请勿重发任务", {
        cause,
      });
    }
  }
}
