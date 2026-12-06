import type { HistorySource } from "./history-source.js";
import { parseModelHistoryRecord } from "./history-model-source.js";
import { createHash } from "node:crypto";
import { ConfigError } from "../model/types.js";
import {
  sessionGuidanceAdoptionSchema,
  sessionGuidanceSourceSchema,
} from "../context/session-guidance-schema.js";
import type {
  SessionGuidanceSource,
  SessionHistoryCheckpoint,
} from "../context/session-guidance-schema.js";
import { isUserFileSidecar, userFileSidecarSchema } from "../context/user-file-history.js";
import type { HistoryEnvelope } from "./history-manager.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isSessionGuidanceRecord(value: unknown): boolean {
  const item = record(value);
  return item !== undefined && ("guidance" in item || item.name === "codant_guidance_adoption");
}

export function readSessionGuidanceSource(
  value: unknown,
  sessionId: string,
): SessionGuidanceSource | undefined {
  const item = record(value);
  if (item === undefined || !("guidance" in item)) return undefined;
  const parsed = sessionGuidanceSourceSchema.safeParse(item.guidance);
  if (
    !parsed.success ||
    item.role !== "user" ||
    item.recordId !== parsed.data.userRecordId ||
    parsed.data.activity.sessionId !== sessionId ||
    typeof item.content !== "string" ||
    !Number.isSafeInteger(item.ts) ||
    (item.ts as number) < 0
  )
    throw new ConfigError("原指导用户记录来源损坏，原审计保留，未恢复模型");
  return parsed.data;
}

/** Existing full-load recovery: one pending body reference, transient IDs, no guidance body cache. */
export function recoverSessionGuidance(
  raw: string,
  records: readonly unknown[],
  sessionId: string,
  view: readonly HistoryEnvelope[],
  confirmed?: SessionHistoryCheckpoint,
): {
  readonly include: (value: unknown) => boolean;
} {
  if (!records.some(isSessionGuidanceRecord)) {
    if (view.some((item) => item.guidance !== undefined))
      throw new ConfigError("模型视图的指导缺原审计来源，未恢复");
    return { include: () => true };
  }
  const seen = new Set<string>();
  const excluded = new WeakSet<object>();
  const remainingView = new Map(view.map((item) => [item.id, item]));
  let pending:
    | {
        source: SessionGuidanceSource;
        base: SessionHistoryCheckpoint;
        user: Record<string, unknown>;
        userHash: string;
        sidecar?: object;
        attachmentHash?: string;
        nextOffset: number;
      }
    | undefined;
  const prefix = createHash("sha256");
  let offset = 0,
    index = 0,
    cursor = 0;
  while (cursor < raw.length) {
    const newline = raw.indexOf("\n", cursor);
    const end = newline === -1 ? raw.length : newline + 1;
    const line = raw.slice(cursor, end);
    const value = line.trim().length === 0 ? undefined : records[index++];
    const item = record(value);
    const source = readSessionGuidanceSource(value, sessionId);
    const bytes = Buffer.byteLength(line);
    if (source !== undefined) {
      if (seen.has(source.userRecordId)) throw new ConfigError("指导原用户 ID 重复，未重复采用");
      seen.add(source.userRecordId);
      const restored = remainingView.get(source.userRecordId);
      if (restored !== undefined && JSON.stringify(restored.guidance) !== JSON.stringify(source))
        throw new ConfigError("模型视图的指导来源与原审计不符，未恢复");
      const user = item as Record<string, unknown>;
      excluded.add(user);
      pending = {
        source,
        base: { sessionId, bytes: offset, sha256: prefix.copy().digest("hex") },
        user,
        userHash: createHash("sha256").update(line).digest("hex"),
        nextOffset: offset + bytes,
      };
    } else if (
      isUserFileSidecar(value) &&
      typeof item?.userRecordId === "string" &&
      seen.has(item.userRecordId)
    ) {
      const sidecar = userFileSidecarSchema.parse(value);
      const current = pending;
      if (
        current?.source.userRecordId !== item.userRecordId ||
        current.user.files === undefined ||
        current.sidecar !== undefined ||
        offset !== current.nextOffset ||
        sidecar.sessionId !== sessionId ||
        JSON.stringify(sidecar.files) !== JSON.stringify(current.user.files) ||
        sidecar.facts.some((fact) => fact.taskId !== current.source.activity.taskId)
      )
        throw new ConfigError("指导附件与原用户或任务不符，未恢复模型");
      current.sidecar = item;
      excluded.add(item);
      current.attachmentHash = createHash("sha256").update(line).digest("hex");
      current.nextOffset += bytes;
    } else if (item?.name === "codant_guidance_adoption") {
      const marker = sessionGuidanceAdoptionSchema.parse(value);
      if (
        newline === -1 ||
        pending === undefined ||
        marker.source.activity.sessionId !== sessionId ||
        JSON.stringify(marker.source) !== JSON.stringify(pending.source) ||
        JSON.stringify(marker.base) !== JSON.stringify(pending.base) ||
        offset !== pending.nextOffset ||
        marker.result.userRecordSha256 !== pending.userHash ||
        marker.result.attachmentSha256 !== pending.attachmentHash ||
        (pending.user.files !== undefined && pending.sidecar === undefined)
      )
        throw new ConfigError("指导采用凭据与原基点或确定结果不符，未恢复模型");
      excluded.delete(pending.user);
      if (pending.sidecar !== undefined) excluded.delete(pending.sidecar);
      remainingView.delete(pending.source.userRecordId);
      pending = undefined;
    } else pending = undefined;
    prefix.update(line);
    offset += bytes;
    cursor = end;
  }
  if (
    seen.size > 0 &&
    (confirmed?.sessionId !== sessionId ||
      confirmed.bytes !== offset ||
      confirmed.sha256 !== prefix.digest("hex"))
  )
    throw new ConfigError("原指导历史追加尚未由原 writer 确认，未恢复模型");
  if ([...remainingView.values()].some((item) => item.guidance !== undefined))
    throw new ConfigError("模型视图包含未确认或缺原审计的指导，未恢复");
  return {
    include: (value) => {
      const item = record(value);
      return (
        item === undefined || (item.name !== "codant_guidance_adoption" && !excluded.has(item))
      );
    },
  };
}

