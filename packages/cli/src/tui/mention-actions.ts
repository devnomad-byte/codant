import type { RefObject } from "react";
import type { Key } from "ink";
import { Composer, MAX_DRAFT_BYTES } from "./composer.js";
import { activeMention, spliceMention } from "./mention.js";
import { encodeFileMention } from "./file-mention-syntax.js";
import { mentionKey } from "./mention-suggestions.js";
import type { MentionSuggestions, MentionTransport } from "./mention-suggestions.js";
import type { VisibleMentionPanel } from "./mention-view.js";

/** Only the original current, actually rendered suggestions can consume ordinary input. */
export function handleMentionInput(
  input: string,
  key: Key,
  visible: VisibleMentionPanel | undefined,
  options: {
    readonly suggestions: MentionSuggestions;
    readonly transport: MentionTransport;
    readonly composerRef: RefObject<Composer>;
    readonly revision: number;
    markEdited(): void;
    addMessage(text: string): void;
  },
): boolean {
  if (key.eventType === "release" || key.ctrl || key.meta || key.shift || key.super || key.hyper)
    return false;
  const panel = options.suggestions.panel,
    composer = options.composerRef.current;
  if (
    visible === undefined ||
    panel === undefined ||
    !options.transport.isCurrent() ||
    visible.owner !== options.transport.owner ||
    panel.owner !== visible.owner ||
    visible.key !== panel.key ||
    visible.revision !== panel.revision ||
    visible.revision !== options.revision ||
    visible.key !== mentionKey(composer.text, composer.cursorUtf16)
  )
    return false;
  if (key.escape) {
    options.suggestions.dismiss();
    return true;
  }
  const selected = visible.selected;
  if (
    visible.items.length === 0 ||
    selected === undefined ||
    visible.sourceIndex !== panel.index ||
    panel.items[selected.index]?.path !== selected.path ||
    panel.items[selected.index]?.kind !== selected.kind
  )
    return false;
  if ((key.pageUp && visible.canPrevious) || (key.pageDown && visible.canNext)) {
    options.suggestions.page(key.pageUp ? -1 : 1, visible.items.length);
    return true;
  }
  if (key.upArrow || key.downArrow) {
    const offset = visible.items.findIndex((item) => item.index === selected.index);
    const next =
      visible.items[
        Math.max(0, Math.min(visible.items.length - 1, offset + (key.upArrow ? -1 : 1)))
      ];
    if (next !== undefined) options.suggestions.select(next.index);
    return true;
  }
  if (!(key.tab || key.return || input === "\n" || input === "\r")) return false;
  const token = activeMention(composer.text, composer.cursorUtf16);
  if (token === undefined) return false;
  const encoded =
    selected.kind === "directory" ? encodeFileMention(selected.path + "/") : undefined;
  const replacement =
    encoded === undefined
      ? spliceMention(composer.text, token, selected.path)
      : {
          text:
            composer.text.slice(0, token.triggerIndex) +
            encoded +
            composer.text.slice(token.endOffset),
          cursor: token.triggerIndex + encoded.length - (encoded.startsWith('@"') ? 1 : 0),
        };
  const changed = new Composer(replacement.text);
  if (changed.byteLength > MAX_DRAFT_BYTES) {
    options.addMessage("补全超过64KiB草稿预算，原草稿保留；请缩短输入。");
    return true;
  }
  changed.setCursorUtf16(replacement.cursor);
  options.composerRef.current = changed;
  options.markEdited();
  return true;
}
