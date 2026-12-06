import { expect, it } from "vitest";
import { historyBodyLines, historyDetailLayout } from "../../src/tui/history-view.js";
import type { HistoryBrowserState } from "../../src/tui/history-browser.js";

it("renders saved search sources separately from the assistant answer", () => {
  const state = {
    mode: "detail",
    catalog: { source: "sessions", data: [], selected: 0, loading: false },
    detail: {
      id: "session-1",
      source: "sessions",
      index: 0,
      scroll: 0,
      loading: false,
      terminal: false,
      pages: [
        {
          cursor: 0,
          done: true,
          progress: { readBytes: 100, totalBytes: 100 },
          attachments: true,
          sourceDetails: true,
          fragments: [
            { kind: "record", lineOffset: 0, role: "assistant", compacted: false, valid: true },
            { kind: "text", lineOffset: 0, field: "content", textOffset: 0, text: "答复 [ref_1]" },
            { kind: "zhipuSource", lineOffset: 0, field: "state", textOffset: 0, text: "observed" },
            {
              kind: "zhipuSource",
              lineOffset: 0,
              batchIndex: 0,
              entryIndex: 0,
              field: "refer",
              textOffset: 0,
              text: "ref_1",
            },
            {
              kind: "zhipuSource",
              lineOffset: 0,
              batchIndex: 0,
              entryIndex: 0,
              field: "link",
              textOffset: 0,
              text: "https://example.invalid/article",
            },
            { kind: "zhipuSourceEnd", lineOffset: 0, valid: true },
          ],
        },
      ],
    },
  } as HistoryBrowserState;
  expect(historyBodyLines(state, 80).join("\n")).toMatchInlineSnapshot(`
    "助手 · 正文
    答复 [ref_1]
    智谱来源 · 保存字段
    来源状态：已收到来源字段
    智谱来源 · 第1批 · 第1条 · 保存字段
    引用标识：ref_1
    链接：https://example.invalid/article
    来源记录为本次请求的观察，不证明已检索或网页内容真实。"
  `);
  const ascii = historyBodyLines(state, 80, true).join("\n");
  expect(ascii).toContain("答复 [ref_1]");
  expect(ascii).toContain("Zhipu source | Batch 1 | Entry 1 | Saved field");
  expect(ascii).toContain("link: https://example.invalid/article");
  expect(ascii.replace("答复 [ref_1]", "")).toMatch(/^[\x20-\x7e\n]*$/u);
});

it("says when an older history service cannot provide source details", () => {
  const state = {
    mode: "detail",
    catalog: { source: "sessions", data: [], selected: 0, loading: false },
    detail: {
      id: "session-1",
      source: "sessions",
      index: 0,
      scroll: 0,
      loading: false,
      terminal: false,
      pages: [{ cursor: 0, done: true, progress: { readBytes: 0, totalBytes: 0 }, fragments: [] }],
    },
  } as HistoryBrowserState;
  expect(historyDetailLayout(state, 80, 12).lines).toContain(
    "当前服务未提供搜索来源详情，不代表原记录没有来源。",
  );
  expect(historyDetailLayout(state, 80, 12, true).lines).toContain(
    "This server cannot display saved search sources.",
  );
});
