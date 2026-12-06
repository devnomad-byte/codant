import { createHash } from "node:crypto";
import { join } from "node:path";

import { LogicalHistorySource, memoryToolSpecsV2 } from "@codant/core/ant";
import type { HistorySourceFiles } from "@codant/core/ant";

import type { ChildProjectMemorySource } from "./scout-subtask-types.js";

const TASK_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const MAX_PREFIX_BYTES = 4 * 1024 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_PREFIX_RECORDS = 1024;
const memoryReads = new Set(memoryToolSpecsV2().map(({ name }) => name));
const forbiddenInputs = [
  "executionOrigin",
  "compacted",
  "antMailOrigin",
  "files",
  "contentParts",
  "nativeSearch",
  "searchCalls",
  "zhipuSearchObservation",
  "mcpAudit",
  "desktop",
  "desktopImageAssembly",
  "guidance",
];

type ParentHistoryIdentity = Readonly<{
  workspaceRoot: string;
  parentTitle: string;
  childTitle: string;
}>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function originalChildArguments(raw: unknown, digest: string, title: string): boolean {
  if (typeof raw !== "string" || createHash("sha256").update(raw).digest("hex") !== digest)
    return false;
  const args = object(JSON.parse(raw));
  return (
    args?.task === title &&
    args.caste === "scout" &&
    (args.files === undefined || (Array.isArray(args.files) && args.files.length === 0))
  );
}

function childAccepted(content: string, childTaskId: string): boolean {
  const suffix = "）。用 wait_ants 收集结果。";
  return (
    content.endsWith(suffix) &&
    ["子任务已派发", "子任务已排队（将自动派出）"].some((decision) =>
      content.startsWith(`${decision}：taskId=${childTaskId}（`),
    )
  );
}

/** Confirm only the committed parent prefix through the original spawn/result pair. */
export async function verifyChildMemoryParentHistory(
  historyDirectory: string,
  source: ChildProjectMemorySource,
  identity: ParentHistoryIdentity,
  signal?: AbortSignal,
  files?: HistorySourceFiles,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!TASK_ID.test(source.parentTaskId) || !TASK_ID.test(source.childTaskId)) return false;
  const history = await LogicalHistorySource.open(
    join(historyDirectory, `${source.parentTaskId}.jsonl`),
    files,
    signal,
  );
  let failure: unknown;
  try {
    const records = new Set<string>();
    const calls = new Set<string>();
    const pending = new Map<string, string>();
    const acceptRecord = (text: string): boolean | undefined => {
      const row = object(JSON.parse(text));
      const envelope = object(row?.envelope);
      const message = object(row?.message);
      const observation = object(row?.observation);
      if (
        row?.version !== 1 ||
        row.source !== "worker-task-history" ||
        row.taskId !== source.parentTaskId ||
        row.rootTaskId !== source.parentTaskId ||
        row.agentId !== source.parentAgentId ||
        row.generation !== source.parentGeneration ||
        row.workspaceRoot !== identity.workspaceRoot ||
        typeof row.recordId !== "string" ||
        !row.recordId ||
        records.has(row.recordId) ||
        typeof row.content !== "string" ||
        message === undefined ||
        envelope?.id !== row.recordId ||
        envelope.source !== row.role ||
        message.role !== row.role ||
        JSON.stringify(envelope.message) !== JSON.stringify(message) ||
        message.content !== row.content ||
        forbiddenInputs.some((field) => Object.hasOwn(row, field) || Object.hasOwn(message, field))
      )
        return false;
      const first = records.size === 0;
      records.add(row.recordId);
      if (first)
        return row.role === "user" && row.content === identity.parentTitle ? undefined : false;

      if (row.role === "assistant") {
        if (
          pending.size !== 0 ||
          observation?.kind !== "model-result" ||
          observation.finishReason !== "tool_use" ||
          observation.hostedDispatchUnconfirmed !== undefined ||
          !Array.isArray(row.toolCalls) ||
          row.toolCalls.length === 0 ||
          JSON.stringify(row.toolCalls) !== JSON.stringify(message.toolCalls)
        )
          return false;
        for (const value of row.toolCalls as unknown[]) {
          const call = object(value);
          if (
            typeof call?.callId !== "string" ||
            typeof call.name !== "string" ||
            calls.has(call.callId)
          )
            return false;
          if (call.callId === source.callId || call.name === "spawn_ant") {
            if (
              row.toolCalls.length !== 1 ||
              call.callId !== source.callId ||
              call.name !== "spawn_ant" ||
              !originalChildArguments(call.arguments, source.argumentsSHA256, identity.childTitle)
            )
              return false;
          } else if (!memoryReads.has(call.name)) {
            return false;
          }
          calls.add(call.callId);
          pending.set(call.callId, call.name);
        }
        return undefined;
      }

      if (
        row.role !== "tool" ||
        typeof row.toolCallId !== "string" ||
        typeof row.name !== "string" ||
        row.toolCallId !== message.toolCallId ||
        row.name !== message.name ||
        pending.get(row.toolCallId) !== row.name ||
        observation?.kind !== "tool-result" ||
        (observation.isError !== undefined && observation.isError !== false)
      )
        return false;
      pending.delete(row.toolCallId);
      return row.toolCallId === source.callId
        ? childAccepted(row.content, source.childTaskId)
        : undefined;
    };

    const chunk = Buffer.alloc(16 * 1024);
    const hash = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let position = 0;
    let recordBytes = 0;
    let line = "";
    while (position < MAX_PREFIX_BYTES) {
      signal?.throwIfAborted();
      const { bytesRead } = await history.read(
        chunk,
        0,
        Math.min(chunk.length, MAX_PREFIX_BYTES - position),
        position,
      );
      if (bytesRead === 0) throw new Error("原父任务派工回执尚未确认落盘");
      const bytes = chunk.subarray(0, bytesRead);
      for (let offset = 0; offset < bytesRead;) {
        const lf = bytes.indexOf(10, offset);
        const end = lf < 0 ? bytesRead : lf + 1;
        const part = bytes.subarray(offset, end);
        recordBytes += part.length;
        if (recordBytes > MAX_RECORD_BYTES || records.size >= MAX_PREFIX_RECORDS) return false;
        hash.update(part);
        line += decoder.decode(part, { stream: lf < 0 });
        offset = end;
        if (lf < 0) break;
        const verified = acceptRecord(line);
        if (verified !== undefined) {
          if ((await history.hash(position + end, signal)) !== hash.digest("hex"))
            throw new Error("原父任务派工前缀已变化");
          signal?.throwIfAborted();
          return verified;
        }
        line = "";
        recordBytes = 0;
      }
      position += bytesRead;
    }
    return false;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await history.close();
    } catch (close) {
      throw failure === undefined
        ? close
        : new AggregateError([failure, close], "原父任务派工前缀读取及关闭未确认", {
            cause: failure,
          });
    }
  }
}
