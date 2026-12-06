import { describe, expect, it } from "vitest";

import { Composer, MAX_DRAFT_BYTES, splitGraphemes } from "../../src/tui/composer.js";

describe("Composer grapheme editing", () => {
  it("splits CJK, emoji ZWJ and combining marks into single clusters", () => {
    expect(splitGraphemes("你好")).toHaveLength(2);
    expect(splitGraphemes("👨‍👩‍👧")).toHaveLength(1);
    expect(splitGraphemes("e\u0301")).toHaveLength(1);
  });

  it("inserts and deletes by grapheme, not code unit", () => {
    const composer = new Composer();
    composer.insert("你好");
    expect(composer.text).toBe("你好");
    composer.backspace();
    expect(composer.text).toBe("你");
    composer.insert("👨‍👩‍👧");
    expect(composer.cursor).toBe(2);
    composer.moveLeft();
    expect(composer.cursor).toBe(1);
    composer.deleteForward();
    expect(composer.text).toBe("你");
  });

  it("normalizes CRLF and CR to LF on insert and paste", () => {
    const composer = new Composer();
    composer.insert("a\r\nb\rc");
    expect(composer.text).toBe("a\nb\nc");
  });

  it("tab inserts spaces to the next 4-column stop", () => {
    const composer = new Composer();
    composer.insertTab(78);
    expect(composer.text).toBe("    ");
    composer.insert("ab");
    composer.insertTab(78);
    expect(composer.text).toBe("    ab  ");
  });

  it("rejects insertions beyond the 64 KiB budget without truncating", () => {
    const composer = new Composer();
    expect(composer.insert("x".repeat(MAX_DRAFT_BYTES + 1))).toBe("limit");
    expect(composer.text).toBe("");
    expect(composer.byteLength).toBe(0);
  });

  it("wraps wide CJK clusters into soft visual lines with correct widths", () => {
    const composer = new Composer();
    composer.insert("你好世界朋友"); // 6 clusters × 2 columns = 12 columns
    const lines = composer.visualLines(10);
    expect(lines.map((line) => line.columns)).toEqual([10, 2]);
    expect(lines[0].hardBreak).toBe(false);
    expect(lines[1].hardBreak).toBe(false);
  });

  it("tracks hard line breaks separately from soft wraps", () => {
    const composer = new Composer("ab\ncd");
    const lines = composer.visualLines(78);
    expect(lines).toHaveLength(2);
    expect(lines[0].hardBreak).toBe(true);
    expect(lines[1].startIndex).toBe(3);
  });

  it("maps the cursor across soft wraps and hard breaks", () => {
    const composer = new Composer("你好世界朋友");
    composer.moveLeft();
    expect(composer.cursorVisual(10)).toEqual({ row: 1, column: 0 });
    composer.moveLeft();
    expect(composer.cursorVisual(10)).toEqual({ row: 0, column: 8 });
  });

  it("moves up and down by visual row while keeping the column", () => {
    const composer = new Composer("abcdefghij\n1234567890\nABCDEFGHIJ");
    composer.moveEnd();
    expect(composer.cursorVisual(78).row).toBe(2);
    composer.moveUp(78);
    expect(composer.cursorVisual(78).row).toBe(1);
    composer.moveUp(78);
    expect(composer.cursorVisual(78).row).toBe(0);
    composer.moveUp(78);
    expect(composer.cursor).toBe(0);
    composer.moveDown(78);
    expect(composer.cursorVisual(78).row).toBe(1);
  });

  it("home and end act on the current visual line", () => {
    const composer = new Composer("hello world");
    composer.moveEnd(78);
    expect(composer.cursor).toBe(11);
    composer.moveHome(78);
    expect(composer.cursor).toBe(0);
    const tail = new Composer("first\nsecond");
    tail.moveEnd(78);
    tail.moveHome(78);
    expect(tail.text.slice(tail.cursor)).toBe("second");
  });

  it("soft-wrapped home moves to the start of the wrapped row", () => {
    const composer = new Composer("aaaabbbbcccc");
    composer.moveEnd(8); // two visual rows of 4
    expect(composer.cursorVisual(8)).toEqual({ row: 1, column: 4 });
    composer.moveHome(8);
    expect(composer.cursorVisual(8)).toEqual({ row: 1, column: 0 });
  });

  it("delete removes the cluster after the cursor", () => {
    const composer = new Composer("ab");
    composer.moveLeft();
    composer.deleteForward();
    expect(composer.text).toBe("a");
  });

  it("merges a combining mark inserted as a separate event (R05)", () => {
    const composer = new Composer();
    composer.insert("e");
    composer.insert("́");
    expect(splitGraphemes(composer.text)).toHaveLength(1);
    expect(composer.cursor).toBe(1);
    composer.backspace();
    expect(composer.text).toBe("");
  });

  it("assembles ZWJ emoji families across separate inserts (R05)", () => {
    const composer = new Composer();
    composer.insert("👨");
    composer.insert("‍");
    composer.insert("👩");
    expect(splitGraphemes(composer.text)).toHaveLength(1);
  });

  it("cluster results are independent of event chunking (V06)", () => {
    const chunked = new Composer();
    chunked.insert("👨");
    chunked.insert("‍👩");
    expect(splitGraphemes(chunked.text)).toHaveLength(1);
    expect(chunked.cursor).toBe(1);
    const whole = new Composer();
    whole.insert("👨‍👩");
    expect(whole.text).toBe(chunked.text);
    expect(whole.cursor).toBe(chunked.cursor);
    chunked.backspace();
    expect(chunked.text).toBe("");
  });

  it("newline and tab at the byte limit are rejected without throwing (R05)", () => {
    const composer = new Composer();
    expect(composer.insert("x".repeat(MAX_DRAFT_BYTES))).toBe("ok");
    expect(composer.newline()).toBe("limit");
    expect(composer.insertTab(78)).toBe("limit");
    expect(composer.text).toBe("x".repeat(MAX_DRAFT_BYTES));
    expect(composer.text.includes("\n")).toBe(false);
  });
});

describe("Composer.clear (DDD10 提交后清空)", () => {
  it("clears text, cursor, and byte budget; insert works after clear", () => {
    const composer = new Composer("你好世界");
    composer.clear();
    expect(composer.isEmpty).toBe(true);
    expect(composer.cursorVisual(80)).toEqual({ row: 0, column: 0 });
    expect(composer.byteLength).toBe(0);
    // 清空后可继续输入（预算回收）
    expect(composer.insert("新稿")).toBe("ok");
    expect(composer.isEmpty).toBe(false);
  });
});
