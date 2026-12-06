import { ModelFailure } from "./types.js";
import type { HostedSearchAction, HostedSearchCall, NeutralStreamEvent } from "./types.js";

interface SearchItem {
  readonly type: string;
  readonly id?: unknown;
  readonly status?: unknown;
  readonly action?: unknown;
}
interface SearchEvent {
  readonly type: string;
  readonly item?: SearchItem;
  readonly item_id?: unknown;
  readonly output_index?: unknown;
}
type Status = HostedSearchCall["status"];
interface SearchState {
  readonly id: string;
  index: number;
  action: HostedSearchAction;
  status: Status;
  started: boolean;
  ended: boolean;
}
const terminal = (status: Status): boolean =>
  status === "completed" || status === "failed" || status === "incomplete";
function invalid(): never {
  throw new ModelFailure("INVALID", "Responses 搜索调用的ID、索引、状态或动作不合法/冲突");
}

function actionOf(raw: unknown): HostedSearchAction {
  if (raw === undefined || raw === null) return { type: "unknown" };
  if (typeof raw !== "object" || Array.isArray(raw)) return invalid();
  const action = raw as {
    type?: unknown;
    query?: unknown;
    queries?: unknown;
    url?: unknown;
    pattern?: unknown;
  };
  if (action.type === "search") {
    if (action.query !== undefined && typeof action.query !== "string") return invalid();
    if (
      action.queries !== undefined &&
      (!Array.isArray(action.queries) ||
        [...action.queries].some((query) => typeof query !== "string"))
    )
      return invalid();
    return {
      type: "search",
      ...(action.query !== undefined ? { query: action.query as string } : {}),
      ...(action.queries !== undefined ? { queries: [...(action.queries as string[])] } : {}),
    };
  }
  if (action.type === "open_page") {
    if (action.url !== undefined && action.url !== null && typeof action.url !== "string")
      return invalid();
    return {
      type: "open_page",
      ...(action.url !== undefined ? { url: action.url as string | null } : {}),
    };
  }
  if (action.type === "find_in_page") {
    if (typeof action.url !== "string" || typeof action.pattern !== "string") return invalid();
    return { type: "find_in_page", url: action.url, pattern: action.pattern };
  }
  return { type: "unknown" };
}

/** Responses私有搜索状态；只投影已观察事实，不启动IO或合成厂商ID。 */
export class ResponsesSearchState {
  readonly #calls = new Map<string, SearchState>();
  readonly #indices = new Map<number, { id?: unknown; type: string }>();

  accept(event: SearchEvent): NeutralStreamEvent[] {
    if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
      const item = event.item;
      if (item === undefined) return [];
      if (item.type !== "web_search_call") {
        if (Number.isInteger(event.output_index) && (event.output_index as number) >= 0) {
          const index = event.output_index as number;
          const owner = this.#indices.get(index);
          if (owner?.type === "web_search_call") return invalid();
          this.#indices.set(index, { id: item.id, type: item.type });
        }
        return [];
      }
      return this.#item(item, event.output_index, event.type === "response.output_item.added");
    }
    const phases: Record<string, Status> = {
      "response.web_search_call.in_progress": "in_progress",
      "response.web_search_call.searching": "searching",
      "response.web_search_call.completed": "completed",
    };
    if (!Object.hasOwn(phases, event.type)) return [];
    const phase = phases[event.type]!;
    const state = this.#entry(event.item_id, event.output_index);
    this.#status(state, phase);
    return phase === "completed" ? [] : this.#start(state);
  }

  /** done已发过的调用不重复；整体失败/EOF/取消也不抹掉真实completed。 */
  finish(items: readonly SearchItem[] = []): NeutralStreamEvent[] {
    const ended = new Set(
      [...this.#calls.values()].filter((state) => state.ended).map((state) => state.id),
    );
    const events: NeutralStreamEvent[] = [];
    try {
      for (let index = 0; index < items.length; index++) {
        const item = items[index]!;
        if (item.type === "web_search_call") events.push(...this.#item(item, index, false));
        else if (this.#indices.get(index)?.type === "web_search_call") return invalid();
      }
      for (const state of this.#calls.values()) events.push(...this.#end(state));
      return events;
    } catch (error) {
      // 本批事件尚未交给调用方；保留已观察事实，让外层补尚未发出的终态。
      for (const state of this.#calls.values()) state.ended = ended.has(state.id);
      throw error;
    }
  }

  #entry(id: unknown, index: unknown): SearchState {
    if (
      typeof id !== "string" ||
      id.trim().length === 0 ||
      !Number.isInteger(index) ||
      (index as number) < 0
    )
      return invalid();
    const position = index as number;
    const owner = this.#indices.get(position);
    if (owner !== undefined && (owner.id !== id || owner.type !== "web_search_call"))
      return invalid();
    let state = this.#calls.get(id);
    if (state !== undefined && state.index !== position) return invalid();
    if (state === undefined) {
      if (this.#calls.size >= 256)
        throw new ModelFailure("INVALID", "Responses搜索调用超过256项，本轮未完成");
      state = {
        id,
        index: position,
        action: { type: "unknown" },
        status: "unknown",
        started: false,
        ended: false,
      };
      this.#calls.set(id, state);
    }
    this.#indices.set(position, { id, type: "web_search_call" });
    return state;
  }

  #status(state: SearchState, raw: unknown): void {
    if (raw === undefined) return;
    if (typeof raw !== "string") return invalid();
    const statuses: readonly string[] = [
      "in_progress",
      "searching",
      "completed",
      "failed",
      "incomplete",
    ];
    const next: Status = statuses.includes(raw) ? (raw as Status) : "unknown";
    if (terminal(state.status) && terminal(next) && state.status !== next) return invalid();
    if (terminal(state.status)) return;
    if (
      terminal(next) ||
      next === "searching" ||
      (next === "in_progress" && state.status === "unknown")
    )
      state.status = next;
  }

  #item(item: SearchItem, index: unknown, added: boolean): NeutralStreamEvent[] {
    const state = this.#entry(item.id, index);
    this.#status(state, item.status);
    if (item.action !== undefined) {
      const next = actionOf(item.action);
      if (next.type !== "unknown") {
        if (state.action.type !== "unknown" && state.action.type !== next.type) return invalid();
        state.action = { ...state.action, ...next } as HostedSearchAction;
      }
    }
    return added
      ? this.#start(state)
      : terminal(state.status) && state.action.type !== "unknown"
        ? this.#end(state)
        : [];
  }

  #start(state: SearchState): NeutralStreamEvent[] {
    if (state.started || state.ended) return [];
    state.started = true;
    return [{ kind: "hosted-search-start", callId: state.id, action: state.action }];
  }

  #end(state: SearchState): NeutralStreamEvent[] {
    if (state.ended) return [];
    state.ended = true;
    const error =
      state.status === "completed"
        ? undefined
        : state.status === "failed"
          ? "厂商搜索失败（failed）"
          : state.status === "unknown"
            ? "搜索调用状态未知"
            : `搜索尚未完成（${state.status}）`;
    return [
      {
        kind: "hosted-search-end",
        call: {
          callId: state.id,
          wire: "openai-responses",
          status: state.status,
          action: state.action,
          ...(error !== undefined ? { error } : {}),
        },
      },
    ];
  }
}