export async function recoverLogicalSessionGuidance(
  source: HistorySource,
  selected: ReadonlyMap<number, unknown>,
  sessionId: string,
  view: readonly HistoryEnvelope[],
  confirmed?: SessionHistoryCheckpoint,
): Promise<{ readonly include: (value: unknown) => boolean }> {
  const seen = new Set<string>();
  const excluded = new WeakSet<object>();
  const remainingView = new Map(view.map((item) => [item.id, item]));
  let pending:
    | {
        source: SessionGuidanceSource;
        base: SessionHistoryCheckpoint;
        user: Record<string, unknown>;
        userHash: string;
        sidecar?: object;
        attachmentHash?: string;
        nextOffset: number;
      }
    | undefined;
  const prefix = createHash("sha256");
  let offset = 0;
  for await (const row of source.lines()) {
    const line = row.raw;
    const newline = line.endsWith("\n") ? line.length - 1 : -1;
    const value = selected.has(row.start)
      ? selected.get(row.start)
      : line.trim()
        ? parseModelHistoryRecord(line)
        : undefined;
    const item = record(value);
    const source = readSessionGuidanceSource(value, sessionId);
    const bytes = Buffer.byteLength(line);
    if (source !== undefined) {
      if (seen.has(source.userRecordId)) throw new ConfigError("指导原用户 ID 重复，未重复采用");
      seen.add(source.userRecordId);
      const restored = remainingView.get(source.userRecordId);
      if (restored !== undefined && JSON.stringify(restored.guidance) !== JSON.stringify(source))
        throw new ConfigError("模型视图的指导来源与原审计不符，未恢复");
      const user = item as Record<string, unknown>;
      excluded.add(user);
      pending = {
        source,
        base: { sessionId, bytes: offset, sha256: prefix.copy().digest("hex") },
        user,
        userHash: createHash("sha256").update(line).digest("hex"),
        nextOffset: offset + bytes,
      };
    } else if (
      isUserFileSidecar(value) &&
      typeof item?.userRecordId === "string" &&
      seen.has(item.userRecordId)
    ) {
      const sidecar = userFileSidecarSchema.parse(value);
      const current = pending;
      if (
        current?.source.userRecordId !== item.userRecordId ||
        current.user.files === undefined ||
        current.sidecar !== undefined ||
        offset !== current.nextOffset ||
        sidecar.sessionId !== sessionId ||
        JSON.stringify(sidecar.files) !== JSON.stringify(current.user.files) ||
        sidecar.facts.some((fact) => fact.taskId !== current.source.activity.taskId)
      )
        throw new ConfigError("指导附件与原用户或任务不符，未恢复模型");
      current.sidecar = item;
      excluded.add(item);
      current.attachmentHash = createHash("sha256").update(line).digest("hex");
      current.nextOffset += bytes;
    } else if (item?.name === "codant_guidance_adoption") {
      const marker = sessionGuidanceAdoptionSchema.parse(value);
      if (
        newline === -1 ||
        pending === undefined ||
        marker.source.activity.sessionId !== sessionId ||
        JSON.stringify(marker.source) !== JSON.stringify(pending.source) ||
        JSON.stringify(marker.base) !== JSON.stringify(pending.base) ||
        offset !== pending.nextOffset ||
        marker.result.userRecordSha256 !== pending.userHash ||
        marker.result.attachmentSha256 !== pending.attachmentHash ||
        (pending.user.files !== undefined && pending.sidecar === undefined)
      )
        throw new ConfigError("指导采用凭据与原基点或确定结果不符，未恢复模型");
      excluded.delete(pending.user);
      if (pending.sidecar !== undefined) excluded.delete(pending.sidecar);
      remainingView.delete(pending.source.userRecordId);
      pending = undefined;
    } else pending = undefined;
    prefix.update(line);
    offset += bytes;
  }
  if (
    seen.size > 0 &&
    (confirmed?.sessionId !== sessionId ||
      confirmed.bytes !== offset ||
      confirmed.sha256 !== prefix.digest("hex"))
  )
    throw new ConfigError("原指导历史追加尚未由原 writer 确认，未恢复模型");
  if ([...remainingView.values()].some((item) => item.guidance !== undefined))
    throw new ConfigError("模型视图包含未确认或缺原审计的指导，未恢复");
  return {
    include: (value) => {
      const item = record(value);
      return (
        item === undefined || (item.name !== "codant_guidance_adoption" && !excluded.has(item))
      );
    },
  };
}
