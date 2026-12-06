import type { RecoveredSessionModel } from "./session-model-history.js";
/**
 * 会话历史接口（DDD14 §2.1）：envelope 来源与进程内模型视图转换；
 * 原始记录只追加，配对占位仅用于模型视图，不作为执行事实落盘。
 * codex context_manager/history.rs 1225 行的 TS 适配。
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import type { HostedSearchCall, NeutralMessage } from "../model/types.js";
import { ConfigError } from "../model/types.js";
import { estimateMessage } from "../context/estimate.js";
import { nativeSearchSchema } from "../context/native-search-schema.js";
import { zhipuSearchObservationSchema } from "../model/zhipu-search-observation.js";
import { attachZhipuSearchObservation, zhipuSearchObservationOf } from "./zhipu-search-audit.js";
import {
  DESKTOP_IMAGE_ASSEMBLY_RECORD,
  desktopImageAssemblyOf,
} from "../context/desktop-image-fact.js";
import { unknownPrivateToolMarker } from "../model/tool-continuation.js";
import { chatReasoningSchema } from "../context/chat-reasoning-schema.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import type { ImageContentPart } from "../context/image-reference-schema.js";
import type { SessionGuidanceSource } from "../context/session-guidance-schema.js";
import { setNonInitialUserMessage } from "../context/session-guidance-schema.js";
import {
  readSessionGuidanceSource,
  recoverLogicalSessionGuidance,
} from "./session-guidance-recovery.js";
import { normalizeHistory, orderToolHooks } from "../context/history-view.js";
import { readTurnInterruption } from "../context/turn-interruption.js";
import { copyAntMailOrigin } from "../context/ant-mail-context.js";
import { restoreAntMailHistory } from "./ant-mail-history.js";
import { captureModelHistory, closeModelHistorySource } from "./history-model-source.js";
import type { SessionEntry } from "./session-types.js";
import { readModelView } from "./model-view.js";
import type { ModelViewFiles } from "./model-view.js";
import type { AdoptedModelViewReference } from "../context/model-view-schema.js";
import {
  confirmPendingCompaction,
  modelViewReferencePayload,
} from "./session-compaction-persistence.js";
import type { ModelViewReference } from "../context/model-view-schema.js";
import { SessionHistoryWriter } from "./session-history-writer.js";
import { recordOf } from "./history-record.js";
import { sharedMemoryProofOf } from "../memory/project-evidence.js";
import { restoreTurnInterruptions, turnInterruptionRecord } from "./turn-interruption-history.js";
import { compactionAttemptSchema } from "../context/compaction-attempt-schema.js";
import type { CompactionAttempt } from "../context/compaction-attempt-schema.js";
import { confirmMcpAudit } from "./mcp-audit.js";
import { copySessionHistoryIdentity, sessionHistoryIdentity } from "./session-history-identity.js";
import {
  assertPendingSessionFileAttachments,
  confirmPendingSessionFileAttachments,
  prepareFailedSessionFileAttachments,
} from "./session-file-history.js";
import {
  isUserFileSidecar,
  readUserFileFields,
  restoreUserFileSidecars,
} from "../context/user-file-history.js";

export type HistorySource =
  | "user"
  | "assistant"
  | "tool"
  | "system"
  | "compaction-summary"
  | "retained-injection"
  | "model-repair";

export interface HistoryEnvelope {
  readonly id: string;
  readonly message: NeutralMessage;
  readonly createdAt: number;
  readonly source: HistorySource;
  readonly guidance?: SessionGuidanceSource;
}

const provenance = new WeakMap<NeutralMessage, Omit<HistoryEnvelope, "message">>();
const pendingMcpPrefixes = new WeakMap<
  NonNullable<SessionEntry["pendingHistory"]>,
  {
    readonly start: number;
    readonly messages: readonly HistoryEnvelope[];
  }
>();

/** Host-only provenance: neither a provider field nor an authorization grant. */
export function messageOfEnvelope(
  item: HistoryEnvelope,
  message: NeutralMessage = item.message,
): NeutralMessage {
  copySessionHistoryIdentity(item.message, message);
  copyAntMailOrigin(item.message, message);
  setNonInitialUserMessage(
    message,
    item.guidance !== undefined || item.source === "compaction-summary",
  );
  provenance.set(message, {
    id: item.id,
    createdAt: item.createdAt,
    source: item.source,
    ...(item.guidance === undefined ? {} : { guidance: item.guidance }),
  });
  return message;
}

