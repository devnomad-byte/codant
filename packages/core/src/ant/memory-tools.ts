/**
 * 记忆工具完整版（DDD14 H1 + DDD15 P 组共用）：
 * memory_list / memory_read / memory_search —— 模型可调，读侧 20K token/轮预算。
 */
import type { ToolSpec } from "../model/types.js";
import { redactSecrets } from "../memory/store.js";
import { projectMemoryScopes } from "../memory/project-scope.js";
import type { MemoryScopeObservation } from "../memory/project-evidence.js";

/** 记忆工具的存储面（结构化窄接口——MemoryStore 与注入提供者都满足；DDD19 F2）。 */
export interface MemoryToolStore {
  readonly readEnabled?: boolean;
  list?(scope?: string): Promise<MemoryListCard[]>;
  listActive?(scope?: string): Promise<MemoryListCard[]>;
  search?(
    query: string,
    scope?: string,
    limit?: number,
    type?: "antibody",
  ): Promise<MemoryToolHit[]>;
}

interface MemoryListCard {
  readonly id?: string;
  readonly scope?: string;
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly strength: number;
  readonly status?: string;
}

interface MemoryToolHit {
  readonly card: {
    readonly id?: string;
    readonly scope?: string;
    readonly type: string;
    readonly title: string;
    readonly content: string;
  };
  readonly score: number;
}

/** 读侧工具每轮 token 预算（codex ext/memories 同款）。 */
const MEMORY_TOOL_BUDGET_TOKENS = 20_000;
const MEMORY_TOOL_OUTPUT_BYTES = 4_096;
const MEMORY_OMITTED = "还有记忆未显示，请缩小查询。";

function memoryScopes(workspaceRoot?: string): [string, ...string[]] {
  if (workspaceRoot === undefined) return ["user"];
  const [current, exactV2] = projectMemoryScopes(workspaceRoot);
  return exactV2 === undefined ? [current, "user"] : [current, exactV2, "user"];
}

export function isMemoryReadTool(name: string): boolean {
  return name === "memory_list" || name === "memory_search" || name === "memory_read";
}

/** A model-visible ID is complete, reversible, bounded and tied to a known allowed scope. */
function visibleMemoryId(
  card: { readonly id?: string; readonly scope?: string },
  scopes: readonly string[],
): string | undefined {
  const { id, scope } = card;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    Buffer.byteLength(id) > MEMORY_TOOL_OUTPUT_BYTES ||
    redactSecrets(id) !== id ||
    scope === undefined ||
    !scopes.includes(scope)
  )
    return undefined;
  return quoteMemoryValue(id);
}

function quoteMemoryValue(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\p{Cf}\u2028\u2029]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

function quoteMemoryText(value: string, limit: number): string {
  let text = "";
  let count = 0;
  for (const character of value) {
    if (count === limit) return quoteMemoryValue(text + "…");
    text += character;
    count++;
  }
  return quoteMemoryValue(text);
}

function memoryContent(value: string): string {
  const marker = "\n…[记忆正文已截断]";
  const characters: string[] = [];
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character);
    if (bytes + size > MEMORY_TOOL_OUTPUT_BYTES) {
      while (bytes + Buffer.byteLength(marker) > MEMORY_TOOL_OUTPUT_BYTES) {
        const removed = characters.pop();
        if (removed === undefined) break;
        bytes -= Buffer.byteLength(removed);
      }
      return characters.join("") + marker;
    }
    characters.push(character);
    bytes += size;
  }
  return characters.join("");
}

function memoryCardLine(
  card: {
    readonly id?: string;
    readonly scope?: string;
    readonly type: string;
    readonly title: string;
  },
  scopes: readonly string[],
  suffix = "",
  prefix = "",
): string {
  const scope =
    card.scope === "user"
      ? "用户"
      : card.scope !== undefined && scopes.includes(card.scope)
        ? "项目"
        : "未提供";
  const rest = ` · ${scope} · ${quoteMemoryText(card.type, 40)} · ${quoteMemoryText(card.title, 80)}${suffix}`;
  const id = visibleMemoryId(card, scopes);
  const line = `ID ${id ?? "不可用"}${rest}`;
  const budget =
    MEMORY_TOOL_OUTPUT_BYTES -
    Buffer.byteLength(`\n${MEMORY_OMITTED}`) -
    Buffer.byteLength(prefix) -
    (prefix ? 1 : 0);
  return id !== undefined && Buffer.byteLength(line) > budget ? `ID 不可用（过长）${rest}` : line;
}

