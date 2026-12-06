import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  MIGRATIONS,
  inspectPrivateMemoryDatabase,
  queryMemoryUsage,
  samePrivateMemoryDatabase,
} from "@codant/core/memory";
import { dataRoot } from "@codant/core/platform";
import type { MemoryUsageParams, MemoryUsageResponse } from "./memory-usage-protocol.js";

/** Read an existing ledger without starting or migrating the memory store. */
export async function requestOfflineMemoryUsage(
  params: MemoryUsageParams = {},
  dataDirectory?: string,
): Promise<MemoryUsageResponse> {
  const root = dataRoot(dataDirectory);
  const path = join(root, "memory.db");
  let original: Awaited<ReturnType<typeof inspectPrivateMemoryDatabase>>;
  try {
    original = await inspectPrivateMemoryDatabase(root);
  } catch (cause) {
    throw new Error("无法安全读取本地记忆账目：数据库缺失、路径或权限不可用；未启动后台", {
      cause,
    });
  }

  let db: DatabaseSync;
  try {
    const Database = createRequire(import.meta.url)("node:sqlite")
      .DatabaseSync as typeof DatabaseSync;
    db = new Database(path, { readOnly: true, allowExtension: false });
  } catch (cause) {
    throw new Error("无法只读打开本地记忆账目；未启动后台", { cause });
  }

  let failure: unknown;
  let queryFailed = false;
  try {
    db.exec("BEGIN");
    const rows = db.prepare("SELECT version FROM schema_version").all() as { version: number }[];
    const supported = MIGRATIONS.at(-1)?.version ?? 0;
    if (
      rows.some(
        ({ version }) => !Number.isSafeInteger(version) || version < 0 || version > supported,
      )
    )
      throw new Error("记忆数据库版本损坏或高于当前支持版本");
    if (rows.reduce((latest, row) => Math.max(latest, row.version), 0) < 8)
      throw new Error("旧记忆数据库尚无用量账目，无法确认历史用量");
    const result = queryMemoryUsage(db, params);
    const current = await inspectPrivateMemoryDatabase(root);
    if (!samePrivateMemoryDatabase(original, current))
      throw new Error("本地记忆账目原目录或数据库已变化");
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    queryFailed = true;
    failure = cause;
    const detail =
      cause instanceof Error &&
      [
        "记忆数据库版本损坏或高于当前支持版本",
        "旧记忆数据库尚无用量账目，无法确认历史用量",
        "后台用量游标格式无效",
        "后台用量游标编码无效",
        "后台用量游标不属于当前筛选或账目水位",
        "本地记忆账目原目录或数据库已变化",
      ].includes(cause.message)
        ? cause.message
        : "账目内容或数据库读取失败";
    throw new Error(`本地记忆用量不可用：${detail}；未启动后台`, {
      cause,
    });
  } finally {
    try {
      db.close();
    } catch (cause) {
      if (queryFailed)
        throw new AggregateError([failure, cause], "本地记忆账目读取及关闭均失败", {
          cause: failure,
        });
      throw new Error("本地记忆账目关闭失败", { cause });
    }
  }
}
