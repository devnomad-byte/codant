import { ModelFailure } from "./types.js";
import type {
  HostedSearchAction,
  HostedSearchCall,
  HostedSearchResult,
  NeutralStreamEvent,
} from "./types.js";

interface SearchBlock {
  type: string;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
}
interface SearchEvent {
  type: string;
  index?: number;
  content_block?: SearchBlock;
  delta?: { type?: string; partial_json?: string };
}
interface State {
  call: HostedSearchCall;
  started: boolean;
  ended: boolean;
  serverIndex?: number;
  resultIndex?: number;
}
interface Block {
  state: State;
  type: string;
  input: unknown;
  args: string;
  signature: string;
  closed: boolean;
}
function invalid(): never {
  throw new ModelFailure("INVALID", "Anthropic搜索的ID、索引、输入或结果不合法/冲突");
}
function actionOf(input: unknown): HostedSearchAction {
  if (input === undefined) return { type: "unknown" };
  if (input === null || typeof input !== "object" || Array.isArray(input)) return invalid();
  const query = (input as { query?: unknown }).query;
  if (query === undefined) return { type: "unknown" };
  if (typeof query !== "string") return invalid();
  return { type: "search", query };
}
function resultOf(content: unknown): Pick<HostedSearchCall, "status" | "results" | "error"> {
  if (!Array.isArray(content)) {
    if (content === null || typeof content !== "object") return invalid();
    const error = content as { type?: unknown; error_code?: unknown };
    if (error.type !== "web_search_tool_result_error" || typeof error.error_code !== "string")
      return invalid();
    const errors: Record<string, string> = {
      too_many_requests: "搜索被限流，请稍后重试",
      invalid_tool_input: "搜索参数无效，请检查查询条件",
      max_uses_exceeded: "已达到本次请求的搜索次数上限",
      query_too_long: "搜索查询过长，请缩短查询",
      request_too_large: "搜索请求过大，请缩小查询或域限制",
      unavailable: "搜索服务暂不可用，请稍后重试",
    };
    return {
      status: "failed",
      error: Object.hasOwn(errors, error.error_code)
        ? errors[error.error_code]!
        : "搜索失败：厂商返回未知错误，请稍后重试",
    };
  }
  const results: HostedSearchResult[] = [];
  for (const raw of content) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return invalid();
    const result = raw as {
      type?: unknown;
      url?: unknown;
      title?: unknown;
      page_age?: unknown;
      encrypted_content?: unknown;
    };
    if (
      result.type !== "web_search_result" ||
      typeof result.url !== "string" ||
      typeof result.title !== "string" ||
      (result.page_age !== undefined &&
        result.page_age !== null &&
        typeof result.page_age !== "string") ||
      (result.encrypted_content !== undefined && typeof result.encrypted_content !== "string")
    )
      return invalid();
    results.push({
      url: result.url,
      title: result.title,
      ...(typeof result.page_age === "string" ? { pageAge: result.page_age } : {}),
      ...(result.encrypted_content !== undefined
        ? { encryptedContent: result.encrypted_content as string }
        : {}),
    });
  }
  return { status: "completed", results };
}

/** Anthropic搜索事实；只解析本次响应，不执行工具或隐藏续接请求。 */
export class AnthropicSearchState {
  readonly #calls = new Map<string, State>();
  readonly #blocks = new Map<number, Block>();
  readonly #owners = new Map<number, string>();

