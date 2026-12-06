import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { HistorySource } from "./history-source.js";
import { setImmediate } from "node:timers/promises";
import { ConfigError } from "../model/types.js";
import type { TaskHistoryReadInput, TaskHistoryFragment } from "../context/task-history-schema.js";
import { historySourceInfo, readHistoryBytes } from "./session-history-source.js";
import type { TaskHistoryRecord } from "./task-history-record.js";

export interface TaskHistorySnapshot {
  bytes: number;
  sha: string;
  dev: string;
  ino: string;
}
export function sameTaskHistoryFile(info: BigIntStats, snapshot: TaskHistorySnapshot): boolean {
  return (
    String(info.dev) === snapshot.dev &&
    String(info.ino) === snapshot.ino &&
    Number(info.size) >= snapshot.bytes
  );
}
export function historyStamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}
export async function taskHistoryHash(
  file: HistorySource,
  bytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < bytes; offset += 8192) {
    signal?.throwIfAborted();
    hash.update(await readHistoryBytes(file, offset, Math.min(8192, bytes - offset)));
    if (offset % (128 * 1024) === 0) await setImmediate();
  }
  return hash.digest("hex");
}

/** Appends may continue during observation; only the already captured prefix is authoritative. */
export async function confirmTaskHistoryPrefix(
  file: HistorySource,
  path: string,
  initial: BigIntStats,
  snapshot: TaskHistorySnapshot,
  signal?: AbortSignal,
): Promise<boolean> {
  const current = await historySourceInfo(file, path);
  if (!sameTaskHistoryFile(current, snapshot)) return false;
  if (historyStamp(current) === historyStamp(initial)) return true;
  const hash = await taskHistoryHash(file, snapshot.bytes, signal);
  const after = await historySourceInfo(file, path);
  return sameTaskHistoryFile(after, snapshot) && hash === snapshot.sha;
}
export interface TaskHistoryIdentity {
  kind: Exclude<TaskHistoryFragment["kind"], "notice">;
  recordId?: string;
  generation?: number;
  role?: TaskHistoryFragment["role"];
  viewId?: string;
  status?: string;
}
export function taskHistoryIdentity(
  record: TaskHistoryRecord,
  input: TaskHistoryReadInput,
  sessionId?: string,
): { identity?: TaskHistoryIdentity; reason?: string; skip?: boolean; legacy?: boolean } {
  const meta = record.metadata;
  if (sessionId !== undefined) {
    if (meta.get("source") !== "session-task-history" || meta.get("version") !== 1)
      return { reason: "会话历史，旧记录无法精确归到本轮；可从原会话历史查看。", legacy: true };
    if (meta.get("sessionId") !== sessionId) return { reason: "会话宿主身份与原文件不符" };
    if (meta.get("taskId") !== input.taskId) return { skip: true };
  } else if (
    meta.get("version") !== 1 ||
    !["worker-task-history", "worker-task-context"].includes(String(meta.get("source")))
  )
    return { reason: "未知 Task 历史格式，原行保留" };
  if (
    meta.get("taskId") !== input.taskId ||
    (sessionId === undefined && meta.get("rootTaskId") !== input.rootTaskId)
  )
    return { reason: "原记录 Task/root 归属不符，未公开正文" };
  const generation = meta.get("generation"),
    agent = meta.get("agentId");
  if (
    !Number.isSafeInteger(generation) ||
    Number(generation) < 0 ||
    typeof agent !== "string" ||
    agent.length === 0 ||
    agent.length > 256
  )
    return { reason: "原记录缺有效宿主 Agent/世代，未公开正文" };
  const role = meta.get("role"),
    name = meta.get("name"),
    id = meta.get("recordId");
  const context = meta.get("source") === "worker-task-context";
  if (context) {
    if (name !== "codant_task_context" && name !== "codant_compaction_attempt")
      return { reason: "未知 Task 上下文辅助行" };
    if (
      name === "codant_task_context" &&
      !["started", "failed", "adopted"].includes(String(meta.get("status")))
    )
      return { reason: "压缩状态格式不受支持" };
  } else if (
    !(["user", "assistant", "tool", "system"] as unknown[]).includes(role) ||
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 256 ||
    (sessionId === undefined && meta.get("envelope.id") !== id)
  )
    return { reason: "原消息角色或记录 ID 不符，未公开正文" };
  if (
    sessionId === undefined &&
    role === "system" &&
    meta.get("envelope.source") === "system" &&
    meta.get("sharedMemoryFailure.version") === 1
  )
    return { skip: true };
  const viewId = meta.get("viewId");
  const identity: TaskHistoryIdentity = {
    generation: Number(generation),
    kind:
      context || meta.get("compacted") === true
        ? "compact"
        : role === "assistant"
          ? "model"
          : role === "tool"
            ? "tool"
            : "message",
    ...(typeof id === "string" ? { recordId: id } : {}),
    ...(!context ? { role: role as NonNullable<TaskHistoryFragment["role"]> } : {}),
    ...(typeof viewId === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(viewId)
      ? { viewId }
      : {}),
    ...(typeof meta.get("status") === "string"
      ? { status: String(meta.get("status")).slice(0, 64) }
      : {}),
  };
  return { identity };
}
export function taskHistoryNotice(lineOffset: number, reason: string): TaskHistoryFragment {
  return {
    kind: "notice",
    lineOffset,
    field: "notice",
    textOffset: 0,
    text: reason,
    end: true,
    valid: false,
  };
}
export function taskHistoryCursorFailure(): never {
  throw new ConfigError("历史游标与原来源或筛选不符，请刷新原任务历史");
}
