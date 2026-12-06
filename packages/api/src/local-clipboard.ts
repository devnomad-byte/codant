import { TextClipboard, type ClipboardCopyResult } from "@codant/core/clipboard";
import type { Writable } from "node:stream";

/** Explicit host interaction only; never exposed through daemon RPC or to model tools. */
export class LocalClipboard {
  readonly #clipboard = new TextClipboard();
  copy(
    text: string,
    options: { signal?: AbortSignal; terminal?: Writable & { readonly isTTY?: boolean } } = {},
  ): Promise<ClipboardCopyResult> {
    return this.#clipboard.copy(text, options);
  }
  close(): Promise<void> {
    return this.#clipboard.close();
  }
}
