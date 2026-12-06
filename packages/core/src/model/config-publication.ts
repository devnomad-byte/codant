import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import type { UserConfig } from "./config.js";
import { prepareModelConfigText } from "./config-text.js";
import { acquireModelConfigWriteLock, ModelConfigLockError } from "./config-write-lock.js";
import type { ModelConfigWriteLock } from "./config-write-lock.js";
import { ConfigError } from "./types.js";
import { ModelDiscoveryFailure } from "./discover-service.js";
import { SqliteRuntimeError } from "../sqlite-runtime.js";
import { dataRoot, prepareWindowsDataRootForWrite } from "../platform.js";

export async function readModelConfigText(path: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw new ConfigError(`无法读取用户配置 ${path}；请检查文件权限和路径`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigError(`用户配置 ${path} 不是有效 UTF-8；原配置未修改`);
  }
}

/** Setup retains this original publication and temp when the dispatched rename is unconfirmed. */
export class ModelConfigPublicationError extends Error {
  constructor(
    readonly renameDispatched: boolean,
    readonly temp: string | undefined,
    cause: unknown,
    readonly lockUnconfirmed = false,
    readonly published = false,
  ) {
    super(
      published && lockUnconfirmed
        ? "配置已发布，但写锁关闭未确认；不要重放原操作"
        : renameDispatched
          ? "配置发布结果未确认；请查询原提交，不要重放或删除保留文件"
          : lockUnconfirmed
            ? "配置尚未发布，但写锁关闭未确认；请检查原操作"
            : "配置尚未发布；原配置及本次临时内容保留",
      { cause },
    );
  }
}

/** The existing discover writer, with optional setup-only dispatch classification. */
export async function publishModelConfig(
  raw: UserConfig,
  path: string,
  expectedText: string,
  signal?: AbortSignal,
  classifyFailure = false,
): Promise<void> {
  let dispatched = false,
    published = false,
    temp: string | undefined;
  let lock: ModelConfigWriteLock | undefined;
  let failure: unknown;
  let failed = false;
  let lockUnconfirmed = false;
  try {
    if (signal?.aborted) throw new ModelDiscoveryFailure("unknown");
    const content = prepareModelConfigText(raw, path, expectedText);
    await prepareWindowsDataRootForWrite(dataRoot(), dirname(path));
    await mkdir(dirname(path), { recursive: true });
    if (signal?.aborted) throw new ModelDiscoveryFailure("unknown");
    lock = await acquireModelConfigWriteLock(path, signal);
    await lock.assertCurrent();
    const target = lock.path;
    if ((await readModelConfigText(target)) !== expectedText)
      throw new ConfigError("配置已被其他操作修改；原配置未覆盖，请重试");
    temp = resolve(dirname(target), ".config.toml." + randomUUID() + ".tmp");
    await writeFile(temp, content, { mode: 0o600 });
    await lock.assertCurrent();
    if ((await readModelConfigText(target)) !== expectedText)
      throw new ConfigError(
        "配置在写入期间已改变（" + path + "）；未覆盖，请重试。待写内容保留在 " + temp,
      );
    if (signal?.aborted) throw new ModelDiscoveryFailure("unknown");
    dispatched = true;
    await rename(temp, target);
    published = true;
  } catch (cause) {
    failure = cause;
    failed = true;
    lockUnconfirmed = cause instanceof ModelConfigLockError;
    if (cause instanceof SqliteRuntimeError) {
      try {
        cause.owner.assertClosed();
      } catch {
        lockUnconfirmed = true;
      }
    }
  } finally {
    if (lock !== undefined) {
      try {
        lock.release();
      } catch (cause) {
        lockUnconfirmed = true;
        failure = failed ? new AggregateError([failure, cause], "配置发布与锁关闭未确认") : cause;
        failed = true;
      }
    }
  }
  if (!failed) return;
  if (classifyFailure || (published && lockUnconfirmed))
    throw new ModelConfigPublicationError(dispatched, temp, failure, lockUnconfirmed, published);
  throw failure;
}