/** Bound complete lines so a displayed ID is never truncated into a different identifier. */
function boundedMemoryLines(prefix: string, lines: readonly string[], more = false): string {
  const budget = MEMORY_TOOL_OUTPUT_BYTES - Buffer.byteLength(`\n${MEMORY_OMITTED}`);
  const output = prefix ? [prefix] : [];
  let bytes = Buffer.byteLength(prefix);
  let hidden = more;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + (output.length ? 1 : 0);
    if (bytes + size > budget) {
      hidden = true;
      continue;
    }
    output.push(line);
    bytes += size;
  }
  if (hidden) output.push(MEMORY_OMITTED);
  return output.join("\n");
}

/** Re-read the live getter after awaits; readonly adapters do not freeze global preferences. */
export function memoryReadingEnabled(store?: { readonly readEnabled?: boolean }): boolean {
  return store !== undefined && store.readEnabled !== false;
}

/** Model reads always name a bucket; missing workspace does not imply all projects. */
export async function searchWorkspaceMemory(
  store: MemoryToolStore,
  query: string,
  workspaceRoot?: string,
  limit = 5,
  type?: "antibody",
  observe?: MemoryScopeObservation,
): Promise<MemoryToolHit[]> {
  if (!memoryReadingEnabled(store) || store.search === undefined) return [];
  const scopes = memoryScopes(workspaceRoot);
  const hits = await searchMemoryScopes(store, query, scopes, limit, type);
  observe?.(
    scopes[0],
    hits.map(({ card }) => card.scope),
  );
  return hits;
}

async function searchMemoryScopes(
  store: MemoryToolStore,
  query: string,
  scopes: readonly string[],
  limit: number,
  type?: "antibody",
): Promise<MemoryToolHit[]> {
  const search = store.search;
  if (!memoryReadingEnabled(store) || search === undefined) return [];
  const results = await Promise.allSettled(
    scopes.map((scope) =>
      type === undefined
        ? search.call(store, query, scope, limit)
        : search.call(store, query, scope, limit, type),
    ),
  );
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") throw result.reason;
    if (result.value.some(({ card }) => card.scope !== undefined && card.scope !== scopes[index]))
      throw new Error("记忆检索结果的范围不一致");
  }
  const hits = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  return memoryReadingEnabled(store)
    ? hits
        .filter((hit) => type === undefined || hit.card.type === type)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
    : [];
}

async function listWorkspaceMemory(
  store: MemoryToolStore,
  scopes: readonly string[],
): Promise<MemoryListCard[]> {
  const list = store.listActive ?? store.list;
  if (!memoryReadingEnabled(store) || list === undefined) return [];
  const results = await Promise.allSettled(scopes.map((scope) => list.call(store, scope)));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") throw result.reason;
    if (result.value.some((card) => card.scope !== undefined && card.scope !== scopes[index]))
      throw new Error("记忆列表结果的范围不一致");
  }
  const cards = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  return memoryReadingEnabled(store) ? cards.filter((card) => card.status !== "merged") : [];
}

export function memoryToolSpecsV2(): ToolSpec[] {
  return [
    {
      name: "memory_list",
      description:
        "列出蚁群的跨会话记忆（标题+类型+强度）。返回 ≤20 条标题行。用于浏览记忆库概况。",
      parameters: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "memory_read",
      description:
        "读取一张记忆卡的完整内容（≤4KB）。只提供列表或搜索结果中的完整 id，或提供 title；同名时使用 id。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "记忆列表或搜索结果中的完整 ID" },
          title: { type: "string", description: "记忆卡标题；与 id 二选一" },
        },
      },
    },
    {
      name: "memory_search",
      description:
        "检索蚁群的跨会话记忆（项目约定/用户偏好/历史教训/抗体）。query 至少 3 个字。返回最相关的记忆卡摘要。",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "检索词" } },
        required: ["query"],
      },
    },
  ];
}