  static collect(content: readonly unknown[]): HostedSearchCall[] {
    const searches = new AnthropicSearchState();
    for (const [index, raw] of content.entries()) {
      if (raw === null || typeof raw !== "object") continue;
      searches.accept({ type: "content_block_start", index, content_block: raw as SearchBlock });
      searches.accept({ type: "content_block_stop", index });
    }
    return [...searches.#calls.values()].map((state) => state.call);
  }

  accept(event: SearchEvent): NeutralStreamEvent[] {
    if (event.type === "content_block_start" && event.content_block !== undefined) {
      const raw = event.content_block;
      const server = raw.type === "server_tool_use" && raw.name === "web_search";
      const result = raw.type === "web_search_tool_result";
      if (!Number.isSafeInteger(event.index) || event.index! < 0) {
        if (server || result) return invalid();
        return [];
      }
      const index = event.index!;
      const owner = `${raw.type}:${String(raw.name ?? "")}`;
      const prior = this.#owners.get(index);
      if (prior !== undefined && prior !== owner && (server || result || this.#blocks.has(index)))
        return invalid();
      this.#owners.set(index, owner);
      if (!server && !result) return [];
      const signature = JSON.stringify(raw);
      const existing = this.#blocks.get(index);
      if (existing !== undefined) {
        if (existing.signature !== signature) return invalid();
        return [];
      }
      const state = this.#state(server ? raw.id : raw.tool_use_id);
      const key = server ? "serverIndex" : "resultIndex";
      if (state[key] !== undefined && state[key] !== index) return invalid();
      state[key] = index;
      const block: Block = {
        state,
        type: raw.type,
        input: raw.input,
        args: "",
        signature,
        closed: false,
      };
      this.#blocks.set(index, block);
      if (server) {
        this.#action(state, actionOf(raw.input));
        if (state.call.status === "unknown")
          state.call = { ...state.call, status: "in_progress", error: "搜索尚未完成或待执行" };
        return [];
      }
      state.call = {
        callId: state.call.callId,
        wire: "anthropic-messages",
        action: state.call.action,
        ...resultOf(raw.content),
      };
      return this.#end(state);
    }
    const block = this.#blocks.get(event.index ?? -1);
    if (block === undefined) return [];
    if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
      if (
        block.type !== "server_tool_use" ||
        block.closed ||
        typeof event.delta.partial_json !== "string"
      )
        return invalid();
      block.args += event.delta.partial_json;
    } else if (event.type === "content_block_stop" && !block.closed) {
      if (block.type === "server_tool_use") {
        let input = block.input;
        if (block.args.length > 0) {
          try {
            input = JSON.parse(block.args) as unknown;
          } catch {
            return invalid();
          }
        }
        this.#action(block.state, actionOf(input));
        block.closed = true;
        return this.#start(block.state);
      }
      block.closed = true;
    }
    return [];
  }

  /** 不解析未收束残片；原失败/取消原因由适配器保留。 */
  finish(): NeutralStreamEvent[] {
    return [...this.#calls.values()].flatMap((state) => this.#end(state));
  }

  /** A replacement input that did not finish cannot confirm the initial query. */
  discardUnfinishedInput(index: number): void {
    const block = this.#blocks.get(index);
    if (block === undefined || block.type !== "server_tool_use" || block.closed) return;
    block.state.call = { ...block.state.call, action: { type: "unknown" } };
    block.input = undefined;
    block.args = "";
    block.signature = "";
  }

  #state(id: unknown): State {
    if (typeof id !== "string" || id.trim().length === 0) return invalid();
    const existing = this.#calls.get(id);
    if (existing !== undefined) return existing;
    if (this.#calls.size >= 256) return invalid();
    const state: State = {
      call: {
        callId: id,
        wire: "anthropic-messages",
        status: "unknown",
        action: { type: "unknown" },
        error: "搜索结果尚未确认",
      },
      started: false,
      ended: false,
    };
    this.#calls.set(id, state);
    return state;
  }
  #action(state: State, action: HostedSearchAction): void {
    const prior = state.call.action;
    if (action.type === "unknown") return;
    if (prior.type === "search" && action.type === "search" && prior.query !== action.query)
      return invalid();
    state.call = { ...state.call, action };
  }
  #start(state: State): NeutralStreamEvent[] {
    if (state.started) return [];
    state.started = true;
    return [{ kind: "hosted-search-start", callId: state.call.callId, action: state.call.action }];
  }
  #end(state: State): NeutralStreamEvent[] {
    if (state.ended) return [];
    const events = this.#start(state);
    state.ended = true;
    return [...events, { kind: "hosted-search-end", call: state.call }];
  }
}
