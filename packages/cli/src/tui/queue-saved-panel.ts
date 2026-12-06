import type { SavedQueuePage } from "@codant/api/session-queue-protocol";
import type { Key } from "ink";

import type { InputQueueObserver } from "./input-queue-observer.js";

export interface QueueDetailViewport {
  readonly start: number;
  readonly maxStart: number;
}

export interface SavedQueuePanelState {
  readonly page?: SavedQueuePage | undefined;
  readonly selected: number;
  readonly detail: boolean;
  readonly scroll: number;
  readonly body?:
    | { readonly text: string; readonly images: number; readonly files: readonly string[] }
    | undefined;
  readonly busy: boolean;
  readonly notice?: string | undefined;
}

const initial: SavedQueuePanelState = { selected: 0, detail: false, scroll: 0, busy: false };

/** History is bound to the observer that opened it, independently of the writable queue page. */
export class SavedQueuePanel {
  #state = initial;
  #observer: InputQueueObserver | undefined;
  #generation = 0;
  #previous: (string | undefined)[] = [];

  constructor(
    private readonly show: (state: SavedQueuePanelState | undefined) => void,
    private readonly ascii: boolean,
  ) {}

  open(observer: InputQueueObserver | undefined): void {
    this.#generation++;
    this.#observer = observer;
    this.#previous = [];
    this.#state = initial;
    this.show(initial);
    if (observer === undefined) this.disconnect();
    else void this.#read("first");
  }

  close(): void {
    this.#generation++;
    this.#observer = undefined;
    this.#state = initial;
    this.show(undefined);
  }

  disconnect(): void {
    this.#generation++;
    this.#observer = undefined;
    this.#patch({
      busy: false,
      notice: this.#label(
        "Reopen the queue to check saved input.",
        "请重新打开队列，核查已保存输入。",
      ),
    });
  }

  #label(english: string, chinese: string): string {
    return this.ascii ? english : chinese;
  }

  #patch(change: Partial<SavedQueuePanelState>): void {
    this.#state = { ...this.#state, ...change };
    this.show(this.#state);
  }

  handle(
    input: string,
    key: Key,
    selection: { readonly detailViewport?: QueueDetailViewport } | undefined,
  ): void {
    if (key.escape) {
      if (this.#state.detail) this.#patch({ detail: false, body: undefined, scroll: 0 });
      else this.close();
      return;
    }
    if (this.#state.busy) return;
    if (input === "r") void this.#read("first");
    else if (input === "n" && this.#state.page?.nextCursor !== undefined) void this.#read("next");
    else if (input === "p" && this.#previous.length > 0) void this.#read("previous");
    else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
      const delta = (key.upArrow || key.pageUp ? -1 : 1) * (key.pageUp || key.pageDown ? 5 : 1);
      if (this.#state.detail) {
        const viewport = selection?.detailViewport;
        if (viewport === undefined) return;
        const scroll = Math.max(0, Math.min(viewport.start + delta, viewport.maxStart));
        if (scroll !== this.#state.scroll) this.#patch({ scroll });
      } else if (selection !== undefined)
        this.#patch({
          selected: Math.max(
            0,
            Math.min((this.#state.page?.entries.length ?? 1) - 1, this.#state.selected + delta),
          ),
        });
    } else if (selection !== undefined && (key.return || input === "b")) void this.#body();
  }

  async #read(direction: "first" | "next" | "previous"): Promise<void> {
    const observer = this.#observer;
    if (!observer?.current) return;
    const generation = ++this.#generation;
    const old = this.#state.page;
    const cursor =
      direction === "next"
        ? old?.nextCursor
        : direction === "previous"
          ? this.#previous.at(-1)
          : undefined;
    this.#patch({ busy: true, notice: undefined });
    try {
      const page = await observer.savedPage(cursor);
      if (generation !== this.#generation || !observer.current) return;
      if (page === undefined) {
        this.#patch({
          notice: this.#label(
            "This daemon does not expose saved input. Try codant history --queue offline.",
            "当前后台未提供已保存输入查阅。离线可用 codant history --queue。",
          ),
        });
        return;
      }
      if (direction === "first") this.#previous = [];
      else if (direction === "previous") this.#previous.pop();
      else {
        this.#previous.push(old?.cursor);
        if (this.#previous.length > 20) this.#previous.shift();
      }
      this.#patch({ page, selected: 0, detail: false, scroll: 0, body: undefined });
    } catch {
      if (generation === this.#generation)
        this.#patch({
          notice: this.#label(
            "Saved input could not be verified. Refresh or reopen.",
            "无法确认已保存输入，请刷新或重新打开。",
          ),
        });
    } finally {
      if (generation === this.#generation) this.#patch({ busy: false });
    }
  }

  async #body(): Promise<void> {
    const observer = this.#observer;
    const page = this.#state.page;
    const entry = page?.entries[this.#state.selected];
    if (!observer?.current || page === undefined || entry === undefined) return;
    const generation = ++this.#generation;
    this.#patch({ busy: true, detail: true, body: undefined, scroll: 0, notice: undefined });
    try {
      const body = await observer.savedBody(page, entry);
      if (generation === this.#generation && observer.current && this.#state.detail)
        this.#patch({
          body: {
            text: body.text,
            images: body.images?.length ?? 0,
            files: body.files?.map(({ path }) => path) ?? [],
          },
        });
    } catch {
      if (generation === this.#generation)
        this.#patch({
          notice: this.#label(
            "The original body could not be verified. Refresh and try again.",
            "原正文未能核验，请刷新后重试。",
          ),
        });
    } finally {
      if (generation === this.#generation) this.#patch({ busy: false });
    }
  }
}
