import type { DatabaseSync } from "node:sqlite";
import type { MemoryCard } from "./store.js";

/** Original catalogue SQL; source refresh and serialization remain with MemoryStore. */
export function readMemoryCatalog(
  db: DatabaseSync,
  scope: string | undefined,
  after: string,
  limit: number,
  titleQuery: string | undefined,
  exactV2?: string,
): Omit<MemoryCard, "content">[] {
  const rows = db
    .prepare(
      `
    SELECT id, scope, topic, type, title, importance, strength, created, modified,
      origin_session AS originSession, manual, COALESCE(status, 'active') AS status
    FROM cards WHERE (? IS NULL OR scope IN (?, ?)) AND id > ?
      AND (? IS NULL OR instr(title, ?) > 0)
      AND EXISTS (SELECT 1 FROM cards_search WHERE cards_search.id = cards.id)
    ORDER BY id LIMIT ?
  `,
    )
    .all(
      scope ?? null,
      scope ?? null,
      exactV2 ?? null,
      after,
      titleQuery ?? null,
      titleQuery ?? null,
      limit,
    );
  return rows.map(({ manual, originSession, ...row }) => ({
    ...row,
    manual: Boolean(manual),
    ...(typeof originSession === "string" ? { originSession } : {}),
  })) as Omit<MemoryCard, "content">[];
}
