import { WorkspaceDiffDecoder } from "@codant/api/workspace-diff-decoder";
import type { WorkspaceDiffDecodedRecord } from "@codant/api/workspace-diff-decoder";
import { sessionWorkspaceDiffParamsSchema } from "@codant/api/workspace-diff-protocol";
import type {
  SessionWorkspaceDiffParams,
  SessionWorkspaceDiffResponse,
} from "@codant/api/workspace-diff-protocol";
import type { WorkspaceDiffTransport } from "./daemon-workspace-diff.js";

type Page = Extract<SessionWorkspaceDiffResponse, { kind: "page" }>;
export type WorkspaceDiffView = WorkspaceDiffDecodedRecord["metadata"]["view"];
export interface WorkspaceDiffBrowserState {
  readonly revision: number;
  readonly open: boolean;
  readonly phase: "idle" | "reading" | "ready" | "failed" | "stale" | "unsupported";
  readonly error: string | undefined;
  readonly path: string | undefined;
  readonly snapshot: Page | undefined;
  readonly scope: WorkspaceDiffDecoder["scope"];
  readonly conversionHints: WorkspaceDiffDecoder["conversionHints"];
  readonly records: readonly WorkspaceDiffDecodedRecord[];
  readonly view: WorkspaceDiffView;
  readonly selected: number;
  readonly detail: boolean;
  readonly scroll: number;
  readonly pages: number;
  readonly finished: boolean;
  readonly retained: boolean;
}
interface Captured {
  readonly transport: WorkspaceDiffTransport;
  readonly path: string | undefined;
  readonly decoder: WorkspaceDiffDecoder;
  page: Page | undefined;
  receipt: Page | undefined;
  hints: WorkspaceDiffDecoder["conversionHints"];
}

