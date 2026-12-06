import type {
  SessionFileSuggestionsParams,
  SessionFileSuggestionsResponse,
} from "@codant/api/file-suggestion-protocol";
import { activeMention } from "./mention.js";

export type MentionItem = SessionFileSuggestionsResponse["items"][number];
export interface MentionTransport {
  readonly owner: object;
  readonly supported: boolean;
  isCurrent(): boolean;
  query(
    input: Omit<SessionFileSuggestionsParams, "sessionId">,
  ): Promise<SessionFileSuggestionsResponse>;
}
export interface MentionPanel {
  readonly owner: object;
  readonly key: string;
  readonly revision: number;
  readonly items: readonly MentionItem[];
  readonly index: number;
  readonly start: number;
  readonly phase: "loading" | "ready" | "failed" | "unsupported";
  readonly nextCursor?: string;
  readonly partial: boolean;
  readonly error?: string;
}
interface Desired {
  readonly transport: MentionTransport;
  readonly key: string;
  readonly query: string;
  readonly revision: number;
}
export function mentionKey(text: string, cursorUtf16: number): string | undefined {
  const token = activeMention(text, cursorUtf16);
  return token === undefined
    ? undefined
    : JSON.stringify([token.triggerIndex, token.endOffset, token.token]);
}

/** A single original read and latest desired draft; old replies never replace edited input. */
export class MentionSuggestions {
  #desired: Desired | undefined;
  #panel: MentionPanel | undefined;
  #pending = false;
  #selection: object = {};
  #issued: Desired | undefined;
  #saved: MentionPanel | undefined;
  #dismissed: Pick<MentionPanel, "owner" | "key" | "revision"> | undefined;
  constructor(private readonly changed: () => void) {}
  get panel(): MentionPanel | undefined {
    return this.#panel;
  }

  update(transport: MentionTransport, text: string, cursorUtf16: number, revision: number): void {
    const token = activeMention(text, cursorUtf16),
      key = mentionKey(text, cursorUtf16);
    if (token === undefined || key === undefined || !transport.isCurrent()) {
      this.#desired = undefined;
      this.#panel = undefined;
      this.changed();
      return;
    }
    if (
      this.#dismissed?.owner === transport.owner &&
      this.#dismissed.key === key &&
      this.#dismissed.revision === revision
    )
      return;
    const previous = this.#desired;
    if (
      previous?.transport.owner === transport.owner &&
      previous.key === key &&
      previous.revision === revision
    )
      return;
    const desired = { transport, key, query: token.token, revision };
    this.#desired = desired;
    // Moving between identical tokens must reuse the original cursor/budget, not restart IO.
    if (this.#same(this.#issued, desired) && this.#saved !== undefined) {
      this.#panel = { ...this.#saved, key };
      this.changed();
      return;
    }
    this.#panel = {
      owner: transport.owner,
      key,
      revision,
      items: [],
      index: 0,
      start: 0,
      phase: transport.supported ? "loading" : "unsupported",
      partial: false,
    };
    this.changed();
    if (transport.supported && !this.#pending) void this.#read(desired);
  }

  dismiss(): void {
    this.#dismissed = this.#panel;
    this.#desired = undefined;
    this.#panel = undefined;
    this.changed();
  }

  cancel(): void {
    this.#desired = undefined;
    this.#panel = undefined;
    this.#issued = undefined;
    this.#saved = undefined;
  }

  #same(left: Desired | undefined, right: Desired): boolean {
    return (
      left !== undefined &&
      left.transport.owner === right.transport.owner &&
      left.query === right.query &&
      left.revision === right.revision
    );
  }

  select(index: number): void {
    const panel = this.#panel;
    if (panel === undefined || panel.items[index] === undefined) return;
    this.#selection = {};
    this.#panel = { ...panel, index };
    this.#saved = this.#panel;
    this.changed();
  }

  page(direction: -1 | 1, capacity: number): void {
    const panel = this.#panel,
      desired = this.#desired;
    if (panel === undefined || desired === undefined || capacity < 1) return;
    const start = Math.max(0, panel.start + direction * capacity);
    if (start < panel.items.length) {
      this.#selection = {};
      this.#panel = { ...panel, start, index: start };
      this.#saved = this.#panel;
      this.changed();
    } else if (direction > 0 && panel.nextCursor !== undefined && !this.#pending) {
      void this.#read(desired, panel.nextCursor, panel.items.length);
    }
  }

  async #read(desired: Desired, cursor?: string, start = 0): Promise<void> {
    this.#pending = true;
    this.#issued = desired;
    const original = this.#panel,
      selection = this.#selection;
    if (original !== undefined && this.#desired === desired) {
      this.#panel = {
        owner: original.owner,
        key: original.key,
        revision: original.revision,
        items: original.items,
        index: original.index,
        start: original.start,
        phase: "loading",
        partial: original.partial,
      };
      this.#saved = this.#panel;
      this.changed();
    }
    try {
      const page = await desired.transport.query({
        query: desired.query,
        revision: desired.revision,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (this.#issued !== desired || !desired.transport.isCurrent()) return;
      const active =
        this.#desired !== undefined && this.#same(this.#desired, desired)
          ? this.#desired
          : undefined;
      const items = [...(cursor === undefined ? [] : (original?.items ?? [])), ...page.items];
      if (
        items.length > 10_000 ||
        items.reduce((bytes, item) => bytes + new TextEncoder().encode(item.path).byteLength, 0) >
          1024 * 1024
      )
        throw new Error("原建议累计项或路径超过保留预算，本页未显示。");
      const current = active === undefined ? this.#saved : this.#panel;
      const moved =
        cursor !== undefined &&
        current !== undefined &&
        (this.#selection !== selection ||
          current.index !== original?.index ||
          current.start !== original?.start);
      const emptyContinuation = cursor !== undefined && page.items.length === 0;
      const selected = moved
        ? current.index
        : emptyContinuation
          ? (original?.index ?? 0)
          : Math.min(start, Math.max(0, items.length - 1));
      const windowStart = moved
        ? current.start
        : emptyContinuation
          ? (original?.start ?? 0)
          : selected;
      this.#saved = {
        owner: desired.transport.owner,
        key: active?.key ?? desired.key,
        revision: desired.revision,
        items,
        index: selected,
        start: windowStart,
        phase: "ready",
        partial: page.reasons.length > 0 || (!page.complete && page.nextCursor === undefined),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
      if (active !== undefined) {
        this.#panel = this.#saved;
        this.changed();
      }
    } catch (error) {
      if (this.#issued === desired && desired.transport.isCurrent()) {
        const active =
          this.#desired !== undefined && this.#same(this.#desired, desired)
            ? this.#desired
            : undefined;
        const preserved = this.#saved ?? original;
        this.#saved = {
          owner: desired.transport.owner,
          key: active?.key ?? desired.key,
          revision: desired.revision,
          items: preserved?.items ?? [],
          index: preserved?.index ?? 0,
          start: preserved?.start ?? 0,
          phase: "failed",
          partial: true,
          error:
            error instanceof Error ? error.message : "原文件建议未确认，请修改路径或重新连接。",
        };
        if (active !== undefined) {
          this.#panel = this.#saved;
          this.changed();
        }
      }
    } finally {
      this.#pending = false;
      const next = this.#desired;
      if (
        next !== undefined &&
        !this.#same(this.#issued, next) &&
        next.transport.supported &&
        next.transport.isCurrent()
      )
        void this.#read(next);
    }
  }
}
