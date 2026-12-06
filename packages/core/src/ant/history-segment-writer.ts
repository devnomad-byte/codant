import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ConfigError } from "../model/types.js";
import type {
  SessionGuidancePrepared,
  SessionGuidanceRecovery,
  SessionHistoryCheckpoint,
} from "../context/session-guidance-schema.js";
import type { HistorySegment } from "../context/history-segment-schema.js";
import { HistoryAppendFile } from "./history-append-file.js";
import {
  HistorySource,
  HISTORY_SEGMENT_BYTES,
  historySegmentsDirectory,
  historySegmentName,
} from "./history-source.js";
import { ModelViewFiles } from "./model-view.js";
import { readSessionGuidance } from "./session-guidance-reader.js";

/** Original per-file transactions plus an append-only logical layout; no replay of business work. */
export class HistorySegmentWriter {
  readonly #base: HistoryAppendFile;
  readonly #index: HistoryAppendFile;
  readonly #files = new ModelViewFiles();
  #active: HistoryAppendFile | undefined;
  #last: HistorySegment | undefined;
  #tail: Promise<void> = Promise.resolve();
  #request: string | undefined;
  readonly path: string;
  readonly directory: string;
  constructor(
    readonly dir: string,
    readonly sessionId: string,
  ) {
    this.path = join(resolve(dir), sessionId + ".jsonl");
    this.directory = historySegmentsDirectory(this.path);
    this.#base = new HistoryAppendFile(dir, sessionId);
    this.#index = new HistoryAppendFile(this.directory, "index");
  }
  get hasUnconfirmedWork(): boolean {
    return (
      this.#request !== undefined ||
      this.#base.hasUnconfirmedWork ||
      this.#index.hasUnconfirmedWork ||
      this.#active?.hasUnconfirmedWork === true ||
      this.#files.hasUnconfirmedClose
    );
  }
  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(operation);
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  async #directory(): Promise<void> {
    await this.#base.ensure();
    for (const path of [resolve(this.dir), join(resolve(this.dir), ".segments"), this.directory]) {
      await mkdir(path, { recursive: true });
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path)
        throw new ConfigError("分段历史目录来源不符，未追加");
    }
  }
  async #record(segment: HistorySegment): Promise<void> {
    await this.#index.append(JSON.stringify(segment) + "\n");
    this.#last = segment;
  }
  async #physical(
    writer: HistoryAppendFile,
    sequence: number,
    day: string,
    offset: number,
  ): Promise<HistorySegment> {
    const point = await writer.checkpoint(sequence === 0);
    const path = sequence === 0 ? this.path : join(this.directory, writer.sessionId + ".jsonl");
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || Number(info.size) !== point.bytes)
      throw new ConfigError("原分段确认来源变化");
    return {
      version: 1,
      kind: "segment",
      sequence,
      day,
      offset,
      bytes: point.bytes,
      dev: String(info.dev),
      ino: String(info.ino),
      sha256: point.sha256,
    };
  }
  async #recover(): Promise<void> {
    await this.#files.confirmFailed();
    await this.#active?.recover();
    await this.#base.recover();
    await this.#index.recover();
    let exists = true;
    try {
      await lstat(join(this.directory, "index.jsonl"));
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
        exists = false;
      else throw error;
    }
    if (!exists) return;
    const source = await HistorySource.open(this.path, this.#files);
    let last: HistorySegment | undefined;
    try {
      for await (const part of source.segments()) last = part;
    } finally {
      await source.close();
    }
    if (last === undefined) throw new ConfigError("分段索引缺原基点");
    this.#last = last;
    if (last.sequence === 0) return;
    const id = historySegmentName(last);
    if (this.#active?.sessionId !== id) {
      if (this.#active?.hasUnconfirmedWork) throw new ConfigError("前段原writer尚未关闭");
      this.#active = new HistoryAppendFile(this.directory, id);
    }
    await this.#active.recover();
    const actual = await this.#physical(this.#active, last.sequence, last.day, last.offset);
    if (actual.dev !== last.dev || actual.ino !== last.ino || actual.bytes < last.bytes)
      throw new ConfigError("原历史段身份变化或退缩");
    if (actual.bytes === last.bytes) {
      if (actual.sha256 !== last.sha256) throw new ConfigError("原历史段hash变化");
    } else {
      if (this.#active.acceptedEnd !== actual.bytes)
        throw new ConfigError("后段包含未经原受理的字节，未确认");
      await this.#record(actual);
    }
  }
  append(payload: string): Promise<void> {
    if (!payload.endsWith("\n") || Buffer.byteLength(payload) > 64 * 1024 * 1024)
      return Promise.reject(new ConfigError("历史追加批次无完整末行或超过64MiB，未截断保存"));
    return this.#queue(() => this.#append(payload));
  }
  async #append(payload: string): Promise<void> {
    if (this.#request !== undefined && this.#request !== payload)
      throw new ConfigError("原分段批次未确认，勿重发任务");
    this.#request = payload;
    await this.#recover();
    if (this.#last === undefined) {
      await this.#directory();
      const info = await lstat(this.path);
      await this.#record(
        await this.#physical(this.#base, 0, new Date(info.mtimeMs).toISOString().slice(0, 10), 0),
      );
    }
    let last = this.#last;
    if (last === undefined) throw new ConfigError("原逻辑历史基点缺失");
    const day = new Date().toISOString().slice(0, 10),
      duplicate =
        this.#active?.lastPayload === payload || this.#active?.lastPayload === "\n" + payload;
    if (
      last.sequence === 0 ||
      (!duplicate &&
        last.bytes > 0 &&
        (last.day !== day || last.bytes + Buffer.byteLength(payload) > HISTORY_SEGMENT_BYTES))
    ) {
      const sequence = last.sequence + 1;
      const writer = new HistoryAppendFile(this.directory, historySegmentName({ sequence, day }));
      this.#active = writer;
      await writer.ensure();
      const created = await this.#physical(writer, sequence, day, last.offset + last.bytes);
      if (created.bytes !== 0) throw new ConfigError("新段名称已被占用，未复用其它字节");
      await this.#record(created);
      last = created;
    }
    const active = this.#active;
    if (active === undefined) throw new ConfigError("分段原writer缺失");
    let physical = duplicate ? (active.lastPayload ?? payload) : payload;
    if (!duplicate && last.bytes === 0 && last.offset > 0) {
      const source = await HistorySource.open(this.path, this.#files);
      try {
        const tail = new Uint8Array(1);
        await source.read(tail, 0, 1, last.offset - 1);
        if (tail[0] !== 10) physical = "\n" + payload;
      } finally {
        await source.close();
      }
    }
    await active.append(physical);
    const actual = await this.#physical(active, last.sequence, last.day, last.offset);
    if (actual.bytes > last.bytes) await this.#record(actual);
    else if (actual.sha256 !== last.sha256) throw new ConfigError("同原批次的已确认内容变化");
    this.#request = undefined;
  }
  recover(): Promise<void> {
    return this.#queue(async () => {
      await this.#recover();
      if (this.#request !== undefined) await this.#append(this.#request);
    });
  }
  async hasPending(): Promise<boolean> {
    if (
      this.#request !== undefined ||
      (await this.#base.hasPending()) ||
      (await this.#index.hasPending()) ||
      this.#active?.hasUnconfirmedWork === true
    )
      return true;
    try {
      await lstat(join(this.directory, "index.jsonl"));
      return true;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
        return false;
      throw error;
    }
  }
  drain(): Promise<void> {
    return this.#queue(async () => {
      await this.#recover();
      if (this.#request !== undefined) await this.#append(this.#request);
      await this.#base.drain();
      await this.#index.drain();
      await this.#active?.drain();
      const failures = await this.#files.drain();
      if (failures.length) throw new AggregateError(failures, "分段历史资源收尾未确认");
    });
  }
  checkpoint(): Promise<SessionHistoryCheckpoint> {
    return this.#queue(async () => {
      if (this.hasUnconfirmedWork) throw new ConfigError("原分段历史未确认");
      const source = await HistorySource.open(this.path, this.#files);
      try {
        const bytes = Number((await source.stat({ bigint: true })).size);
        if (bytes > 0) {
          const tail = new Uint8Array(1);
          await source.read(tail, 0, 1, bytes - 1);
          if (tail[0] !== 10) throw new ConfigError("原历史末行尚未完整，不能提供指导采用基点");
        }
        return Object.freeze({
          sessionId: this.sessionId,
          bytes,
          sha256: await source.hash(),
        });
      } finally {
        await source.close();
      }
    });
  }
  readGuidance(prepared: SessionGuidancePrepared): Promise<SessionGuidanceRecovery> {
    return this.#queue(async () => {
      if (prepared.source.activity.sessionId !== this.sessionId || this.hasUnconfirmedWork)
        throw new ConfigError("原指导owner未确认");
      const source = await HistorySource.open(this.path, this.#files);
      try {
        if ((await source.hash(prepared.base.bytes)) !== prepared.base.sha256)
          throw new ConfigError("原指导完整前缀不符");
        return await readSessionGuidance(
          source,
          Number((await source.stat({ bigint: true })).size),
          prepared,
        );
      } finally {
        await source.close();
      }
    });
  }
}
