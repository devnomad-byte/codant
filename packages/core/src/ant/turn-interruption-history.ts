import { z } from "zod";

import {
  TURN_INTERRUPTION_NOTICE,
  createTurnInterruption,
  readTurnInterruption,
  turnInterruptionFactSchema,
} from "../context/turn-interruption.js";
import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import type { HistoryEnvelope } from "./history-manager.js";
import { recordOf } from "./history-record.js";
import type { HistorySource } from "./history-source.js";

const interruptionRecord = z.strictObject({
  ts: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  recordId: z.uuid(),
  role: z.literal("system"),
  content: z.literal(TURN_INTERRUPTION_NOTICE),
  name: z.literal("codant_turn_interrupted"),
  version: z.literal(1),
  sessionId: z.string().min(1).max(256),
  interruption: turnInterruptionFactSchema,
});
const recordId = z.uuid();

/** Serialize only a marker registered by the original host turn. */
export function turnInterruptionRecord(
  message: NeutralMessage,
  sessionId: string,
  known: Pick<HistoryEnvelope, "id" | "createdAt" | "guidance">,
): Record<string, unknown> {
  const fact = readTurnInterruption(message);
  if (fact === undefined || fact.sessionId !== sessionId)
    throw new ConfigError("中断事实与原会话不符，未追加历史");
  return interruptionRecord.parse({
    ...recordOf(message, "system", known),
    name: "codant_turn_interrupted",
    version: 1,
    sessionId,
    interruption: fact,
  });
}

function rowObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Inspect only complete top-level string fields before a damaged JSON record ends. */
function damagedInterruption(raw: string): boolean {
  if (!raw.trimStart().startsWith("{")) return false;
  let depth = 0,
    role: string | undefined,
    name: string | undefined,
    conflicting = false;
  const endString = (start: number): number => {
    for (let at = start + 1; at < raw.length; at += 1) {
      if (raw[at] === "\\") at += 1;
      else if (raw[at] === '"') return at;
    }
    return -1;
  };
  for (let at = 0; at < raw.length; at += 1) {
    const character = raw[at];
    if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") depth -= 1;
    else if (character === '"') {
      const start = at;
      at = endString(start);
      if (at < 0) break;
      if (depth !== 1 || at - start > 256) continue;
      let next = at + 1;
      while (/\s/u.test(raw[next] ?? "") && next < raw.length) next += 1;
      if (raw[next] !== ":") continue;
      let key: unknown;
      try {
        key = JSON.parse(raw.slice(start, at + 1));
      } catch {
        continue;
      }
      if (key !== "role" && key !== "name") continue;
      next += 1;
      while (/\s/u.test(raw[next] ?? "") && next < raw.length) next += 1;
      if (raw[next] !== '"') continue;
      const end = endString(next);
      if (end < 0 || end - next > 256) break;
      let value: unknown;
      try {
        value = JSON.parse(raw.slice(next, end + 1));
      } catch {
        break;
      }
      if (typeof value === "string") {
        if (key === "role") {
          conflicting ||= role !== undefined && role !== value;
          role = value;
        } else {
          conflicting ||= name !== undefined && name !== value;
          name = value;
        }
      }
      at = end;
    }
  }
  return !conflicting && role === "system" && name === "codant_turn_interrupted";
}

/**
 * Restore only the fixed host fact found exactly once in the captured original source.
 * Candidate IDs come from the bounded adopted view and bounded post-adoption tail; the
 * historical prefix is streamed and never accumulated. Ordinary legacy system messages
 * remain untouched and are filtered by the session owner as before.
 */
