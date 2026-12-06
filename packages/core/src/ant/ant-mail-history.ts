import type { HistoryEnvelope } from "./history-manager.js";
import type { HistorySource } from "./history-source.js";
import { parseAntMailText, restoreAntMailOrigin } from "../context/ant-mail-context.js";

/** Check the original source without changing the persisted model-view format. */
export async function restoreAntMailHistory(
  source: HistorySource,
  selected: ReadonlyMap<number, unknown>,
  items: readonly HistoryEnvelope[],
  viewCount: number,
  reference: unknown,
): Promise<void> {
  const candidates = new Map<string, { item: HistoryEnvelope; index: number } | null>();
  for (const [index, item] of items.entries()) {
    if (item.source !== "user" || item.message.role !== "user") continue;
    const mail = parseAntMailText(item.message);
    if (mail === undefined) continue;
    restoreAntMailOrigin(item.message, item.id, mail.id, undefined);
    candidates.set(item.id, candidates.has(item.id) ? null : { item, index });
  }
  if (candidates.size === 0) return;

  // Repeated IDs, a partial line or an ID on the wrong side of the adoption prove no origin.
  for (const item of items)
    if (candidates.get(item.id)?.item !== item && candidates.has(item.id))
      candidates.set(item.id, null);
  let boundary = reference === undefined ? 0 : undefined;
  if (reference !== undefined)
    for (const [offset, value] of selected) if (value === reference) boundary = offset;
  if (boundary === undefined) return;
  const matches = new Map<string, Record<string, unknown> | null>();
  for await (const line of source.lines()) {
    let value: unknown;
    try {
      value = selected.has(line.start) ? selected.get(line.start) : JSON.parse(line.raw);
    } catch {
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const id = row.recordId;
    if (typeof id !== "string") continue;
    const candidate = candidates.get(id);
    if (candidate === undefined || candidate === null) continue;
    const fromView = candidate.index < viewCount;
    matches.set(
      id,
      !matches.has(id) &&
        line.raw.endsWith("\n") &&
        (fromView ? line.start < boundary : selected.has(line.start) && line.start >= boundary) &&
        row.role === "user" &&
        row.ts === candidate.item.createdAt &&
        row.content === candidate.item.message.content &&
        row.compacted !== true &&
        !Object.hasOwn(row, "contentParts") &&
        !Object.hasOwn(row, "images") &&
        !Object.hasOwn(row, "files")
        ? row
        : null,
    );
  }
  for (const [id, row] of matches) {
    if (row === null) continue;
    const message = candidates.get(id)?.item.message;
    if (message?.role !== "user") continue;
    const mail = parseAntMailText(message);
    if (mail !== undefined) restoreAntMailOrigin(message, id, mail.id, row.antMailOrigin);
  }
}
