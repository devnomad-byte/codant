import type { Writable } from "node:stream";
import type { LocalClipboard } from "@codant/api/local-clipboard";
import { copyHistoryField, type HistoryCopySelection } from "@codant/api/history-copy";
import {
  listCopySources,
  latestCompleteCopy,
  selectCopyText,
  type CopySelector,
} from "./copy-source.js";
import type { HistoryBrowserState } from "./history-browser.js";
import type { Message } from "./view.js";

export interface CopyEntry {
  readonly id: string;
  readonly label: string;
  readonly text?: string;
  readonly completeness: "complete" | "fragment" | "preview" | "summary" | "history";
  readonly history?: HistoryCopySelection;
}
export interface CopyState {
  readonly open: boolean;
  readonly items: readonly CopyEntry[];
  readonly selected: number;
  readonly pending: boolean;
  readonly notice: string;
  readonly sessionId?: string;
}

/** A page is only an identity/sample source; full text is read on an independent connection. */
export function historyCopyEntries(state: HistoryBrowserState, ascii = false): CopyEntry[] {
  const detail = state.mode === "detail" ? state.detail : undefined;
  if (!detail || detail.loading || detail.pending) return [];
  const roles = new Map<number, HistoryCopySelection["role"]>();
  for (const page of detail.pages)
    for (const fragment of page.fragments)
      if (fragment.kind === "record") roles.set(fragment.lineOffset, fragment.role);
  const entries = new Map<
    string,
    { selection: HistoryCopySelection; visible: { textOffset: number; text: string }[] }
  >();
  for (const fragment of detail.pages[detail.index]?.fragments ?? []) {
    if ((fragment.kind !== "text" && fragment.kind !== "attachment") || !fragment.text.length)
      continue;
    const attachment =
      fragment.kind === "attachment" ? { group: fragment.group, index: fragment.index } : undefined;
    const toolIndex = fragment.kind === "text" ? fragment.toolIndex : undefined;
    const id = `${fragment.lineOffset}/${fragment.field}/${attachment ? `${attachment.group}/${attachment.index}` : (toolIndex ?? "")}`;
    let entry = entries.get(id);
    if (!entry) {
      const visible: { textOffset: number; text: string }[] = [];
      const role =
        (fragment.kind === "text" ? fragment.role : undefined) ?? roles.get(fragment.lineOffset);
      entry = {
        visible,
        selection: {
          id: detail.id,
          source: detail.source,
          lineOffset: fragment.lineOffset,
          field: fragment.field,
          ...(toolIndex !== undefined ? { toolIndex } : {}),
          ...(attachment === undefined ? {} : { attachment }),
          ...(role !== undefined ? { role } : {}),
          visible,
        },
      };
      entries.set(id, entry);
    }
    entry.visible.push({ textOffset: fragment.textOffset, text: fragment.text });
  }
  return [...entries].map(([id, { selection }]) => {
    const { source, lineOffset, attachment, field, toolIndex } = selection;
    const parts = [source, `${ascii ? "Byte" : "字节"} ${lineOffset}`];
    if (attachment) parts.push(`${attachment.group} #${attachment.index + 1}`);
    parts.push(field + (toolIndex === undefined ? "" : ` #${toolIndex + 1}`));
    return {
      id,
      label: parts.join(ascii ? " | " : " · "),
      completeness: "history",
      history: selection,
    };
  });
}

/** Owns the frozen selection, cancellation, original history close capability and native holder. */
export class CopyController {
  state: CopyState = { open: false, items: [], selected: 0, pending: false, notice: "" };
  #changed = (): void => {};
  #abort: AbortController | undefined;
  #work: Promise<void> | undefined;
  #retainedClose: (() => Promise<void>) | undefined;
  #disposed = false;
  #revision = 0;
  readonly ascii: boolean;
  private readonly readHistory: typeof copyHistoryField;
  constructor(
    private readonly clipboard: Pick<LocalClipboard, "copy" | "close">,
    {
      ascii = false,
      readHistory = copyHistoryField,
    }: {
      readonly ascii?: boolean;
      readonly readHistory?: typeof copyHistoryField;
    } = {},
  ) {
    this.ascii = ascii;
    this.readHistory = readHistory;
  }