export async function restoreTurnInterruptions(
  source: HistorySource,
  selected: ReadonlyMap<number, unknown>,
  sessionId: string,
  view: readonly HistoryEnvelope[],
  records: readonly unknown[],
  reference: unknown,
): Promise<{ view: HistoryEnvelope[]; tail: ReadonlyMap<unknown, HistoryEnvelope> }> {
  const viewIds = new Map<string, number>();
  for (const item of view)
    if (
      item.source === "system" &&
      item.message.role === "system" &&
      item.message.content === TURN_INTERRUPTION_NOTICE &&
      recordId.safeParse(item.id).success
    )
      viewIds.set(item.id, 0);
  for (const item of view)
    if (viewIds.has(item.id)) viewIds.set(item.id, (viewIds.get(item.id) ?? 0) + 1);

  const ids = new Set(viewIds.keys());
  const tailIds = new Set<string>();
  for (const value of records) {
    const row = rowObject(value);
    if (row?.role !== "system" || row.name !== "codant_turn_interrupted") continue;
    const parsed = interruptionRecord.safeParse(row);
    if (
      !parsed.success ||
      parsed.data.sessionId !== sessionId ||
      parsed.data.interruption.sessionId !== sessionId
    )
      throw new ConfigError("原中断事实损坏或会话不符，未恢复模型");
    if (tailIds.has(parsed.data.recordId))
      throw new ConfigError("原中断事实记录ID重复，未恢复模型");
    tailIds.add(parsed.data.recordId);
    ids.add(parsed.data.recordId);
  }
  if (ids.size === 0 && !records.some((value) => value === undefined))
    return { view: [...view], tail: new Map() };

  let boundary = reference === undefined ? 0 : undefined;
  for (const [offset, value] of selected)
    if (reference !== undefined && value === reference) boundary = offset;
  if (boundary === undefined) throw new ConfigError("中断事实的原模型视图边界未确认");
  const confirmedBoundary = boundary;

  const matches = new Map<
    string,
    { count: number; offset: number; value: unknown; complete: boolean; originalViewFact: boolean }
  >();
  for await (const line of source.lines()) {
    if (!line.raw.trim()) continue;
    let value: unknown;
    try {
      value = selected.has(line.start) ? selected.get(line.start) : JSON.parse(line.raw);
    } catch (cause) {
      if (damagedInterruption(line.raw))
        throw new ConfigError("原中断事实损坏，未恢复模型", { cause });
      continue; // Existing damaged unrelated records retain the legacy recovery behavior.
    }
    if (value === undefined && damagedInterruption(line.raw))
      throw new ConfigError("原中断事实损坏，未恢复模型");
    const row = rowObject(value);
    const id = row?.recordId;
    if (typeof id !== "string" || !ids.has(id)) continue;
    const previous = matches.get(id);
    const possibleViewFact =
      viewIds.has(id) && line.start < confirmedBoundary && line.raw.endsWith("\n")
        ? interruptionRecord.safeParse(value)
        : undefined;
    const originalViewFact =
      previous?.originalViewFact === true ||
      (possibleViewFact?.success === true &&
        possibleViewFact.data.sessionId === sessionId &&
        possibleViewFact.data.interruption.sessionId === sessionId);
    matches.set(id, {
      count: (previous?.count ?? 0) + 1,
      offset: line.start,
      value,
      complete: line.raw.endsWith("\n"),
      originalViewFact,
    });
  }

  for (const [id, found] of matches)
    if (found.originalViewFact && (found.count !== 1 || viewIds.get(id) !== 1))
      throw new ConfigError("原中断事实或模型视图记录ID重复，未恢复模型");

  for (const id of tailIds) {
    const found = matches.get(id);
    if (
      found === undefined ||
      found.count !== 1 ||
      !found.complete ||
      found.offset < confirmedBoundary
    )
      throw new ConfigError("原中断事实记录重复或未完整确认，未恢复模型");
  }

  const verified = new Map<string, { offset: number; value: unknown; item: HistoryEnvelope }>();
  for (const [id, found] of matches) {
    if (found.count !== 1 || !found.complete) continue;
    const parsed = interruptionRecord.safeParse(found.value);
    if (
      !parsed.success ||
      parsed.data.sessionId !== sessionId ||
      parsed.data.interruption.sessionId !== sessionId
    )
      continue;
    verified.set(id, {
      offset: found.offset,
      value: found.value,
      item: {
        id,
        createdAt: parsed.data.ts,
        source: "system",
        message: createTurnInterruption(parsed.data.interruption),
      },
    });
  }

  const restoredView = view.map((item) => {
    const original = verified.get(item.id);
    return viewIds.get(item.id) === 1 &&
      original !== undefined &&
      original.offset < confirmedBoundary &&
      item.createdAt === original.item.createdAt &&
      item.source === "system" &&
      item.message.role === "system" &&
      item.message.content === TURN_INTERRUPTION_NOTICE
      ? original.item
      : item;
  });
  const tail = new Map<unknown, HistoryEnvelope>();
  for (const original of verified.values())
    if (original.offset >= confirmedBoundary && selected.get(original.offset) === original.value)
      tail.set(original.value, original.item);
  return { view: restoredView, tail };
}
