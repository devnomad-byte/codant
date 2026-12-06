import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { ConfigError } from "../model/types.js";
import { HistorySource } from "./history-source.js";
import type { HistoryByteReader } from "./history-source.js";

/** Compare the confirmed snapshot; a new stamp cannot legitimize an old prefix hash. */
export function assertHistorySource(info: BigIntStats, previous: BigIntStats): void {
  if (
    info.dev !== previous.dev ||
    info.ino !== previous.ino ||
    info.size !== previous.size ||
    info.mtimeNs !== previous.mtimeNs ||
    info.ctimeNs !== previous.ctimeNs
  )
    throw new ConfigError("历史来源在确认后变化，未接受新来源或追加");
}

/** Read-only FD/path proof, shared by metadata, raw capture, append and recovery. */
export async function historySourceInfo(
  file: Pick<FileHandle, "stat"> | HistorySource,
  path: string,
): Promise<BigIntStats> {
  if (file instanceof HistorySource) return file.stat({ bigint: true });
  const info = await file.stat({ bigint: true }),
    current = await lstat(path, { bigint: true });
  if (!info.isFile() || !current.isFile() || current.isSymbolicLink())
    throw new ConfigError("历史追加文件来源已变化，原文保留");
  assertHistorySource(info, current);
  if (!Number.isSafeInteger(Number(info.size)) || info.size < 0n)
    throw new ConfigError("历史来源大小不可安全读取");
  return info;
}

/** Callers bound the full allocation; each individual IO is at most 64KiB. */
export async function readHistoryBytes(
  file: HistoryByteReader,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      Math.min(64 * 1024, length - offset),
      position + offset,
    );
    if (bytesRead <= 0) throw new ConfigError("历史来源短读，未追加或假报保存");
    offset += bytesRead;
  }
  return buffer;
}
