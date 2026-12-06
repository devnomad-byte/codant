import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import { ImageFiles } from "./image-files.js";
import { storeUserImageMessage } from "./image-history.js";
import { modelViewReferenceSchema, modelViewSchema } from "../context/model-view-schema.js";
import type { ModelViewReference } from "../context/model-view-schema.js";
import type { HistoryEnvelope } from "./history-manager.js";
import { projectPersistedMessage } from "./mcp-audit.js";

export const MODEL_VIEW_MAX_BYTES = 64 * 1024 * 1024;

/** The persistence owner retains failed closes beyond operation cancellation. */
export class ModelViewFiles {
  readonly imageFiles = new ImageFiles();
  readonly #handles = new Set<FileHandle>();
  readonly #failed = new Set<FileHandle>();
  readonly #closing = new Map<FileHandle, Promise<void>>();
  readonly #sessionIds = new Map<FileHandle, string>();
  readonly #historySettlements = new Map<{ drain(): Promise<void> }, string>();

  /** Failed immutable snapshot indexes stay with the original persistence owner. */
  retainHistorySettlement(writer: { drain(): Promise<void> }, sessionId: string): void {
    this.#historySettlements.set(writer, sessionId);
  }

  async #settleHistory(): Promise<void> {
    for (const writer of this.#historySettlements.keys()) {
      await writer.drain();
      this.#historySettlements.delete(writer);
    }
  }

  get hasUnconfirmedClose(): boolean {
    return (
      this.#failed.size > 0 || this.#historySettlements.size > 0 || this.imageFiles.hasActiveWork
    );
  }

  hasUnconfirmedCloseFor(sessionId: string): boolean {
    return (
      this.imageFiles.hasActiveWork ||
      [...this.#historySettlements.values()].includes(sessionId) ||
      this.hasUnconfirmedFileCloseFor(sessionId)
    );
  }

  hasUnconfirmedFileCloseFor(ownerId: string): boolean {
    return [...this.#failed].some((file) => this.#sessionIds.get(file) === ownerId);
  }

  async confirmFailedFilesFor(ownerId: string): Promise<void> {
    const original = [...this.#failed].filter((file) => this.#sessionIds.get(file) === ownerId);
    await Promise.all(original.map((file) => this.close(file)));
  }

  async confirmFailed(): Promise<void> {
    await this.#settleHistory();
    if (this.imageFiles.hasActiveWork) {
      const failures = await this.imageFiles.drain();
      if (failures.length > 0) throw new AggregateError(failures, "原模型视图图片文件关闭未确认");
    }
    await Promise.all([...this.#failed].map((file) => this.close(file)));
  }

  async open(path: string, mode: "r" | "wx" | "a", sessionId?: string): Promise<FileHandle> {
    await this.confirmFailed();
    const file = await open(path, mode, mode === "r" ? undefined : 0o600);
    this.#handles.add(file);
    if (sessionId !== undefined) this.#sessionIds.set(file, sessionId);
    return file;
  }

  close(file: FileHandle): Promise<void> {
    const known = this.#closing.get(file);
    if (known !== undefined) return known;
    if (!this.#handles.has(file)) return Promise.resolve();
    const closing = Promise.resolve()
      .then(() => file.close())
      .then(
        () => {
          this.#handles.delete(file);
          this.#failed.delete(file);
          this.#sessionIds.delete(file);
        },
        (error: unknown) => {
          this.#failed.add(file);
          throw error;
        },
      );
    this.#closing.set(file, closing);
    void closing.then(
      () => this.#closing.delete(file),
      () => this.#closing.delete(file),
    );
    return closing;
  }

  async drain(): Promise<unknown[]> {
    const history = await Promise.allSettled([this.#settleHistory()]);
    const results = await Promise.allSettled([...this.#handles].map((file) => this.close(file)));
    const images = await this.imageFiles.drain();
    return [
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ...images,
      ...history.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    ];
  }
}

async function closeView(files: ModelViewFiles, file: FileHandle, primary: unknown): Promise<void> {
  try {
    await files.close(file);
  } catch (error) {
    if (primary !== undefined)
      throw new AggregateError(
        [primary, error],
        `模型视图操作未确认：${String(primary)}；关闭未确认：${String(error)}`,
        { cause: primary },
      );
    throw error;
  }
}

async function viewDirectory(dir: string, create: boolean): Promise<string> {
  const path = join(await realpath(dir), "views");
  if (create) await mkdir(path, { recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new ConfigError("模型视图目录必须是普通目录，未保存或恢复");
  return await realpath(path);
}

/** Immutable full model view; raw history and diagnostic previews are separate domains. */
export async function saveModelView(
  dir: string,
  sessionId: string,
  sourcePath: string,
  input: readonly NeutralMessage[],
  history: readonly HistoryEnvelope[],
  files: ModelViewFiles = new ModelViewFiles(),
): Promise<ModelViewReference> {
  try {
    const persisted: HistoryEnvelope[] = [];
    for (const item of history) {
      const message =
        item.message.role === "user"
          ? await storeUserImageMessage(item.message, sessionId, dir, {
              files: files.imageFiles,
              scope: files,
            })
          : projectPersistedMessage(item.message);
      persisted.push({ ...item, message });
    }
    const checked = modelViewSchema.parse({
      version: 2,
      kind: "codant-model-view",
      sessionId,
      createdAt: Date.now(),
      sourceSnapshot: basename(sourcePath),
      input: {
        algorithm: "sha256-json-v1",
        hash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
        messageCount: input.length,
      },
      history: persisted,
    });
    const raw = JSON.stringify(checked);
    const bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > MODEL_VIEW_MAX_BYTES)
      throw new ConfigError("完整模型视图超过64MiB，未采用压缩，原历史保留");
    const reference = modelViewReferenceSchema.parse({
      version: 1,
      sessionId,
      file: `${sessionId}.${randomUUID()}.json`,
      hashAlgorithm: "sha256-utf8-v1",
      hash: createHash("sha256").update(raw, "utf8").digest("hex"),
      bytes,
    });
    const directory = await viewDirectory(dir, true);
    const file = await files.open(join(directory, reference.file), "wx", sessionId);
    let primary: unknown;
    try {
      await file.writeFile(raw, "utf8");
      await file.sync();
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await closeView(files, file, primary);
    }
    return reference;
  } catch (error) {
    throw Object.assign(
      new ConfigError(
        `模型视图保存失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ),
      { modelViewFiles: files },
    );
  }
}

/** Last explicit reference is authoritative; no fallback to orphaned or older files. */
export async function readModelView(
  dir: string,
  sessionId: string,
  value: unknown,
  files: ModelViewFiles = new ModelViewFiles(),
): Promise<HistoryEnvelope[]> {
  try {
    const reference = modelViewReferenceSchema.parse(value);
    if (reference.sessionId !== sessionId || reference.bytes > MODEL_VIEW_MAX_BYTES)
      throw new ConfigError("模型视图引用归属或字节数无效");
    const path = join(await viewDirectory(dir, false), reference.file);
    const expected = await lstat(path, { bigint: true });
    if (!expected.isFile() || expected.isSymbolicLink())
      throw new ConfigError("模型视图必须是普通文件");
    const file = await files.open(path, "r", sessionId);
    let raw: Buffer;
    let primary: unknown;
    try {
      const info = await file.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.dev !== expected.dev ||
        info.ino !== expected.ino ||
        info.size !== BigInt(reference.bytes)
      )
        throw new ConfigError("模型视图文件已变化或字节数不符");
      raw = Buffer.allocUnsafe(reference.bytes);
      let offset = 0;
      while (offset < raw.length) {
        const { bytesRead } = await file.read(
          raw,
          offset,
          Math.min(1024 * 1024, raw.length - offset),
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (
        offset !== raw.length ||
        after.dev !== expected.dev ||
        after.ino !== expected.ino ||
        after.size !== info.size
      )
        throw new ConfigError("模型视图读取期间文件已变化");
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await closeView(files, file, primary);
    }
    if (
      raw.length !== reference.bytes ||
      raw.length > MODEL_VIEW_MAX_BYTES ||
      createHash("sha256").update(raw).digest("hex") !== reference.hash
    )
      throw new ConfigError("模型视图完整性校验失败");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const view = modelViewSchema.parse(JSON.parse(text));
    if (view.sessionId !== sessionId) throw new ConfigError("模型视图内容不属于本会话");
    if (
      reference.version === 2 &&
      (view.sourceSnapshot !== reference.adoption.sourceSnapshot ||
        view.history.length !== reference.adoption.checkpoint.compactedMessages)
    )
      throw new ConfigError("模型视图与已采用元信息不符");
    // JSON cannot contain present-undefined optional properties (zod's inferred type can).
    return view.history as HistoryEnvelope[];
  } catch (error) {
    throw Object.assign(
      new ConfigError(
        `模型视图恢复失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ),
      { modelViewFiles: files },
    );
  }
}