export function envelope(message: NeutralMessage, source: HistorySource): HistoryEnvelope {
  const item = { id: randomUUID(), message, createdAt: Date.now(), source };
  messageOfEnvelope(item);
  return item;
}

/** Keep known host provenance; only unknown messages default to their role. */
export function envelopesOf(history: readonly NeutralMessage[]): HistoryEnvelope[] {
  return history.map((message) => {
    const known = provenance.get(message);
    return known === undefined
      ? envelope(message, sourceOfRole(message.role))
      : { ...known, message };
  });
}

function sourceOfRole(role: NeutralMessage["role"]): HistorySource {
  if (role === "user") return "user";
  if (role === "assistant") return "assistant";
  if (role === "tool") return "tool";
  return "system";
}

/** 模型可见消息：过滤 retained-injection（宿主内部），compaction-summary 转为 user。 */
export function toModelMessages(items: readonly HistoryEnvelope[]): NeutralMessage[] {
  return items
    .filter(
      (item) =>
        item.source !== "retained-injection" && desktopImageAssemblyOf(item.message) === undefined,
    )
    .map((item) =>
      item.source === "compaction-summary"
        ? messageOfEnvelope(item, { ...item.message, role: "user" as const })
        : item.message,
    );
}

/**
 * Compatibility model-view projection. Only the current batch answers a call;
 * synthetic unknown results are marked and may never become raw audit records.
 */
export function ensurePairing(items: HistoryEnvelope[]): { repaired: number } {
  const originals = new Map(items.map((item) => [item.message, item]));
  const batches = normalizeHistory(items.map((item) => item.message));
  const result = batches.flatMap((batch) =>
    orderToolHooks(batch).map(
      (message) => originals.get(message) ?? envelope(message, "model-repair"),
    ),
  );
  items.length = 0;
  items.push(...result);
  return { repaired: batches.reduce((total, batch) => total + batch.repaired, 0) };
}

function assertPersistable(message: NeutralMessage, source?: HistorySource): void {
  if (message.role === "assistant" && message.nativeSearch !== undefined)
    nativeSearchSchema.parse(message.nativeSearch);
  if (message.role === "assistant" && message.chatReasoning !== undefined)
    chatReasoningSchema.parse(message.chatReasoning);
  if (source === "model-repair" || provenance.get(message)?.source === "model-repair")
    throw new ConfigError("配对占位仅属于模型视图，不能写入原始会话记录");
}

/** Shared local estimate; includes block text, images and structured tool/search facts. */
export function estimateHistoryTokens(items: readonly HistoryEnvelope[]): number {
  return items.reduce((total, item) => total + estimateMessage(item.message), 0);
}

/**
 * 逐条 envelope 兼容接口（测试/工具）；实际生产由 appendSessionHistory 冻结批次。
 * 压缩/全量重写不再走生产（WIKI-035）。
 */
export async function appendPersist(
  sessionsDir: string,
  sessionId: string,
  item: HistoryEnvelope,
): Promise<void> {
  assertPersistable(item.message, item.source);
  await appendRecord(sessionsDir, sessionId, recordOf(item.message, item.source, item));
}

/** 逐条兼容接口：把一条消息追加为会话文件末行（system 不落盘）。 */
export async function appendMessage(
  sessionsDir: string,
  sessionId: string,
  message: NeutralMessage,
  options: { compacted?: boolean } = {},
): Promise<void> {
  assertPersistable(message);
  if (
    message.role === "system" &&
    zhipuSearchObservationOf(message) === undefined &&
    desktopImageAssemblyOf(message) === undefined
  )
    return;
  await appendRecord(sessionsDir, sessionId, {
    ...recordOf(message, message.role, provenance.get(message) ?? envelope(message, message.role)),
    ...(options.compacted === true ? { compacted: true } : {}),
  });
}

/** DDD12 host provenance: append only before new messages, never backfill old bytes. */
export async function appendSessionContext(
  sessionsDir: string,
  sessionId: string,
  workspaceRoot: string,
): Promise<void> {
  if (!isAbsolute(workspaceRoot) || workspaceRoot.includes("\0"))
    throw new ConfigError("会话宿主目录必须是绝对路径，未追加记录");
  await appendRecord(sessionsDir, sessionId, {
    ts: Date.now(),
    role: "system",
    name: "codant_session_context",
    version: 1,
    workspaceRoot,
  });
}

