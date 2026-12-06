import { createElement } from "react";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { renderToString } from "ink";
import { fitScreenModel, TuiView } from "../../dist/tui/view.js";
import { computeLayout } from "../../dist/tui/layout.js";

const model = {
  cursor: undefined,
  lines: [
    [{ text: "brand", tone: "brand" }],
    [{ text: "user", tone: "user" }],
    [{ text: "success", tone: "toolDone" }],
    [{ text: "failure", tone: "error" }],
  ],
};
if (process.argv[2] === "conversation") {
  const conversation = fitScreenModel({
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: true }),
    cwd: "D:/WorkspaceDefault/codant",
    version: "fixture",
    probe: { status: "ok" },
    ascii: true,
    accent: "#0F766E",
    brandFrame: 0,
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    messages: [
      { id: 1, kind: "user", text: "UserBodyDefault", at: new Date(0) },
      { id: 2, kind: "tool", toolState: "done", text: "SuccessBodyDefault", at: new Date(0) },
      { id: 3, kind: "tool", toolState: "error", text: "ErrorBodyDefault", at: new Date(0) },
    ],
  });
  const text = renderToString(createElement(TuiView, { model: conversation, accent: "#0F766E" }), {
    columns: 80,
  });
  // Use Ink's installed tokenizer to inspect the actual ANSI foreground spans.
  const inkRequire = createRequire(import.meta.resolve("ink"));
  const packagePath = inkRequire.resolve("@alcalzone/ansi-tokenize/package.json");
  const metadata = JSON.parse(readFileSync(packagePath, "utf8"));
  const { tokenize, styledCharsFromTokens } = await import(
    new URL(metadata.exports["."].import, pathToFileURL(packagePath))
  );
  const styled = Array.from(styledCharsFromTokens(tokenize(text)), (char) => ({
    value: char.value,
    codes: char.styles.map((s) => s.code),
  }));
  process.stdout.write(JSON.stringify({ text, styled }));
} else {
  process.stdout.write(
    JSON.stringify(
      renderToString(createElement(TuiView, { model, accent: "#0F766E" }), { columns: 40 }),
    ),
  );
}