/** Read-only Session snapshot; explicit continuation/refresh never invents a Task or a new source scope. */
export class WorkspaceDiffBrowser {
  #captured: Captured | undefined;
  #retained:
    | Pick<WorkspaceDiffBrowserState, "snapshot" | "scope" | "records" | "conversionHints">
    | undefined;
  #pending: Promise<void> | undefined;
  #revision = 0;
  #open = false;
  #phase: WorkspaceDiffBrowserState["phase"] = "idle";
  #error: string | undefined;
  #records: WorkspaceDiffDecodedRecord[] = [];
  #view: WorkspaceDiffView = "staged";
  #selected = 0;
  #detail = false;
  #scroll = 0;
  #pages = 0;
  constructor(readonly notify: () => void) {}
  #changed(): void {
    this.#revision++;
    this.notify();
  }
  get state(): WorkspaceDiffBrowserState {
    return {
      revision: this.#revision,
      open: this.#open,
      phase: this.#phase,
      error: this.#error,
      path: this.#captured?.path,
      snapshot: this.#captured?.page ?? this.#retained?.snapshot,
      scope:
        this.#captured?.page === undefined ? this.#retained?.scope : this.#captured.decoder.scope,
      conversionHints:
        this.#captured?.page === undefined ? this.#retained?.conversionHints : this.#captured.hints,
      records:
        this.#captured?.page === undefined
          ? (this.#retained?.records ?? this.#records)
          : this.#records,
      view: this.#view,
      selected: this.#selected,
      detail: this.#detail,
      scroll: this.#scroll,
      pages: this.#pages,
      finished: this.#captured?.decoder.finished === true,
      retained: this.#captured?.page === undefined && this.#retained !== undefined,
    };
  }
  get rows(): readonly WorkspaceDiffDecodedRecord[] {
    return this.state.records.filter((record) => record.metadata.view === this.#view);
  }
  get selected(): WorkspaceDiffDecodedRecord | undefined {
    return this.rows[this.#selected];
  }
  hide(): void {
    this.#open = false;
    this.#changed();
  }
  sync(transport: WorkspaceDiffTransport): void {
    if (
      this.#captured !== undefined &&
      (this.#captured.transport.owner !== transport.owner ||
        !this.#captured.transport.isCurrent()) &&
      this.#phase !== "stale"
    ) {
      this.#phase = "stale";
      this.#error = "原会话或连接已变化；保留旧快照，不能据此续读或判断当前工作区。";
      this.#changed();
    }
  }
  view(view: WorkspaceDiffView): void {
    this.#view = view;
    this.#selected = 0;
    this.#detail = false;
    this.#scroll = 0;
    this.#changed();
  }
  move(delta: number): void {
    this.#selected = Math.min(
      Math.max(0, this.#selected + delta),
      Math.max(0, this.rows.length - 1),
    );
    this.#changed();
  }
  showDetail(record: number): void {
    if (this.selected?.record !== record) return;
    this.#detail = true;
    this.#scroll = 0;
    this.#changed();
  }
  showSummary(): void {
    this.#detail = true;
    this.#scroll = 0;
    this.#changed();
  }
  showCatalog(): void {
    this.#detail = false;
    this.#scroll = 0;
    this.#changed();
  }
  scroll(delta: number, total: number, capacity: number): void {
    this.#scroll = Math.min(Math.max(0, total - capacity), Math.max(0, this.#scroll + delta));
    this.#changed();
  }
  edge(last: boolean, total: number, capacity: number): void {
    if (this.#detail) this.#scroll = last ? Math.max(0, total - capacity) : 0;
    else this.#selected = last ? Math.max(0, this.rows.length - 1) : 0;
    this.#changed();
  }
  #current(captured: Captured): boolean {
    return this.#captured === captured && captured.transport.isCurrent();
  }
  async #read(captured: Captured, input: SessionWorkspaceDiffParams): Promise<void> {
    this.#phase = "reading";
    this.#error = undefined;
    this.#changed();
    try {
      const value = await captured.transport.query(input);
      if (!this.#current(captured)) return;
      if (value.kind !== "page") throw new Error("差异读取未返回原快照页。");
      // Save original query identity before decode, so an invalid page can still be explicitly closed.
      captured.receipt = value;
      const records = await captured.decoder.accept(value);
      if (!this.#current(captured)) return;
      captured.page = value;
      captured.hints = captured.decoder.conversionHints;
      this.#retained = undefined;
      this.#records.push(...records);
      this.#pages++;
      this.#phase = "ready";
    } catch (cause) {
      if (this.#current(captured)) {
        this.#phase = "failed";
        this.#error =
          cause instanceof Error ? cause.message : "原差异页结果未确认；保留快照和原游标。";
      }
    } finally {
      if (this.#captured === captured) this.#changed();
    }
  }
  async #close(captured: Captured): Promise<void> {
    if (!captured.transport.isCurrent()) return;
    const sessionId = captured.transport.sessionId;
    if (sessionId === undefined) throw new Error("原差异会话身份已丢失，不能声称已关闭。");
    if (captured.receipt === undefined) {
      // Same explicit read scope retrieves the unknown first receipt; the host returns its cached page.
      const page = await captured.transport.query({
        kind: "open",
        sessionId,
        ...(captured.path === undefined ? {} : { path: captured.path }),
      });
      if (page.kind !== "page") throw new Error("原差异首回执尚未确认，不能刷新。");
      captured.receipt = page;
    }
    const result = await captured.transport.query({
      kind: "close",
      sessionId,
      queryId: captured.receipt.queryId,
    });
    if (result.kind !== "closed" || result.queryId !== captured.receipt.queryId)
      throw new Error("原差异关闭未确认，请保留原查询后重试。");
  }
  async open(transport: WorkspaceDiffTransport, path?: string): Promise<void> {
    this.#open = true;
    const sessionId = transport.sessionId;
    if (this.#pending !== undefined) {
      this.#changed();
      return;
    }
    if (sessionId === undefined || !transport.isCurrent() || !transport.supported) {
      this.#phase = "unsupported";
      this.#error =
        sessionId === undefined
          ? "请先建立会话后读取该会话的原工作区差异。"
          : "当前连接未提供协议0.13原始字节差异；请升级宿主并等待当前会话确认。";
      this.#changed();
      return;
    }
    const input = sessionWorkspaceDiffParamsSchema.safeParse({
      kind: "open",
      sessionId,
      ...(path === undefined ? {} : { path }),
    });
    if (!input.success) {
      this.#phase = "failed";
      this.#error = "差异查询参数无效。请使用不超过 4 KiB UTF-8 的工作区相对路径。";
      this.#changed();
      return;
    }
    const previous = this.#captured;
    const work = async (): Promise<void> => {
      try {
        if (previous !== undefined) await this.#close(previous);
        if (!transport.isCurrent()) {
          this.#phase = "stale";
          this.#error = "原会话或连接已变化，请在当前会话重新查询差异。";
          return;
        }
        this.#retained =
          previous?.page === undefined
            ? this.#retained
            : {
                snapshot: previous.page,
                scope: previous.decoder.scope,
                records: this.#records,
                conversionHints: previous.hints,
              };
        const captured: Captured = {
          transport,
          path,
          decoder: new WorkspaceDiffDecoder(),
          page: undefined,
          receipt: undefined,
          hints: undefined,
        };
        this.#captured = captured;
        this.#records = [];
        this.#pages = 0;
        this.#selected = 0;
        this.#detail = false;
        this.#scroll = 0;
        await this.#read(captured, input.data);
      } catch (cause) {
        this.#phase = "failed";
        this.#error = cause instanceof Error ? cause.message : "原差异未结算，不能刷新。";
      } finally {
        this.#changed();
      }
    };
    this.#pending = work();
    try {
      await this.#pending;
    } finally {
      this.#pending = undefined;
    }
  }
  async next(): Promise<void> {
    const captured = this.#captured;
    if (captured === undefined || this.#pending !== undefined || !captured.transport.isCurrent())
      return;
    const sessionId = captured.transport.sessionId;
    if (sessionId === undefined) return;
    const page = captured.page;
    const cursor = page?.nextCursor;
    if (page !== undefined && cursor === undefined) return;
    let input: SessionWorkspaceDiffParams;
    if (page === undefined)
      input = {
        kind: "open",
        sessionId,
        ...(captured.path === undefined ? {} : { path: captured.path }),
      };
    else if (cursor !== undefined)
      input = { kind: "page", sessionId, queryId: page.queryId, version: page.version, cursor };
    else return;
    this.#pending = this.#read(captured, input);
    try {
      await this.#pending;
    } finally {
      this.#pending = undefined;
    }
  }
  async dispose(): Promise<void> {
    await this.#pending;
    const captured = this.#captured;
    if (captured !== undefined) await this.#close(captured);
  }
}
