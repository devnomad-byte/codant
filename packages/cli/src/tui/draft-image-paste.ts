import type { Composer, InsertResult } from "./composer.js";
import type { ImageDraft } from "./image-draft.js";
import { startsLocalCommand } from "./root-local-commands.js";

function localImagePath(text: string): string | undefined {
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(text) || startsLocalCommand(text)) return undefined;
  const path = /^(["'])(.+)\1$/u.exec(text)?.[2] ?? text;
  if (!/\.(?:png|jpe?g|gif|webp)$/iu.test(path)) return undefined;
  if (process.platform === "win32")
    return /^[a-z]:[\\/][^<>:"|?*]+$/iu.test(path) ? path : undefined;
  return path.startsWith("/") && !path.startsWith("//") ? path : undefined;
}

/** Normal bracketed paste keeps its text until the existing image owner can admit a file. */
export function pasteTaskText(
  text: string,
  options: {
    workspace: string;
    editor: { current: Composer };
    revision: { current: number };
    images: Pick<ImageDraft, "pastedPath">;
    insert: (edit: () => InsertResult) => void;
    allowsAttachment: () => boolean;
  },
): void {
  const { workspace, editor, revision, images, insert, allowsAttachment } = options;
  const composer = editor.current;
  const original = composer.text;
  const path =
    allowsAttachment() && !original.trimStart().startsWith("/") ? localImagePath(text) : undefined;
  if (path === undefined) {
    insert(() => composer.insert(text));
    return;
  }
  const originalCursor = composer.cursor;
  let result: InsertResult | undefined;
  insert(() => (result = composer.insert(text)));
  if (result !== "ok") return;
  const pastedRevision = revision.current;
  const pastedText = composer.text;
  const pastedCursor = composer.cursor;
  images.pastedPath(workspace, path, {
    current: () =>
      allowsAttachment() &&
      editor.current === composer &&
      revision.current === pastedRevision &&
      composer.text === pastedText &&
      composer.cursor === pastedCursor,
    replaceText: () => {
      insert(() => {
        composer.clear();
        const restored = composer.insert(original);
        composer.setCursor(originalCursor);
        return restored;
      });
    },
  });
}
