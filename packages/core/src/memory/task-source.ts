import { HistorySource } from "../ant/history-source.js";
import { createHash } from "node:crypto";
import { join } from "node:path";

import type { ModelViewFiles } from "../ant/model-view.js";
import {
  assertHistorySource,
  historySourceInfo,
  readHistoryBytes,
} from "../ant/session-history-source.js";
import {
  memoryTaskCaptureSchema,
  memoryTaskIdentitySchema,
  memoryTaskSourceSchema,
} from "../context/memory-task-source-schema.js";
import type {
  MemoryTaskCapture,
  MemoryTaskIdentity,
  MemoryTaskSource,
} from "../context/memory-task-source-schema.js";
import type { MemorySessionRecord } from "./session-source.js";
import { MemoryEvidencePairing, memoryTaskToolName } from "./evidence-pairing.js";
import { zhipuSearchObservationSchema } from "../model/zhipu-search-observation.js";
import { hasUnprovedMemoryInputs, isSharedMemoryScope } from "./session-memory-evidence.js";
import { memoryAntibodyWatermark } from "./antibody-source.js";
import { ChildTaskTrace } from "./child-task-trace.js";
import type { ChildMemoryTrace } from "./child-task-trace.js";

export interface MemoryTaskRead {
  readonly source: MemoryTaskSource;
  readonly records: readonly MemorySessionRecord[];
  readonly eligible: boolean;
  readonly sharedMemoryScope?: string;
  readonly sharedFailureScope?: string;
  readonly childTrace?: ChildMemoryTrace;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const externalTool = (name: string): boolean =>
  name === "web_fetch" || name === "web_search" || name.startsWith("mcp__");

/** Scan the complete original source while retaining only a bounded extraction preview. */
export async function readMemoryTask(
  directory: string,
  input: MemoryTaskCapture,
  files: ModelViewFiles,
  signal?: AbortSignal,
): Promise<MemoryTaskRead> {
  const capture = memoryTaskCaptureSchema.parse(input);
  let identity: MemoryTaskIdentity | undefined;
  signal?.throwIfAborted();
  const path = join(directory, capture.taskId + ".jsonl");
  const file = await HistorySource.open(path, files, signal);
  let failure: unknown;
  try {
    const before = await historySourceInfo(file, path),
      hash = createHash("sha256");
    let offset = 0,
      line = "",
      lineBytes = 0,
      count = 0,
      external = false,
      previewChars = 0;
    let firstUser: MemorySessionRecord | undefined;
    const failureWatermark =
      capture.status === "failed" &&
      capture.generation !== undefined &&
      capture.failure !== undefined &&
      capture.failure.trim().length > 0
        ? memoryAntibodyWatermark({ title: capture.title, failure: capture.failure })
        : undefined;
    let shareable =
      capture.rootTaskId === capture.taskId &&
      (capture.status === "completed" || failureWatermark !== undefined);
    let sharedScope: string | undefined;
    let originalFailureId: string | undefined;
    let sawModelResult = false;
    const childTrace =
      capture.status === "completed" && capture.taskId !== capture.rootTaskId
        ? new ChildTaskTrace(capture)
        : undefined;
    const records: MemorySessionRecord[] = [];
    const pairing = new MemoryEvidencePairing();
    const pending = new Map<string, string>();
    let decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const consume = (): void => {
      const row = object(JSON.parse(line));
      identity ??= memoryTaskIdentitySchema.parse({
        ...capture,
        agentId: capture.agentId ?? row?.agentId,
        generation: capture.generation ?? row?.generation,
      });
      if (
        row === undefined ||
        row.version !== 1 ||
        row.taskId !== identity.taskId ||
        row.rootTaskId !== identity.rootTaskId ||
        row.agentId !== identity.agentId ||
        row.generation !== identity.generation ||
        row.workspaceRoot !== identity.workspaceRoot
      )
        throw new Error("Task记忆原始轨迹身份或项目不符，未抽取");
      if (row.source === "worker-task-context") {
        shareable = false;
        childTrace?.reject();
        pairing.boundary();
        if (row.name !== "codant_task_context" && row.name !== "codant_compaction_attempt")
          throw new Error("Task记忆包含未知上下文辅助记录");
        return;
      }
      const envelope = object(row.envelope),
        message = object(row.message);
      if (
        row.source !== "worker-task-history" ||
        message === undefined ||
        envelope === undefined ||
        envelope.id !== row.recordId ||
        envelope.source === "model-repair" ||
        envelope.source === "compaction-summary" ||
        row.compacted === true ||
        message.role !== row.role ||
        JSON.stringify(envelope.message) !== JSON.stringify(message) ||
        !["system", "user", "assistant", "tool"].includes(String(row.role)) ||
        typeof row.content !== "string"
      )
        throw new Error("Task记忆缺原始消息事实，未采用模型视图或修复记录");
      const content =
        typeof message.content === "string"
          ? message.content
          : Array.isArray(message.content)
            ? message.content
                .map(object)
                .filter((part) => part?.type === "text")
                .map((part) => part?.text)
                .join("\n")
            : undefined;
      if (
        row.content !== content ||
        ["toolCallId", "name", "toolCalls", "searchCalls", "nativeSearch"].some(
          (key) => JSON.stringify(row[key]) !== JSON.stringify(message[key]),
        )
      )
        throw new Error("Task消息投影与原始事实不一致，未抽取记忆");
      const observation = object(row.observation);
      childTrace?.accept(row, envelope, message, observation, row.content, count);
      if (shareable) {
        if (
          sharedScope !== undefined ||
          (count === 0 &&
            (row.role !== "user" || row.content !== capture.title || envelope.source !== "user")) ||
          (count > 0 && row.role === "user") ||
          hasUnprovedMemoryInputs(row) ||
          (row.role === "assistant" &&
            (observation?.kind !== "model-result" ||
              observation.hostedDispatchUnconfirmed === true))
        )
          shareable = false;
        else if (row.role === "system") {
          const receipt = object(row.sharedMemoryFailure);
          if (
            failureWatermark === undefined ||
            envelope.source !== "system" ||
            !sawModelResult ||
            Object.hasOwn(row, "sharedMemoryScope")
          )
            shareable = false;
          else if (
            originalFailureId === undefined &&
            !Object.hasOwn(row, "sharedMemoryFailure") &&
            typeof row.recordId === "string" &&
            row.content.startsWith("执行未完成：")
          )
            originalFailureId = row.recordId;
          else if (
            originalFailureId !== undefined &&
            row.content === "" &&
            receipt?.version === 1 &&
            receipt.failureRecordId === originalFailureId &&
            receipt.watermark === failureWatermark &&
            isSharedMemoryScope(receipt.scope)
          )
            sharedScope = receipt.scope;
          else shareable = false;
        } else if (originalFailureId !== undefined || Object.hasOwn(row, "sharedMemoryFailure")) {
          shareable = false;
        } else if (Object.hasOwn(row, "sharedMemoryScope")) {
          if (
            capture.status === "completed" &&
            row.role === "assistant" &&
            observation?.finishReason === "stop" &&
            row.content.trim().length > 0 &&
            (row.toolCalls === undefined ||
              (Array.isArray(row.toolCalls) && row.toolCalls.length === 0)) &&
            isSharedMemoryScope(row.sharedMemoryScope)
          )
            sharedScope = row.sharedMemoryScope;
          else shareable = false;
        }
      }
      if (row.role === "assistant" && observation?.kind === "model-result") sawModelResult = true;
      if (
        (row.role === "system" && observation?.kind === "hosted-search-dispatch-unconfirmed") ||
        (row.role === "assistant" &&
          (observation?.kind === "model-result" || observation?.kind === "model-partial") &&
          observation.hostedDispatchUnconfirmed === true)
      )
        external = true;
      if (Object.hasOwn(row, "zhipuSearchObservation")) {
        let valid = false;
        try {
          valid =
            (row.role === "assistant" || row.role === "system") &&
            zhipuSearchObservationSchema.safeParse(row.zhipuSearchObservation).success;
        } catch {
          throw new Error("Task搜索来源记录无效，未抽取记忆");
        }
        if (!valid) throw new Error("Task搜索来源记录无效，未抽取记忆");
        external = true;
      }
      count += 1;
      if (row.role === "assistant") {
        if (pending.size > 0) throw new Error("Task原工具结果未配对，未抽取记忆");
        if (row.toolCalls !== undefined && !Array.isArray(row.toolCalls))
          throw new Error("Task工具调用事实无效");
        for (const value of (row.toolCalls ?? []) as unknown[]) {
          const call = object(value);
          if (
            typeof call?.callId !== "string" ||
            typeof call.name !== "string" ||
            pending.has(call.callId) ||
            pending.size >= 128
          )
            throw new Error("Task工具调用身份无效或超过上限");
          pending.set(call.callId, call.name);
          external ||= externalTool(call.name);
        }
        if (row.searchCalls !== undefined && !Array.isArray(row.searchCalls))
          throw new Error("Task原生搜索事实无效");
        external ||= Array.isArray(row.searchCalls) && row.searchCalls.length > 0;
        external ||= row.nativeSearch !== undefined;
      }
      if (row.role === "tool") {
        if (
          typeof row.toolCallId !== "string" ||
          typeof row.name !== "string" ||
          pending.get(row.toolCallId) !== row.name
        )
          throw new Error("Task工具结果缺原调用来源");
        pending.delete(row.toolCallId);
        external ||= externalTool(row.name);
      }
      if (row.role === "system") {
        pairing.boundary();
        return;
      }
      const calls =
        row.role === "assistant" && Array.isArray(row.toolCalls)
          ? (row.toolCalls as { name: string; callId?: unknown }[])
          : [];
      const selectedCalls = calls.slice(0, 32).map((call) => ({
        original: call,
        preview: { name: memoryTaskToolName(call.name) },
      }));
      const record: MemorySessionRecord = {
        role: String(row.role),
        content: row.content.slice(0, 2_000),
        ...(row.content.length > 2_000 ? { contentTruncated: true } : {}),
        ...(row.role === "tool" && typeof row.name === "string"
          ? { name: memoryTaskToolName(row.name) }
          : {}),
        ...(row.role === "assistant" && Array.isArray(row.toolCalls)
          ? {
              toolCalls: selectedCalls.map(({ preview }) => preview),
              ...(calls.length > selectedCalls.length ? { toolCallsTruncated: true } : {}),
            }
          : {}),
      };
      if (row.role === "assistant") pairing.assistant(calls, selectedCalls);
      else if (row.role === "tool") pairing.tool(row.toolCallId, row.name, record);
      else pairing.boundary();
      if (firstUser === undefined && row.role === "user") firstUser = record;
      records.push(record);
      previewChars += (record.content?.length ?? 0) + 20;
      while (previewChars > 10_000 && records.length > 1) {
        const removed = records.shift();
        if (removed === undefined) throw new Error("Task记忆预览游标无效");
        previewChars -= (removed.content?.length ?? 0) + 20;
      }
    };
    while (offset < Number(before.size)) {
      signal?.throwIfAborted();
      const chunk = await readHistoryBytes(
        file,
        offset,
        Math.min(64 * 1024, Number(before.size) - offset),
      );
      hash.update(chunk);
      offset += chunk.length;
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start),
          end = lf < 0 ? chunk.length : lf;
        const part = chunk.subarray(start, end);
        lineBytes += part.length;
        if (lineBytes > 64 * 1024 * 1024) throw new Error("Task原始行超过64MiB，未截断抽取");
        line += decoder.decode(part, { stream: true });
        if (lf < 0) break;
        line += decoder.decode();
        if (line.trim()) consume();
        line = "";
        lineBytes = 0;
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        start = lf + 1;
      }
    }
    if (lineBytes !== 0) throw new Error("Task原始末行保存未确认，未抽取记忆");
    pairing.boundary();
    if (identity === undefined || count === 0 || pending.size !== 0)
      throw new Error("Task轨迹为空或原工具结果未完整配对");
    assertHistorySource(await historySourceInfo(file, path), before);
    signal?.throwIfAborted();
    if (firstUser !== undefined && !records.includes(firstUser)) records.unshift(firstUser);
    const childProof = external ? undefined : childTrace?.result();
    return {
      source: Object.freeze(
        memoryTaskSourceSchema.parse({ ...identity, watermark: `sha256-v1:${hash.digest("hex")}` }),
      ),
      records: Object.freeze(records),
      eligible: !external,
      ...(childProof === undefined ? {} : { childTrace: childProof }),
      ...(shareable && sharedScope !== undefined && !external
        ? capture.status === "completed"
          ? { sharedMemoryScope: sharedScope }
          : { sharedFailureScope: sharedScope }
        : {}),
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (close) {
      throw failure === undefined
        ? close
        : new AggregateError([failure, close], "Task记忆读取及原文件关闭未确认", {
            cause: failure,
          });
    }
  }
}
