import type { DatabaseSync } from "node:sqlite";
import type { MemoryCard } from "./store.js";
import type { MemoryScopeObservation } from "./project-evidence.js";

const HEADINGS = ["用户偏好", "项目约定", "经验教训", "记忆清单"];

/** Hot context is a bounded view of knowledge, never a second persistent truth. */
export class MemorySummaryReader {
  constructor(
    private readonly database: () => DatabaseSync,
    private readonly readCard: (id: string) => Promise<MemoryCard | undefined>,
  ) {}

  async read(
    scope: string,
    exactV2?: string,
    observe?: MemoryScopeObservation,
  ): Promise<string | undefined> {
    const query = this.database().prepare(
      `SELECT id FROM cards WHERE scope IN (?, ?) AND COALESCE(status, 'active') != 'merged'
       AND type != 'antibody' AND EXISTS (SELECT 1 FROM cards_search f WHERE f.id = cards.id)
       ORDER BY strength * importance DESC, last_used DESC, id LIMIT 4`,
    );
    const ids = [...query.all("user", null), ...query.all(scope, exactV2 ?? null)] as {
      id: string;
    }[];
    const results = await Promise.allSettled(ids.map(({ id }) => this.readCard(id)));
    const cards: (MemoryCard | undefined)[] = [];
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      cards.push(result.value);
    }
    const sections: string[][] = HEADINGS.map(() => []);
    const used: (string | undefined)[] = [];
    for (const card of cards) {
      if (card === undefined) used.push(undefined);
      if (card === undefined || card.status === "merged" || card.type === "antibody") continue;
      const group =
        card.type === "user" ? 0 : card.type === "project" ? 1 : card.type === "feedback" ? 2 : 3;
      const prefix = `- ${clipUtf8(card.title, 200, "…[标题截断]")} (${clipUtf8(card.id, 160, "…[ID截断]")})：`;
      const body = clipUtf8(
        card.content,
        900 - Buffer.byteLength(prefix),
        "…[要点截断，详见memory_read]",
      );
      sections[group]?.push(prefix + body);
      used.push(card.scope);
    }
    observe?.(scope, used);
    if (!sections.some((section) => section.length > 0)) return undefined;
    return HEADINGS.map(
      (heading, index) => `## ${heading}\n${sections[index]?.join("\n") || "（无）"}`,
    )
      .concat("（仅所选活跃知识卡要点；更多记忆请用memory_search/memory_read。）")
      .join("\n\n");
  }
}

function clipUtf8(text: string, budget: number, marker: string): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const limit = budget - Buffer.byteLength(marker);
  let result = "",
    bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > limit) break;
    result += character;
    bytes += size;
  }
  return result + marker;
}