/** Host adoption boundary; never presents a summary or derived tail as raw execution. */
export async function appendModelViewReference(
  dir: string,
  sessionId: string,
  reference: ModelViewReference,
  writer?: SessionHistoryWriter,
): Promise<void> {
  try {
    const payload = modelViewReferencePayload(reference);
    if (writer !== undefined) {
      if (writer.dir !== resolve(dir) || writer.sessionId !== sessionId)
        throw new ConfigError("模型视图引用的追加owner不符");
      await writer.append(payload);
    } else await appendRecord(dir, sessionId, JSON.parse(payload) as Record<string, unknown>);
  } catch (error) {
    throw new ConfigError(
      `模型视图引用追加失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Append the accepted entry's new history, preserving cursor and execution checks. */
export function appendSessionHistory(
  dir: string,
  sessionId: string,
  entry: SessionEntry,
  signal: AbortSignal,
): Promise<void> {
  return appendHistory(dir, sessionId, entry, signal);
}

/** The supervisor calls this only after the physical turn has settled; no execution is resumed. */
export function appendSettledSessionHistory(
  dir: string,
  sessionId: string,
  entry: SessionEntry,
): Promise<void> {
  if (entry.pendingHistory !== undefined || entry.pendingCompaction?.applied === false)
    return Promise.resolve();
  return appendHistory(dir, sessionId, entry);
}

/** Closing owns accepted storage only; an aborted business signal cannot skip these bytes. */
export async function appendClosingSessionHistory(
  dir: string,
  sessionId: string,
  entry: SessionEntry,
): Promise<void> {
  const closing = { session: entry.session, writer: entry.historyWriter };
  if (closing.writer === undefined) throw new ConfigError("原关闭历史writer缺失，未新建owner");
  await appendHistory(dir, sessionId, entry, undefined, closing);
  if (
    entry.pendingHistory !== undefined ||
    entry.persistedMessages !== entry.session.history.length ||
    closing.writer.hasUnconfirmedWork
  )
    throw new ConfigError("关闭历史尚未确认，原批次与未读保留");
}

/** Already produced model facts settle on this captured owner, even after cancellation. */
export async function appendCompactionAttempt(
  dir: string,
  entry: SessionEntry,
  fact: CompactionAttempt,
): Promise<void> {
  const writer = entry.historyWriter;
  if (
    writer === undefined ||
    writer.dir !== resolve(dir) ||
    writer.sessionId !== entry.session.id ||
    entry.pendingHistory !== undefined ||
    entry.pendingCompaction?.applied === false ||
    entry.persistedMessages !== entry.session.history.length
  )
    throw new ConfigError("模型计量的原owner或历史批次未确认，未接受另一批次");
  const record = compactionAttemptSchema.parse(fact);
  const pending = (entry.pendingHistory = {
    end: entry.persistedMessages,
    context: false,
    payload:
      JSON.stringify({
        ts: Date.now(),
        role: "system",
        name: "codant_compaction_attempt",
        ...record,
      }) + "\n",
  });
  await writer.append(pending.payload);
  entry.persistedMessages = pending.end;
  delete entry.pendingHistory;
}

async function appendHistory(
  dir: string,
  sessionId: string,
  entry: SessionEntry,
  signal?: AbortSignal,
  closing?: { session: SessionEntry["session"]; writer: SessionEntry["historyWriter"] },
): Promise<void> {
  const assertClosing = (): void => {
    if (
      closing !== undefined &&
      (entry.session !== closing.session ||
        entry.session.id !== sessionId ||
        closing.writer === undefined ||
        entry.historyWriter !== closing.writer ||
        closing.writer.dir !== resolve(dir) ||
        closing.writer.sessionId !== sessionId)
    )
      throw new ConfigError("原关闭历史owner已变化，未追加或确认其它来源");
  };
  assertClosing();
  if (signal?.aborted) return;
  await confirmPendingCompaction(entry);
  assertClosing();
  if (signal?.aborted) return;
  if (
    !Number.isSafeInteger(entry.persistedMessages) ||
    entry.persistedMessages < 0 ||
    entry.persistedMessages > entry.session.history.length
  )
    throw new ConfigError("历史追加游标无效，未生成或追加批次");
  const writer = (entry.historyWriter ??= new SessionHistoryWriter(dir, sessionId, {
    segmented: true,
  }));
  const originalSession = entry.session;
  if (writer.dir !== resolve(dir) || writer.sessionId !== sessionId)
    throw new ConfigError("会话追加owner目录或ID不符");
  prepareFailedSessionFileAttachments(entry);
  while (
    entry.pendingHistory !== undefined ||
    entry.persistedMessages < entry.session.history.length
  ) {
    assertClosing();
    signal?.throwIfAborted();
    if (signal !== undefined) entry.execution?.assertCurrent();
    if (entry.pendingHistory === undefined) {
      const end = entry.session.history.length;
      const messages = entry.session.history.slice(entry.persistedMessages, end);
      for (const message of messages) assertPersistable(message);
      const context =
        !entry.persistedContext && messages.some((message) => message.role !== "system");
      const records: Record<string, unknown>[] = [];
      if (context) {
        const { workspaceRoot, resumeWorkspaceRoot } = entry.session;
        if (!isAbsolute(workspaceRoot) || workspaceRoot.includes("\0"))
          throw new ConfigError("会话宿主目录必须是绝对路径，未追加记录");
        records.push({
          ts: Date.now(),
          role: "system",
          name: "codant_session_context",
          version: 1,
          workspaceRoot,
          ...(resumeWorkspaceRoot === undefined ? {} : { resumeWorkspaceRoot }),
          ...(entry.session.executionOrigin === undefined
            ? {}
            : {
                executionOrigin: entry.session.executionOrigin,
                sessionId,
                ...(entry.session.taskId === undefined ? {} : { taskId: entry.session.taskId }),
                ...(entry.session.submissionId === undefined
                  ? {}
                  : { submissionId: entry.session.submissionId }),
              }),
        });
      }
      for (const message of messages) {
        if (message.role === "system") {
          if (readTurnInterruption(message) !== undefined) {
            records.push(
              turnInterruptionRecord(
                message,
                sessionId,
                provenance.get(message) ?? envelope(message, "system"),
              ),
            );
            continue;
          }
          if (
            zhipuSearchObservationOf(message) === undefined &&
            desktopImageAssemblyOf(message) === undefined
          )
            continue;
        }
        const record = recordOf(
          message,
          message.role,
          provenance.get(message) ?? envelope(message, message.role),
        );
        const identity = sessionHistoryIdentity(entry, message);
        const proof = identity === undefined ? undefined : sharedMemoryProofOf(message, identity);
        const attributed =
          identity === undefined
            ? record
            : {
                ...record,
                ...identity,
                ...(proof === undefined ? {} : { sharedMemoryScope: proof }),
              };
        records.push(
          entry.session.executionOrigin !== "exec"
            ? attributed
            : {
                ...attributed,
                executionOrigin: "exec",
                sessionId,
                ...(identity === undefined ? {} : { taskId: identity.taskId }),
                ...(entry.session.submissionId === undefined
                  ? {}
                  : { submissionId: entry.session.submissionId }),
              },
        );
      }
      entry.pendingHistory = {
        end,
        context,
        payload: records.length
          ? records.map((record) => JSON.stringify(record)).join("\n") + "\n"
          : "",
      };
      pendingMcpPrefixes.set(entry.pendingHistory, {
        start: entry.persistedMessages,
        messages: envelopesOf(messages),
      });
    }
    const pending = entry.pendingHistory;
    assertClosing();
    assertPendingSessionFileAttachments(entry, pending);
    if (pending.payload.length > 0) await writer.append(pending.payload);
    assertClosing();
    const prefix = pendingMcpPrefixes.get(pending);
    if (
      entry.pendingHistory !== pending ||
      entry.historyWriter !== writer ||
      entry.session !== originalSession ||
      (prefix !== undefined &&
        (entry.persistedMessages !== prefix.start ||
          prefix.messages.some(
            (item, index) => entry.session.history[prefix.start + index] !== item.message,
          )))
    )
      throw new ConfigError("原会话MCP追加批次或消息前缀已变化，安全保存未确认");
    if (pending.payload.length > 0 && prefix !== undefined)
      for (const item of prefix.messages) confirmMcpAudit(item.message, item.id);
    confirmPendingSessionFileAttachments(entry, pending);
    pendingMcpPrefixes.delete(pending);
    entry.persistedMessages = pending.end;
    if (pending.context) entry.persistedContext = true;
    delete entry.pendingHistory;
    if (signal?.aborted) return;
    if (signal !== undefined) entry.execution?.assertCurrent();
    prepareFailedSessionFileAttachments(entry);
  }
}

async function appendRecord(
  sessionsDir: string,
  sessionId: string,
  record: Record<string, unknown>,
): Promise<void> {
  const writer = new SessionHistoryWriter(sessionsDir, sessionId, { segmented: true });
  try {
    await writer.append(`${JSON.stringify(record)}\n`);
  } catch (error) {
    throw Object.assign(new ConfigError("原历史追加未确认", { cause: error }), {
      historyWriter: writer,
    });
  }
}

/** 全量原子重写——WIKI-035 后不再用于生产（压缩改追加 compacted 记录）；仅供测试/修复工具。 */
export async function atomicRewrite(
  sessionsDir: string,
  sessionId: string,
  items: readonly HistoryEnvelope[],
): Promise<void> {
  for (const item of items) assertPersistable(item.message, item.source);
  const path = join(sessionsDir, `${sessionId}.jsonl`);
  const temp = `${path}.tmp-${Date.now()}`;
  const lines = items
    .filter((item) => item.source !== "retained-injection" && item.source !== "system")
    .map((item) =>
      JSON.stringify({
        ts: item.createdAt,
        role: item.message.role,
        content: typeof item.message.content === "string" ? item.message.content : "",
        ...(item.message.role === "tool"
          ? { toolCallId: item.message.toolCallId, name: item.message.name }
          : {}),
        ...(item.message.role === "assistant" && "toolCalls" in item.message
          ? { toolCalls: (item.message as { toolCalls?: unknown }).toolCalls }
          : {}),
        ...(item.source === "compaction-summary" ? { compacted: true } : {}),
      }),
    )
    .join("\n");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(temp, `${lines}\n`, "utf8");
  await rename(temp, path);
}

/** 从文件读取（容忍损坏行跳过——append 中断的后半行；searchCalls 全保真）。 */
export async function loadFromFile(
  sessionsDir: string,
  sessionId: string,
): Promise<HistoryEnvelope[]> {
  return (await loadModelHistory(sessionsDir, sessionId)).items;
}

/** Raw browsing stays separate; this is the explicitly adopted model recovery view. */
interface SavedHostContext {
  readonly workspaceRoot: string;
  readonly resumeWorkspaceRoot?: string;
  readonly executionOrigin?: "exec";
}

function isSavedWorkspaceRoot(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

export async function loadModelHistory(
  sessionsDir: string,
  sessionId: string,
  views?: ModelViewFiles,
  writer?: SessionHistoryWriter,
): Promise<{
  items: HistoryEnvelope[];
  persistentView: boolean;
  legacyCompactCount: number;
  confirmedCompactCount?: number;
  adoptions: AdoptedModelViewReference[];
  hostContext?: SavedHostContext;
  invalidHostContext?: true;
  legacyExecutionOrigin?: "exec";
  modelSelection?: RecoveredSessionModel;
}> {
  const captured = await captureModelHistory(sessionsDir, sessionId, views);
  let primary: { readonly error: unknown } | undefined;
  try {
    const { records, brokenContext } = captured;
    const confirmed = captured.hasGuidance ? await writer?.checkpoint() : undefined;
    const firstRecord = captured.first;
    const legacyExecutionOrigin =
      typeof firstRecord === "object" &&
      firstRecord !== null &&
      !Array.isArray(firstRecord) &&
      "source" in firstRecord &&
      firstRecord.source === "exec" &&
      !brokenContext &&
      captured.context === undefined
        ? ("exec" as const)
        : undefined;
    let hostContext: SavedHostContext | undefined;
    for (const record of captured.context === undefined ? [] : [captured.context]) {
      if (
        typeof record !== "object" ||
        record === null ||
        !("name" in record) ||
        record.name !== "codant_session_context" ||
        !("role" in record) ||
        record.role !== "system"
      )
        continue;
      const resumeWorkspaceRoot =
        "resumeWorkspaceRoot" in record ? record.resumeWorkspaceRoot : undefined;
      hostContext =
        "version" in record &&
        record.version === 1 &&
        "workspaceRoot" in record &&
        isSavedWorkspaceRoot(record.workspaceRoot) &&
        (resumeWorkspaceRoot === undefined || isSavedWorkspaceRoot(resumeWorkspaceRoot))
          ? {
              workspaceRoot: record.workspaceRoot,
              ...(resumeWorkspaceRoot === undefined ? {} : { resumeWorkspaceRoot }),
              ...("executionOrigin" in record && record.executionOrigin === "exec"
                ? { executionOrigin: "exec" as const }
                : {}),
            }
          : undefined;
    }
    let boundary = -1;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (
        typeof record === "object" &&
        record !== null &&
        "role" in record &&
        record.role === "system" &&
        "name" in record &&
        record.name === "codant_model_view"
      ) {
        boundary = i;
        break;
      }
    }
    const reference = records[boundary];
    if (typeof reference === "object" && reference !== null && "broken" in reference)
      throw new ConfigError("最后模型视图引用JSON损坏，未恢复旧视图。", {
        cause: reference.broken,
      });
    let items: HistoryEnvelope[] =
      boundary === -1
        ? []
        : await readModelView(
            sessionsDir,
            sessionId,
            typeof reference === "object" && reference !== null
              ? Object.fromEntries(
                  Object.entries(reference).filter(
                    ([key]) => !["ts", "role", "name"].includes(key),
                  ),
                )
              : reference,
            views,
          );
    const guidance = await recoverLogicalSessionGuidance(
      captured.source,
      captured.selected,
      sessionId,
      items,
      confirmed,
    );
    const interruptions = await restoreTurnInterruptions(
      captured.source,
      captured.selected,
      sessionId,
      items,
      records.slice(boundary + 1),
      reference,
    );
    const viewCount = interruptions.view.length;
    items = interruptions.view;
    for (const item of items) messageOfEnvelope(item);
    let lines = 0,
      hostRecords = 0;
    for (const value of records.slice(boundary + 1)) {
      lines += 1;
      if (!guidance.include(value)) {
        hostRecords += 1;
        continue;
      }
      const interruption = interruptions.tail.get(value);
      if (interruption !== undefined) {
        messageOfEnvelope(interruption);
        items.push(interruption);
        continue;
      }
      if (
        typeof value === "object" &&
        value !== null &&
        "name" in value &&
        value.name === "codant_session_model"
      ) {
        hostRecords += 1;
        continue;
      }
      if (isUserFileSidecar(value)) continue;
      const guidanceSource = readSessionGuidanceSource(value, sessionId);
      const fileFields = readUserFileFields(value, sessionId);
      let contentParts: ImageContentPart[] | undefined;
      if (
        value !== null &&
        typeof value === "object" &&
        "role" in value &&
        (value.role === "user" || value.role === "tool")
      ) {
        try {
          if ("contentParts" in value) contentParts = imageContentSchema.parse(value.contentParts);
          else if (value.role === "user" && "images" in value) {
            if (!Array.isArray(value.images) || value.images.length > 4)
              throw new Error("旧图片引用数组无效");
            contentParts = imageContentSchema.parse([
              {
                type: "text",
                text: "content" in value && typeof value.content === "string" ? value.content : "",
              },
              ...value.images.map((image) => ({
                type: "imageRef",
                image:
                  image !== null && typeof image === "object"
                    ? {
                        ...image,
                        version: 0,
                        sourceSessionId: sessionId,
                        ...(hostContext?.executionOrigin === "exec" ? { storage: "history" } : {}),
                      }
                    : image,
              })),
            ]);
          }
        } catch (cause) {
          throw new ConfigError("原图片引用损坏；未恢复为无图历史：" + sessionId, { cause });
        }
      }
      try {
        const record = value as {
          ts?: number;
          recordId?: unknown;
          role?: string;
          content?: string;
          toolCallId?: string;
          name?: string;
          toolCalls?: { callId: string; name: string; arguments: string }[];
          searchCalls?: HostedSearchCall[];
          nativeSearch?: unknown;
          chatReasoning?: unknown;
          zhipuSearchObservation?: unknown;
          compacted?: boolean;
          version?: unknown;
          workspaceRoot?: unknown;
        };
        if (record?.role === "system" && record.name === "codant_session_context") {
          if (
            record.version === 1 &&
            typeof record.workspaceRoot === "string" &&
            isAbsolute(record.workspaceRoot) &&
            !record.workspaceRoot.includes("\0")
          )
            hostRecords += 1;
          continue;
        }
        if (record?.role === "system" && record.name === DESKTOP_IMAGE_ASSEMBLY_RECORD) {
          hostRecords += 1;
          continue;
        }
        if (record?.role === "system" && record.name === "codant_compaction_attempt") continue;
        if (record?.role === "system" && Object.hasOwn(record, "zhipuSearchObservation")) continue;
        if (
          record === null ||
          typeof record !== "object" ||
          !["user", "assistant", "tool", "system"].includes(record.role ?? "") ||
          (record.content !== undefined && typeof record.content !== "string")
        )
          continue;
        const source: HistorySource =
          record.compacted === true
            ? "compaction-summary"
            : record.role === "user"
              ? "user"
              : record.role === "assistant"
                ? "assistant"
                : record.role === "tool"
                  ? "tool"
                  : "system";
        const native = nativeSearchSchema.safeParse(record.nativeSearch);
        const nativeValue = native.success
          ? native.data
          : Object.hasOwn(record, "nativeSearch")
            ? unknownPrivateToolMarker()
            : undefined;
        const reasoning = chatReasoningSchema.safeParse(record.chatReasoning);
        const message: NeutralMessage =
          record.role === "tool"
            ? {
                role: "tool",
                ...(contentParts === undefined ? {} : { contentParts }),
                toolCallId: record.toolCallId ?? "",
                name: record.name ?? "",
                content: record.content ?? "",
              }
            : record.role === "assistant"
              ? {
                  role: "assistant",
                  content: record.content ?? "",
                  ...(nativeValue !== undefined ? { nativeSearch: nativeValue } : {}),
                  ...(reasoning.success ? { chatReasoning: reasoning.data } : {}),
                  ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
                  ...(record.searchCalls !== undefined && record.searchCalls.length > 0
                    ? { searchCalls: record.searchCalls }
                    : {}),
                }
              : {
                  ...(record.role === "user" && contentParts !== undefined ? { contentParts } : {}),
                  ...(record.role === "user" && fileFields !== undefined ? fileFields : {}),
                  role: record.role as "user" | "assistant" | "system",
                  content: record.content ?? "",
                };
        if (message.role === "assistant" && Object.hasOwn(record, "zhipuSearchObservation")) {
          // Corrupt metadata remains in the raw record; it never becomes model authority.
          try {
            const observed = zhipuSearchObservationSchema.safeParse(record.zhipuSearchObservation);
            if (observed.success) attachZhipuSearchObservation(message, observed.data);
          } catch {
            // History remains readable; the memory reader rejects invalid source metadata.
          }
        }
        const item = envelope(message, source);
        const loaded = {
          ...item,
          ...(guidanceSource === undefined ? {} : { guidance: guidanceSource }),
          ...(typeof record.recordId === "string" &&
          record.recordId.length > 0 &&
          record.recordId.length <= 256 &&
          !/[\0\r\n]/u.test(record.recordId)
            ? { id: record.recordId }
            : {}),
          createdAt: record.ts ?? item.createdAt,
        };
        messageOfEnvelope(loaded);
        items.push(loaded);
      } catch {
        // 损坏行跳过
      }
    }
    items = restoreUserFileSidecars(
      items,
      records.slice(boundary + 1).filter(guidance.include),
      sessionId,
    );
    await restoreAntMailHistory(captured.source, captured.selected, items, viewCount, reference);
    for (const item of items) messageOfEnvelope(item);
    if (items.length === 0 && captured.nonempty && hostRecords !== lines) {
      throw new ConfigError(`会话 ${sessionId} 内容损坏或格式不受支持，未恢复。`);
    }
    const references = captured.adoptions;
    const last = references.at(-1);
    const legacyCompactCount = captured.legacyCompactCount;
    return {
      items,
      persistentView: boundary !== -1,
      ...(captured.modelSelection === undefined ? {} : { modelSelection: captured.modelSelection }),
      ...(hostContext === undefined ? {} : { hostContext }),
      ...(brokenContext || (captured.context !== undefined && hostContext === undefined)
        ? { invalidHostContext: true as const }
        : {}),
      ...(legacyExecutionOrigin === undefined ? {} : { legacyExecutionOrigin }),
      legacyCompactCount,
      ...(last?.version === 2 ? { confirmedCompactCount: last.adoption.confirmedCount } : {}),
      adoptions: references.filter(
        (value): value is AdoptedModelViewReference => value.version === 2,
      ),
    };
  } catch (error) {
    primary = { error };
    throw error;
  } finally {
    await closeModelHistorySource(captured.source, primary);
  }
}
