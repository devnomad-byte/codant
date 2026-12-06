import { createHash } from "node:crypto";
import { mkdir, readdir, lstat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError } from "../model/types.js";
import { ModelViewFiles } from "./model-view.js";
import { HistoryAppendFile } from "./history-append-file.js";
import {
  HISTORY_SEGMENT_BYTES,
  HistorySource,
  historySegmentsDirectory,
  historySegmentPath,
  historyPhysicalInfo,
  readHistoryExact,
} from "./history-source.js";
import type { HistorySegment } from "../context/history-segment-schema.js";

/** Exclusive streamed raw copy. A segmented arc becomes readable only after its final seal. */
export async function snapshotHistory(
  dir: string,
  id: string,
  owner = new ModelViewFiles(),
): Promise<string> {
  const source = await HistorySource.open(join(dir, id + ".jsonl"), owner);
  let index: HistoryAppendFile | undefined;
  let output: FileHandle | undefined;
  let primary: ConfigError | undefined;
  try {
    const prefix = id + ".arc-";
    let sequence = 0;
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".jsonl")) continue;
      const tail = name.slice(prefix.length, -6);
      if (/^[1-9]\d*$/u.test(tail)) sequence = Math.max(sequence, Number(tail));
    }
    let target = "";
    for (let tries = 0; tries < 3; tries++) {
      if (!Number.isSafeInteger(++sequence)) throw new ConfigError("快照编号超过安全范围");
      target = join(dir, `${prefix}${sequence}.jsonl`);
      try {
        output = await owner.open(target, "wx", id);
        break;
      } catch (error) {
        if (
          tries === 2 ||
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "EEXIST"
        )
          throw error;
      }
    }
    if (output === undefined) throw new ConfigError("快照独占来源未建立");
    const directory = historySegmentsDirectory(target);
    await mkdir(directory, { recursive: true });
    for (const path of [join(dir, ".segments"), directory]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new ConfigError("快照分段目录来源无效");
    }
    index = new HistoryAppendFile(directory, "index");
    const day = new Date().toISOString().slice(0, 10),
      total = Number((await source.stat({ bigint: true })).size);
    let segment: HistorySegment = {
      version: 1,
      kind: "segment",
      sequence: 0,
      day,
      offset: 0,
      bytes: 0,
      dev: "0",
      ino: "0",
      sha256: createHash("sha256").digest("hex"),
    };
    let partHash = createHash("sha256");
    const whole = createHash("sha256");
    const register = async (): Promise<void> => {
      if (output === undefined || index === undefined) throw new ConfigError("原快照writer缺失");
      const info = await historyPhysicalInfo(output, historySegmentPath(target, segment));
      segment = {
        ...segment,
        dev: String(info.dev),
        ino: String(info.ino),
        bytes: Number(info.size),
        sha256: partHash.copy().digest("hex"),
      };
      await output.sync();
      await index.append(JSON.stringify(segment) + "\n");
    };
    await register();
    let atBoundary = true;
    for (let position = 0; position < total;) {
      const chunk = await readHistoryExact(source, position, Math.min(65536, total - position));
      let start = 0;
      while (start < chunk.length) {
        if (atBoundary && segment.bytes >= HISTORY_SEGMENT_BYTES) {
          await register();
          await owner.close(output);
          output = undefined;
          segment = {
            ...segment,
            sequence: segment.sequence + 1,
            offset: segment.offset + segment.bytes,
            bytes: 0,
          };
          output = await owner.open(historySegmentPath(target, segment), "wx", id);
          partHash = createHash("sha256");
          await register();
        }
        const lf = chunk.indexOf(10, start),
          end = lf < 0 ? chunk.length : lf + 1;
        const bytes = chunk.subarray(start, end);
        await output.writeFile(bytes);
        partHash.update(bytes);
        whole.update(bytes);
        segment.bytes += bytes.length;
        atBoundary = lf >= 0;
        start = end;
      }
      position += chunk.length;
    }
    if (segment.bytes > 0) await register();
    await output.sync();
    await owner.close(output);
    output = undefined;
    await index.append(
      JSON.stringify({ version: 1, kind: "sealed", bytes: total, sha256: whole.digest("hex") }) +
        "\n",
    );
    await index.drain();
    return target;
  } catch (error) {
    if (index !== undefined) owner.retainHistorySettlement(index, id);
    primary = Object.assign(
      new ConfigError("完整原始快照未确认，已创建文件保留且未采用", { cause: error }),
      { modelViewFiles: owner, historySnapshotWriter: index },
    );
    throw primary;
  } finally {
    const errors: unknown[] = [];
    try {
      await source.close();
    } catch (error) {
      errors.push(error);
    }
    if (output !== undefined)
      try {
        await owner.close(output);
      } catch (error) {
        errors.push(error);
      }
    if (errors.length)
      throw Object.assign(
        new AggregateError(
          primary === undefined ? errors : [primary, ...errors],
          "原快照来源关闭未确认",
          primary === undefined ? undefined : { cause: primary },
        ),
        { modelViewFiles: owner, historySnapshotWriter: index },
      );
  }
}
