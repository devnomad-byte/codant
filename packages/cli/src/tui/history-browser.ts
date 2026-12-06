import type {
  SessionCatalogParams,
  SessionCatalogResponse,
  SessionHistoryOpenResponse,
} from "@codant/api/protocol";
import type { SessionHistoryBrowseResponse } from "@codant/api/history-attachment-protocol";
import { TuiNotSentError, TuiRpcError } from "./connection-frame.js";

export interface HistoryReader {
  readonly identity: object;
  current(): boolean;
  open(id: string, source: "sessions" | "archives"): Promise<SessionHistoryOpenResponse>;
  read(handle: string, cursor: number): Promise<SessionHistoryBrowseResponse>;
  close(handle: string): Promise<unknown>;
}
export interface HistoryCloseStatus {
  readonly unconfirmed: readonly string[];
  readonly failures: readonly unknown[];
}
export interface HistoryTransport {
  catalog(params: SessionCatalogParams): Promise<SessionCatalogResponse>;
  capture(): HistoryReader;
}
type Source = "sessions" | "archives";
interface ReaderOwner {
  readonly reader: HistoryReader;
  readonly pending: Set<Promise<SessionHistoryOpenResponse>>;
  opened?: SessionHistoryOpenResponse;
  confirmedOrder: number;
  failed: boolean;
  failure?: unknown;
}
export interface HistoryBrowserState {
  readonly mode: "catalog" | "detail";
  readonly catalog: SessionCatalogResponse & {
    readonly source: Source;
    readonly selected: number;
    readonly loading: boolean;
    readonly notice?: string | undefined;
  };
  readonly detail?: {
    readonly id: string;
    readonly source: Source;
    readonly opened?: SessionHistoryOpenResponse;
    readonly pending?: { id: string; source: Source } | undefined;
    readonly pages: readonly SessionHistoryBrowseResponse[];
    readonly index: number;
    readonly scroll: number;
    readonly loading: boolean;
    readonly error?: string | undefined;
    readonly errorAction?: "retry" | "home" | "reconnect-home" | undefined;
    readonly errorScroll?: number | undefined;
    readonly terminal: boolean;
  };
}
const englishHistoryMessage = Symbol("English history error");
const historyRecoveryAction = Symbol("History recovery action");

/** Keep the original message and error class for recovery and source ownership checks. */
export function withEnglishHistoryMessage<T extends Error>(
  error: T,
  display: string,
  action?: "reconnect-home",
): T {
  return Object.assign(error, {
    [englishHistoryMessage]: display,
    [historyRecoveryAction]: action,
  });
}

function message(error: unknown, ascii = false): string {
  if (!(error instanceof Error))
    return ascii ? "History read failed. Press r to retry." : "历史读取失败，可按r重试。";
  if (ascii && englishHistoryMessage in error && typeof error[englishHistoryMessage] === "string")
    return error[englishHistoryMessage];
  return error.message;
}

/** A bounded read-only overlay; conversation state and filesystem access remain outside it. */
export class HistoryBrowser {
  state: HistoryBrowserState = {
    mode: "catalog",
    catalog: { source: "sessions", data: [], selected: 0, loading: false },
  };
  #catalogRevision = 0;
  #readerRevision = 0;
  #active:
    | { opened: SessionHistoryOpenResponse; reader: HistoryReader; cursor: number; reset: boolean }
    | undefined;
  readonly #owners = new Map<object, ReaderOwner>();
  #openOrder = 0;
  #disposal: Promise<HistoryCloseStatus> | undefined;
  #attempt: { id: string; source: Source } | undefined;
  #disposed = false;
  #readFailed = false;

  constructor(
    private readonly transport: HistoryTransport,
    private readonly changed: () => void,
    private readonly ascii = false,
  ) {}