  subscribe(changed: () => void): () => void {
    this.#changed = changed;
    return () => {
      if (this.#changed === changed) this.#changed = () => {};
    };
  }
  #publish(patch: Partial<CopyState>): void {
    this.state = { ...this.state, ...patch };
    this.#changed();
  }
  sources(messages: readonly Message[], draft: string, sessionId?: string): boolean {
    if (this.#disposed) return false;
    if (this.#work) {
      this.notice(
        this.ascii
          ? "Previous copy is finishing. Command and draft kept. Retry shortly."
          : "上次复制仍在收束，新命令和草稿已保留；稍后重试。",
      );
      return false;
    }
    const items = listCopySources(messages, draft).map((source) => ({
      ...source,
      label:
        source.kind === "draft"
          ? this.ascii
            ? "Latest non-command draft"
            : "最近非命令草稿片段"
          : `${source.kind} #${source.id}`,
    }));
    const latest = latestCompleteCopy(messages);
    this.state = {
      open: true,
      items,
      selected: Math.max(
        0,
        items.findIndex((item) => item.id === latest?.id),
      ),
      pending: false,
      notice: this.ascii
        ? "Sources stay fixed while this list is open."
        : "已固定当前来源；生成中的内容不会继续变化。",
      ...(sessionId ? { sessionId } : {}),
    };
    this.#changed();
    return true;
  }
  history(state: HistoryBrowserState): void {
    if (this.#work || this.#disposed) return;
    const items = historyCopyEntries(state, this.ascii);
    this.state = {
      open: true,
      items,
      selected: 0,
      pending: false,
      notice:
        items.length === 0
          ? ""
          : this.ascii
            ? "Full fields are checked against this history page before copying."
            : "完整字段来自新快照；会核对旧页可见片段，原历史页不变。",
    };
    this.#changed();
  }
  move(delta: number): void {
    if (!this.#work)
      this.#publish({
        selected: Math.max(0, Math.min(this.state.items.length - 1, this.state.selected + delta)),
      });
  }
  notice(text: string): void {
    this.#publish({ open: true, notice: text });
  }
  dismiss(): void {
    this.#revision++;
    this.#abort?.abort(
      new Error(
        this.ascii
          ? "Copy cancelled. A completed clipboard write cannot be undone."
          : "已取消复制；原生写入若已发生无法撤销。",
      ),
    );
    this.#publish({ open: false });
  }
  copy(id: string, terminal: Writable & { isTTY?: boolean }, selector?: CopySelector): void {
    if (this.#disposed || this.#work) return;
    if (this.#retainedClose) {
      this.notice(
        this.ascii
          ? "Previous copy connection did not confirm closure. Exit will check again."
          : "原复制连接关闭未确认；退出时将继续确认原资源。",
      );
      return;
    }
    const source = this.state.items.find((item) => item.id === id);
    if (!source) {
      this.notice(
        this.ascii
          ? "Source not found. Use /copy select to list message IDs."
          : "没有该来源；/copy select 查看本会话消息 ID。",
      );
      return;
    }
    const revision = ++this.#revision,
      controller = new AbortController();
    this.#abort = controller;
    this.#publish({
      open: true,
      pending: true,
      notice: this.ascii
        ? "Copying... Esc cancels the copy."
        : "正在复制… Esc 取消（不会中断模型任务）。",
    });
    const work = (async () => {
      try {
        const captured = source.history
          ? await this.readHistory(source.history, { signal: controller.signal })
          : undefined;
        controller.signal.throwIfAborted();
        const text = selectCopyText(captured?.text ?? source.text ?? "", selector, this.ascii);
        const result = await this.clipboard.copy(text, { signal: controller.signal, terminal });
        controller.signal.throwIfAborted();
        if (revision === this.#revision && !this.#disposed) {
          const capturedDate = captured ? new Date(captured.capturedAt * 1000) : undefined;
          const destination = result.destination === "wsl" ? "Windows clipboard" : "terminal";
          this.#publish({
            notice: this.ascii
              ? (result.status === "accepted"
                  ? "Clipboard backend accepted the copy."
                  : `Copy request unconfirmed | ${destination}`) +
                (capturedDate ? ` | New snapshot ${capturedDate.toUTCString()}` : "")
              : `${result.status === "accepted" ? "后端已接受" : "终端请求已发送，未确认剪贴板"} · ${result.notice}${capturedDate ? ` · 新快照 ${capturedDate.toLocaleString()}` : ""}`,
          });
        }
      } catch (error) {
        if (
          error instanceof Error &&
          "closeOriginal" in error &&
          typeof error.closeOriginal === "function"
        ) {
          const original = error.closeOriginal.bind(error) as () => Promise<void>;
          this.#retainedClose = original;
        }
        if (revision === this.#revision && !this.#disposed) {
          let notice = error instanceof Error ? error.message : "复制失败，结果未确认。";
          if (this.ascii && /[^ -~]/.test(notice))
            notice =
              "Copy not confirmed. Check clipboard or history access. " +
              notice.replace(
                /[^ -~]/g,
                (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
              );
          this.#publish({ notice });
        }
      } finally {
        if (this.#abort === controller) this.#abort = undefined;
        this.#publish({ pending: false });
      }
    })();
    this.#work = work;
    void work.finally(() => {
      if (this.#work === work) this.#work = undefined;
    });
  }
  async close(): Promise<void> {
    this.#disposed = true;
    this.dismiss();
    await this.#work;
    const results = await Promise.allSettled([
      Promise.resolve()
        .then(() => this.#retainedClose?.())
        .then(() => {
          this.#retainedClose = undefined;
        }),
      Promise.resolve().then(() => this.clipboard.close()),
    ]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length) throw new AggregateError(errors, "复制资源关闭未确认；原资源仍被保留。");
  }
}
