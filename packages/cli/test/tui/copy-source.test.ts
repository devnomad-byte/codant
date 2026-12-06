import { describe, expect, it } from "vitest";
import { appendMessage, applyTuiEvent } from "../../src/tui/messages.js";
import {
  assertCopyText,
  latestCompleteCopy,
  listCopySources,
  selectCopyText,
} from "../../src/tui/copy-source.js";

describe("WIKI-015 original copy sources", () => {
  it("keeps one authoritative full source for each model step, including split search display", () => {
    let messages = applyTuiEvent([], { kind: "assistant-delta", turnId: "turn", text: "before\n" });
    messages = applyTuiEvent(messages, { kind: "search-start", turnId: "turn", query: "source" });
    messages = applyTuiEvent(messages, { kind: "assistant-delta", turnId: "turn", text: "after" });
    messages = applyTuiEvent(messages, {
      kind: "assistant-final",
      turnId: "turn",
      text: "before\nafter!",
    });
    expect(
      listCopySources(messages, "").filter((item) => item.completeness === "complete"),
    ).toMatchObject([{ text: "before\nafter!", kind: "assistant" }]);
    expect(messages.filter((item) => item.kind === "assistant").map((item) => item.text)).toEqual([
      "before\n",
      "after!",
    ]);
    messages = applyTuiEvent(messages, { kind: "assistant-step-start", turnId: "turn" });
    messages = applyTuiEvent(messages, {
      kind: "assistant-final",
      turnId: "turn",
      text: "second step",
    });
    expect(latestCompleteCopy(messages)?.text).toBe("second step");
    expect(
      listCopySources(messages, "")
        .filter((item) => item.completeness === "complete")
        .map((item) => item.text),
    ).toEqual(["before\nafter!", "second step"]);
  });

  it("labels restored previews, tools and draft honestly and never treats them as full answers", () => {
    const messages = appendMessage([], "tool preview", "tool");
    messages.push({
      id: 2,
      kind: "assistant",
      text: "restored",
      at: new Date(0),
      copySource: { text: "restored", completeness: "preview" },
    });
    expect(latestCompleteCopy(messages)).toBeUndefined();
    expect(listCopySources(messages, " draft\n")).toMatchObject([
      { id: "1", completeness: "summary" },
      { id: "2", completeness: "preview" },
      { id: "draft", text: " draft\n", completeness: "fragment" },
    ]);
  });

  it("preserves long lines, Unicode codepoints, CRLF and exact fenced code bytes", () => {
    const text = " ".repeat(50_000) + "😀e\u0301\r\nlast\n";
    expect(selectCopyText(text)).toBe(text);
    expect(selectCopyText(text, { kind: "chars", start: 50_001, end: 50_003 })).toBe("😀e\u0301");
    expect(selectCopyText(text, { kind: "lines", start: 2, end: 2 })).toBe("last\n");
    const markdown = "intro\r\n```ts\r\n  x()\r\n```\r\n~~~~\n```not-close\n  y\n~~~~\n";
    expect(selectCopyText(markdown, { kind: "code", index: 1 })).toBe("  x()\r\n");
    expect(selectCopyText(markdown, { kind: "code", index: 2 })).toBe("```not-close\n  y\n");
  });

  it("rejects invalid or incomplete selections instead of truncating or replacing text", () => {
    for (const text of ["", "x\0y", "\ud800", "x".repeat(16 * 1024 * 1024 + 1)])
      expect(() => assertCopyText(text)).toThrow();
    expect(() => selectCopyText("one", { kind: "chars", start: 0, end: 2 })).toThrow();
    expect(() => selectCopyText("one", { kind: "chars", start: 1, end: 4 })).toThrow();
    expect(() => selectCopyText("one", { kind: "lines", start: 2, end: 2 })).toThrow();
    expect(() => selectCopyText("```\nunclosed", { kind: "code", index: 1 })).toThrow();
    expect(() => selectCopyText("```\n```\n", { kind: "code", index: 1 })).toThrow();
  });
});