  #label(en: string, zh: string): string {
    return this.ascii ? en : zh;
  }

  #publish(next: HistoryBrowserState): void {
    this.state = next;
    if (!this.#disposed) this.changed();
  }
  get selected(): SessionCatalogResponse["data"][number] | undefined {
    return this.state.catalog.data[this.state.catalog.selected];
  }
  showCatalog(): void {
    this.#publish({ ...this.state, mode: "catalog" });
  }
  moveSelection(delta: number): void {
    const catalog = this.state.catalog;
    this.#publish({
      ...this.state,
      catalog: {
        ...catalog,
        selected: Math.max(0, Math.min(catalog.data.length - 1, catalog.selected + delta)),
      },
    });
  }
  async loadCatalog(direction?: "older" | "newer", switchSource = false): Promise<void> {
    const previous = this.state.catalog;
    const source: Source = switchSource
      ? previous.source === "sessions"
        ? "archives"
        : "sessions"
      : previous.source;
    const cursor =
      direction === "older"
        ? previous.nextCursor
        : direction === "newer"
          ? previous.previousCursor
          : undefined;
    if (direction && !cursor) {
      this.#publish({
        ...this.state,
        catalog: {
          ...previous,
          notice:
            direction === "older"
              ? this.#label("No older entries.", "已到较早目录末尾")
              : this.#label("No newer entries.", "已到最近目录"),
        },
      });
      return;
    }
    const revision = ++this.#catalogRevision;
    this.#publish({
      ...this.state,
      catalog: {
        ...previous,
        loading: true,
        notice:
          source === "archives"
            ? this.#label("Loading archives...", "读取归档目录中…")
            : this.#label("Loading sessions...", "读取会话目录中…"),
      },
    });
    try {
      const result = await this.transport.catalog({
        source,
        ...(direction ? { direction } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (revision !== this.#catalogRevision || this.#disposed) return;
      const oldId = this.selected?.id;
      const found = result.data.findIndex((row) => row.id === oldId);
      this.#publish({
        ...this.state,
        catalog: {
          ...result,
          source,
          selected:
            found >= 0 ? found : direction === "newer" ? Math.max(0, result.data.length - 1) : 0,
          loading: false,
        },
      });
    } catch (error) {
      if (revision === this.#catalogRevision && !this.#disposed)
        this.#publish({
          ...this.state,
          catalog: { ...this.state.catalog, loading: false, notice: message(error, this.ascii) },
        });
    }
  }
  async viewSelected(): Promise<void> {
    const row = this.selected;
    if (!row) return;
    this.#catalogRevision++; // Retain exactly the directory page used to enter this detail.
    if (this.state.catalog.loading)
      this.#publish({
        ...this.state,
        catalog: { ...this.state.catalog, loading: false, notice: undefined },
      });
    const source = this.state.catalog.source;
    if (this.state.detail?.id === row.id && this.state.detail.source === source) {
      const detail = this.state.detail;
      if (detail.pending && (detail.pending.id !== row.id || detail.pending.source !== source)) {
        this.#readerRevision++;
        this.#active = undefined;
        this.#attempt = undefined;
        this.#publish({
          ...this.state,
          mode: "detail",
          detail: {
            ...detail,
            pending: undefined,
            loading: false,
            terminal: true,
            error: this.#label(
              "Pages retained. Press Home to reopen this source.",
              "原阅读页保留，按Home重新打开这一来源。",
            ),
            errorAction: "home",
            errorScroll: 0,
          },
        });
      } else this.#publish({ ...this.state, mode: "detail" });
      return;
    }
    await this.#open(row.id, source);
  }
  async home(): Promise<void> {
    const detail = this.state.detail;
    const target =
      detail?.pending ?? (detail ? { id: detail.id, source: detail.source } : undefined);
    if (target) await this.#open(target.id, target.source);
  }
  async viewSession(id: string): Promise<void> {
    await this.#open(id, "sessions");
  }
  async #open(id: string, source: Source): Promise<void> {
    if (this.#disposed) return;
    const revision = ++this.#readerRevision;
    this.#active = undefined;
    this.#readFailed = false;
    this.#attempt = { id, source };
    const detail = this.state.detail ?? {
      id,
      source,
      pages: [],
      index: 0,
      scroll: 0,
      terminal: false,
      loading: false,
    };
    this.#publish({
      ...this.state,
      mode: "detail",
      detail: {
        ...detail,
        pending: { id, source },
        loading: true,
        terminal: false,
        error: undefined,
        errorAction: undefined,
        errorScroll: undefined,
      },
    });
    try {
      const reader = this.transport.capture();
      const opened = await this.#trackOpen(reader, id, source);
      if (revision !== this.#readerRevision || this.#disposed) return;
      this.#active = { opened, reader, cursor: 0, reset: true };
      await this.#read(revision);
    } catch (error) {
      this.#failure(revision, error);
    }
  }
  #trackOpen(
    reader: HistoryReader,
    id: string,
    source: Source,
  ): Promise<SessionHistoryOpenResponse> {
    let owner = this.#owners.get(reader.identity);
    if (!owner) {
      owner = { reader, pending: new Set(), confirmedOrder: 0, failed: false };
      this.#owners.set(reader.identity, owner);
    }
    const order = ++this.#openOrder;
    const record = owner;
    let operation: Promise<SessionHistoryOpenResponse>;
    try {
      operation = reader.open(id, source);
    } catch (error) {
      operation = Promise.reject(error);
    }
    const tracked = operation.then(
      (opened) => {
        if (order > record.confirmedOrder) {
          record.opened = opened;
          record.confirmedOrder = order;
        }
        return opened;
      },
      (error: unknown) => {
        if (
          !(error instanceof TuiNotSentError) &&
          !(error instanceof TuiRpcError && (error.code === -32601 || error.code === -32602))
        ) {
          record.failed = true;
          record.failure = error;
        }
        throw error;
      },
    );
    record.pending.add(tracked);
    void tracked.then(
      () => record.pending.delete(tracked),
      () => record.pending.delete(tracked),
    );
    return tracked;
  }
  #failure(revision: number, error: unknown): void {
    const detail = this.state.detail;
    if (revision !== this.#readerRevision || this.#disposed || !detail) return;
    const text = message(error);
    const connectionChanged =
      error instanceof Error &&
      historyRecoveryAction in error &&
      error[historyRecoveryAction] === "reconnect-home";
    const terminal =
      connectionChanged || text.includes("来源已变化") || text.includes("Home重新打开");
    const errorAction = terminal
      ? connectionChanged || text.includes("重连后")
        ? "reconnect-home"
        : "home"
      : "retry";
    this.#publish({
      ...this.state,
      detail: {
        ...detail,
        loading: false,
        error: message(error, this.ascii),
        errorAction,
        errorScroll: 0,
        terminal,
      },
    });
  }
  async #read(revision = this.#readerRevision): Promise<void> {
    const active = this.#active,
      detail = this.state.detail;
    if (this.#disposed || !active || !detail || detail.terminal) return;
    this.#publish({
      ...this.state,
      detail: {
        ...detail,
        loading: true,
        error: undefined,
        errorAction: undefined,
        errorScroll: undefined,
      },
    });
    try {
      const page = await active.reader.read(active.opened.handle, active.cursor);
      if (revision !== this.#readerRevision || this.#disposed || this.#active !== active) return;
      const current = this.state.detail;
      if (!current) return;
      const pages = active.reset ? [page] : [...current.pages, page].slice(-32);
      this.#publish({
        ...this.state,
        detail: {
          id: active.opened.id,
          source: active.opened.source,
          opened: active.opened,
          pages,
          index: pages.length - 1,
          scroll: 0,
          loading: false,
          terminal: false,
        },
      });
      active.reset = false;
      this.#readFailed = false;
      active.cursor = page.nextCursor ?? page.cursor;
      this.#attempt = undefined;
    } catch (error) {
      if (revision === this.#readerRevision && this.#active === active) this.#readFailed = true;
      this.#failure(revision, error);
    }
  }
  async retry(): Promise<void> {
    if (this.state.detail?.loading || this.state.detail?.terminal) return;
    if (this.#active && this.#readFailed) await this.#read();
    else if (!this.#active && this.#attempt && this.state.detail?.error !== undefined)
      await this.#open(this.#attempt.id, this.#attempt.source);
  }
  async page(delta: -1 | 1, viewport: number, lineCount: number): Promise<void> {
    const detail = this.state.detail;
    if (!detail || detail.loading) return;
    const max = Math.max(0, lineCount - viewport);
    const visibleScroll = Math.min(
      max,
      detail.error !== undefined ? (detail.errorScroll ?? 0) : detail.scroll,
    );
    if (delta > 0 && visibleScroll < max) {
      this.scroll(viewport, lineCount, viewport);
      return;
    }
    if (delta < 0 && visibleScroll > 0) {
      this.scroll(-viewport, lineCount, viewport);
      return;
    }
    const index = detail.index + delta;
    if (index >= 0 && index < detail.pages.length) {
      this.#publish({
        ...this.state,
        detail: {
          ...detail,
          index,
          scroll: delta < 0 ? Number.MAX_SAFE_INTEGER : 0,
          ...(detail.error !== undefined
            ? { errorScroll: delta < 0 ? Number.MAX_SAFE_INTEGER : 0 }
            : {}),
        },
      });
    } else if (delta > 0 && !detail.pages.at(-1)?.done && !detail.terminal) await this.#read();
    else if (delta < 0 && detail.pages.length > 0 && detail.pages[0]?.cursor !== 0) {
      if (
        detail.pending &&
        (detail.pending.id !== detail.id || detail.pending.source !== detail.source)
      )
        return;
      this.#publish({
        ...this.state,
        detail: {
          ...detail,
          error:
            detail.errorAction === "reconnect-home"
              ? this.#label(
                  "Earlier pages left the cache. Reconnect, then press Home.",
                  "前文已离开缓存，重连后按Home重新打开。",
                )
              : this.#label(
                  "Earlier pages left the cache. Press Home to reopen.",
                  "前文已离开缓存，Home从头读取",
                ),
          errorAction: detail.errorAction === "reconnect-home" ? "reconnect-home" : "home",
          errorScroll: 0,
        },
      });
    }
  }
  scroll(delta: number, lineCount: number, viewport: number): void {
    const detail = this.state.detail;
    if (detail) {
      const max = Math.max(0, lineCount - viewport);
      this.#publish({
        ...this.state,
        detail: {
          ...detail,
          ...(detail.error !== undefined
            ? {
                errorScroll: Math.max(
                  0,
                  Math.min(max, Math.min(max, detail.errorScroll ?? 0) + delta),
                ),
              }
            : { scroll: Math.max(0, Math.min(max, Math.min(max, detail.scroll) + delta)) }),
        },
      });
    }
  }
  disconnected(): void {
    this.#catalogRevision++;
    this.#readerRevision++;
    this.#active = undefined;
    const detail = this.state.detail;
    this.#publish({
      ...this.state,
      catalog: {
        ...this.state.catalog,
        loading: false,
        notice: this.#label(
          "Disconnected. Reconnect, then press r.",
          "daemon 已断开，目录保留；重连后按r刷新。",
        ),
      },
      ...(detail
        ? {
            detail: {
              ...detail,
              loading: false,
              terminal: true,
              error: this.#label(
                "Disconnected. Pages retained. Reconnect, then press Home.",
                "daemon 已断开，已读内容保留，重连后按Home重新打开。",
              ),
              errorAction: "reconnect-home",
              errorScroll: 0,
            },
          }
        : {}),
    });
  }
  dispose(): Promise<HistoryCloseStatus> {
    if (this.#disposal) return this.#disposal;
    this.#disposed = true;
    this.#catalogRevision++;
    this.#readerRevision++;
    this.#active = undefined;
    const owners = [...this.#owners.values()];
    this.#disposal = (async () => {
      // Opens register their actual handle before settling; no new open is dispatched after sealing.
      await Promise.allSettled(owners.flatMap((owner) => [...owner.pending]));
      const results = await Promise.allSettled(
        owners.flatMap((owner) => {
          const operations: Promise<string | undefined>[] = [];
          if (owner.opened) {
            const handle = owner.opened.handle;
            operations.push(
              Promise.resolve()
                .then(() => owner.reader.close(handle))
                .then(
                  () => undefined,
                  (error: unknown) => {
                    if (error instanceof TuiNotSentError && !owner.reader.current())
                      return this.#label(
                        "The original history connection is unavailable. Reader close is unconfirmed.",
                        "原历史连接已不可用，读取器释放状态未确认。",
                      );
                    throw error;
                  },
                ),
            );
          }
          if (owner.failed)
            operations.push(
              Promise.reject(
                new Error(
                  this.#label(
                    "History open and reader close are unconfirmed on the original connection.",
                    "历史打开结果未确认，原连接资源关闭未确认。",
                  ),
                  { cause: owner.failure },
                ),
              ),
            );
          return operations;
        }),
      );
      return {
        unconfirmed: [
          ...new Set(
            results.flatMap((result) =>
              result.status === "fulfilled" && result.value !== undefined ? [result.value] : [],
            ),
          ),
        ],
        failures: results.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        ),
      };
    })();
    return this.#disposal;
  }
}
