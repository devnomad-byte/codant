import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { ConfigError } from "../model/types.js";
import { readHistoryCatalog } from "./history-catalog.js";
import { HistorySource } from "./history-source.js";

export function sessionsDir(): string {
  return resolve(process.env.CODANT_DATA_DIR ?? `${homedir()}/.codant`, "sessions");
}

function fsCode(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "未知错误";
}

/** 保留读取错误与原cause；不存在不能伪装成空文件。 */
export async function readSavedSessionFile(dir: string, id: string): Promise<string> {
  try {
    const source = await HistorySource.open(join(dir, `${id}.jsonl`));
    try {
      if ((await source.stat({ bigint: true })).size > 64n * 1024n * 1024n)
        throw new ConfigError("整串历史超过64MiB，请使用分页历史读取；原文未截断");
      let raw = "";
      for await (const line of source.lines()) raw += line.raw;
      return raw;
    } finally {
      await source.close();
    }
  } catch (error) {
    throw new ConfigError(
      fsCode(error) === "ENOENT"
        ? `会话不存在：${id}（ENOENT）`
        : `读取历史会话失败（${fsCode(error)}）：${id}`,
      { cause: error },
    );
  }
}

/** 列出磁盘上的历史会话（DDD11：最近在前+mtime+首条用户消息摘要）。 */
export async function listSavedSessions(
  signal?: AbortSignal,
): Promise<
  { id: string; messages: number; size: number; updatedAt: number; firstUserMessage?: string }[]
> {
  return (await readHistoryCatalog(sessionsDir(), signal === undefined ? {} : { signal })).data;
}

/** @deprecated 原始会话长期保留；旧调用方收到明确失败，不再按期限删除。 */
export function sweepExpiredSessions(maxAgeDays = 30): Promise<number> {
  void maxAgeDays;
  return Promise.reject(new Error("历史会话长期保留，按期限自动删除已停用，未删除任何文件。"));
}
