import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { HistorySource } from "./history-source.js";
import { join } from "node:path";
import { ConfigError } from "../model/types.js";
import { taskContextViewSchema } from "../context/task-context-schema.js";
import type {
  TaskHistoryReadInput,
  TaskHistoryReadResult,
} from "../context/task-history-schema.js";
import type { ModelViewFiles } from "./model-view.js";
import { TaskHistoryRecord } from "./task-history-record.js";
import { TaskHistoryRedactor } from "./task-history-redaction.js";
import { taskHistoryIdentity } from "./task-history-source.js";
import type { TaskHistorySnapshot } from "./task-history-source.js";
import {
  assertHistorySource,
  historySourceInfo,
  readHistoryBytes,
} from "./session-history-source.js";

/** Adopted Task views are <=1MiB standalone JSON documents; large raw JSONL is always tokenized. */
export async function readTaskContextHistory(
  dir: string,
  input: TaskHistoryReadInput,
  snapshot: TaskHistorySnapshot,
  raw: HistorySource,
  files: ModelViewFiles,
  signal?: AbortSignal,
): Promise<TaskHistoryReadResult> {
  let offset = 0,
    line = 0,
    parser: TaskHistoryRecord | undefined = new TaskHistoryRecord(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let invalidLine: number | undefined;
  const pushBytes = (bytes: Uint8Array, stream: boolean): void => {
    if (parser === undefined) return;
    let text: string;
    try {
      text = decoder.decode(bytes, { stream });
    } catch {
      // No part of a record with invalid UTF-8 can authorize opening a view.
      parser = undefined;
      return;
    }
    parser.push(text);
  };
  let reference:
    | {
        file: string;
        bytes: number;
        hash: string;
        line: number;
        generation: number;
        agentId: string;
      }
    | undefined;
  while (offset < snapshot.bytes) {
    signal?.throwIfAborted();
    const buffer = await readHistoryBytes(raw, offset, Math.min(8192, snapshot.bytes - offset));
    let start = 0;
    for (let index = 0; index < buffer.length; index++) {
      if (buffer[index] !== 10) continue;
      pushBytes(buffer.subarray(start, index), false);
      if (parser === undefined) invalidLine ??= line;
      const meta = parser?.metadata;
      if (
        parser !== undefined &&
        parser.finish().failure === undefined &&
        taskHistoryIdentity(parser, input).identity?.kind === "compact" &&
        meta?.get("status") === "adopted" &&
        meta.get("viewId") === input.viewId
      ) {
        const name = meta.get("reference.file"),
          bytes = meta.get("reference.bytes"),
          hash = meta.get("reference.hash");
        if (
          reference !== undefined ||
          name !== `${input.taskId}.${input.viewId}.json` ||
          !Number.isSafeInteger(bytes) ||
          Number(bytes) <= 0 ||
          Number(bytes) > 1024 * 1024 ||
          typeof hash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(hash) ||
          meta.get("reference.hashAlgorithm") !== "sha256-utf8-v1" ||
          meta.get("contextSource.taskId") !== input.taskId ||
          meta.get("contextSource.rootTaskId") !== input.rootTaskId ||
          meta.get("contextSource.agentId") !== meta.get("agentId") ||
          meta.get("contextSource.generation") !== meta.get("generation")
        )
          throw new ConfigError("原 adopted 视图引用重复或身份不符，未读取其它文件");
        reference = {
          file: name,
          bytes: Number(bytes),
          hash,
          line,
          generation: Number(meta.get("generation")),
          agentId: String(meta.get("agentId")),
        };
      }
      line = offset + index + 1;
      start = index + 1;
      parser = new TaskHistoryRecord();
      decoder = new TextDecoder("utf-8", { fatal: true });
    }
    if (start < buffer.length) pushBytes(buffer.subarray(start), true);
    offset += buffer.length;
  }
  const warnings: string[] = [];
  if (invalidLine !== undefined)
    warnings.push(`原 Task 历史含无效 UTF-8 记录，首处字节偏移 ${invalidLine}。`);
  if (line < snapshot.bytes) warnings.push("原 Task 历史的最后一行未确认保存。");
  const sourceWarning = warnings.join("");
  const base = {
    taskId: input.taskId,
    rootTaskId: input.rootTaskId,
    source: input.source,
    capturedBytes: snapshot.bytes,
    sourceSHA256: snapshot.sha,
    progress: { readBytes: snapshot.bytes, totalBytes: snapshot.bytes },
    complete: true,
  };
  if (reference === undefined)
    return {
      ...base,
      state: "missing",
      data: [],
      reason:
        sourceWarning === ""
          ? "原 Task 历史没有此视图的已保存 adopted 引用。"
          : sourceWarning + "未确认此视图的已保存 adopted 引用。",
    };
  const directory = join(dir, "views"),
    info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new ConfigError("原 Task 视图目录必须是普通目录");
  const path = join(directory, reference.file),
    file = await files.open(path, "r", input.taskId);
  let primary: unknown;
  try {
    const source = await historySourceInfo(file, path);
    if (Number(source.size) !== reference.bytes) throw new ConfigError("原模型视图字节数不符");
    const chunks: Buffer[] = [];
    for (let position = 0; position < reference.bytes; position += 8192) {
      signal?.throwIfAborted();
      chunks.push(
        await readHistoryBytes(file, position, Math.min(8192, reference.bytes - position)),
      );
    }
    const body = Buffer.concat(chunks);
    if (createHash("sha256").update(body).digest("hex") !== reference.hash)
      throw new ConfigError("原模型视图 hash 不符");
    const view = taskContextViewSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
    );
    if (
      view.viewId !== input.viewId ||
      view.source.taskId !== input.taskId ||
      view.source.rootTaskId !== input.rootTaskId ||
      view.source.agentId !== reference.agentId ||
      view.source.generation !== reference.generation
    )
      throw new ConfigError("原模型视图宿主身份不符");
    assertHistorySource(await historySourceInfo(file, path), source);
    return {
      ...base,
      state: "readable",
      ...(sourceWarning === "" ? {} : { reason: sourceWarning }),
      data: [
        {
          kind: "compact",
          lineOffset: reference.line,
          generation: reference.generation,
          viewId: view.viewId,
          field: "summary",
          textOffset: 0,
          text: new TaskHistoryRedactor().push(view.summary, true),
          end: true,
          valid: true,
        },
        {
          kind: "compact",
          lineOffset: reference.line,
          generation: reference.generation,
          viewId: view.viewId,
          field: "context-view",
          textOffset: 0,
          text: new TaskHistoryRedactor().push(
            JSON.stringify({
              modelUsed: view.modelUsed,
              beforeTokens: view.beforeTokens,
              afterTokens: view.afterTokens,
              sourceSnapshot: view.source.sourceSnapshot,
              previousViewId: view.previousViewId,
            }),
            true,
          ),
          end: true,
          valid: true,
        },
      ],
    };
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      await files.close(file);
    } catch (error) {
      if (primary !== undefined)
        throw new AggregateError([primary, error], "原视图读取及关闭未确认", { cause: primary });
      throw error;
    }
  }
}