/** 记忆工具执行器（MemoryStore 适配 + 20K 预算控制）。 */
export async function executeMemoryToolV2(
  name: string,
  args: string,
  store: MemoryToolStore,
  workspaceRoot?: string,
  observe?: MemoryScopeObservation,
): Promise<string> {
  if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
  const remaining = MEMORY_TOOL_BUDGET_TOKENS;

  if (name === "memory_list") {
    if (store.list === undefined && store.listActive === undefined) return "错误：记忆列表不可用";
    const scopes = memoryScopes(workspaceRoot);
    const cards = await listWorkspaceMemory(store, scopes);
    if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
    observe?.(
      scopes[0],
      cards.map((card) => card.scope),
    );
    const lines = cards
      .slice(0, 20)
      .map((card) => memoryCardLine(card, scopes, ` · 强度${card.strength}`));
    return boundedMemoryLines("", lines.slice(0, remaining), cards.length > 20) || "记忆库为空。";
  }

  if (name === "memory_search") {
    const parsed = JSON.parse(args) as { query?: string };
    const query = (parsed.query ?? "").trim();
    if (query.length === 0) return "错误：query 不能为空";
    if (store.search === undefined) return "错误：记忆检索不可用";
    const scopes = memoryScopes(workspaceRoot);
    const hits = await searchMemoryScopes(store, query, scopes, 5);
    if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
    observe?.(
      scopes[0],
      hits.map(({ card }) => card.scope),
    );
    if (hits.length === 0) return "没有匹配的记忆。";
    const lines = hits.map((hit) =>
      memoryCardLine(hit.card, scopes, ` · ${quoteMemoryText(hit.card.content, 120)}`),
    );
    return boundedMemoryLines("", lines.slice(0, remaining));
  }

  if (name === "memory_read") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args) as unknown;
    } catch {
      return "错误：请提供完整 id 或 title";
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return "错误：请提供完整 id 或 title";
    const { id, title } = parsed as { id?: unknown; title?: unknown };
    if (
      (id !== undefined && (typeof id !== "string" || !id.trim())) ||
      (title !== undefined && (typeof title !== "string" || !title.trim())) ||
      (id === undefined) === (title === undefined)
    )
      return "错误：请只提供一个非空的完整 id 或 title";
    if (store.list === undefined && store.listActive === undefined) return "错误：记忆列表不可用";
    const scopes = memoryScopes(workspaceRoot);
    const cards = await listWorkspaceMemory(store, scopes);
    if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
    if (typeof id === "string") {
      const matches = cards.filter(
        (card) => card.id === id && card.scope !== undefined && scopes.includes(card.scope),
      );
      observe?.(
        scopes[0],
        matches.map((card) => card.scope),
      );
      if (matches.length !== 1) return "没有找到唯一且可读取的记忆 ID。";
      const target = matches[0];
      return target === undefined
        ? "没有找到唯一且可读取的记忆 ID。"
        : memoryContent(target.content);
    }
    if (typeof title !== "string") return "错误：请提供完整 id 或 title";
    const query = title.trim();
    const exact = cards.filter((card) => card.title === title);
    const normalized = exact.length ? [] : cards.filter((card) => card.title.trim() === query);
    const matches =
      exact.length > 0
        ? exact
        : normalized.length > 0
          ? normalized
          : cards.filter(
              (card) =>
                card.title.length > 0 && (card.title.includes(query) || query.includes(card.title)),
            );
    observe?.(
      scopes[0],
      matches.map((card) => card.scope),
    );
    if (matches.length === 0) return "没有找到匹配的记忆。";
    if (matches.length > 1) {
      const prefix = "找到多张匹配记忆，未读取正文；请用完整 ID 或更准确的标题。";
      const lines = matches.slice(0, 20).map((card) => memoryCardLine(card, scopes, "", prefix));
      return boundedMemoryLines(prefix, lines, matches.length > 20);
    }
    const target = matches[0];
    return target === undefined ? "没有找到可读取的记忆。" : memoryContent(target.content);
  }

  return `未知记忆工具 ${name}`;
}
