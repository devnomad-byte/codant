import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";

import type { MemoryCatalogResponse } from "@codant/api/protocol";
import {
  MemoryBrowser,
  type MemoryForgetFrame,
  type MemoryTransport,
} from "../../src/tui/memory-browser.js";
import { memoryForgetLayout } from "../../src/tui/memory-view.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

// Actual browser and Ink projection. Catalog and delete ownership are RAM ports;
// no real memory, filesystem, native process, clipboard, or network is used.
afterEach(() => vi.unstubAllEnvs());

type Card = MemoryCatalogResponse["data"][number];

function card(overrides: Partial<Card> = {}): Card {
  return {
    id: "mem-original",
    scope: "user",
    type: "feedback",
    topic: "fixture",
    title: "测试偏好",
    importance: 8,
    strength: 3,
    created: "2026-11-06",
    modified: "2026-11-06",
    manual: true,
    originSession: "chat-example",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(rows: Card[] = [card()]) {
  let generation = 0;
  let connected = true;
  const remove = vi.fn<(id: string) => Promise<boolean>>(async () => true);
  const transport: MemoryTransport = {
    catalog: async () => ({ data: [...rows], currentScope: "project-fixture", nextCursor: "next" }),
    read: async () => {
      throw new Error("Unexpected RAM memory read");
    },
    captureDeleteOwner: () => {
      const captured = generation;
      return { current: () => connected && captured === generation, remove };
    },
  };
  const browser = new MemoryBrowser(transport, () => {});
  browser.showCatalog();
  return {
    browser,
    remove,
    disconnect: () => {
      connected = false;
      generation += 1;
    },
  };
}

function screen(browser: MemoryBrowser, columns = 80, rows = 24, ascii = false): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: true }),
    ascii,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: true,
    memory: browser.state,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
}

function rendered(browser: MemoryBrowser, columns = 80, rows = 24, ascii = false) {
  const model = fitScreenModel(screen(browser, columns, rows, ascii));
  const text = renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
  return { model, text };
}

function requiredFrame(frame: MemoryForgetFrame | undefined): MemoryForgetFrame {
  if (!frame) throw new Error("Expected a visible RAM confirmation frame");
  return frame;
}

it.each([
  [true, "Deletion confirmed. Refresh before deleting again."],
  [false, "Deletion unconfirmed. Refresh to check before retrying."],
] as const)(
  "keeps ASCII deletion gated by the rendered review and original ID (ack=%s)",
  async (ok, notice) => {
    const id = "mem-卡\u202e";
    const { browser, remove } = fixture([card({ id })]);
    remove.mockResolvedValueOnce(ok);
    await browser.load("all");
    expect(browser.beginForget(id)).toBe(true);
    const first = rendered(browser, 100, 24, true);
    expect(first.text).toContain('ID (escaped): "mem-\\u5361\\u202e"');
    expect(first.text).toContain('Title (escaped): "\\u6d4b\\u8bd5\\u504f\\u597d"');
    expect(first.text).not.toContain("y=delete");
    const review = requiredFrame(first.model.memoryForgetFrame);
    expect(review.layoutKey).toContain(":ascii");
    await browser.confirmForget(review.token, review);
    expect(remove).not.toHaveBeenCalled();

    browser.ackForgetFrame(review);
    expect(rendered(browser, 100, 24, false).model.memoryForgetFrame?.canDelete).toBe(false);
    const actual = rendered(browser, 100, 24, true);
    expect(actual.text).toContain("Up/Dn | Esc | y=delete");
    const ready = requiredFrame(actual.model.memoryForgetFrame);
    await browser.confirmForget(ready.token, ready);
    expect(remove).not.toHaveBeenCalled();
    browser.ackForgetFrame(ready);
    await browser.confirmForget(ready.token, ready);
    expect(remove).toHaveBeenCalledExactlyOnceWith(id);
    expect(rendered(browser, 100, 24, true).text).toContain(notice);
    expect(browser.state.catalog.data.map((row) => row.id)).toEqual(ok ? [] : [id]);
  },
);

it("requires the actual confirmation frame acknowledgement and sends the original ID once", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const { browser, remove } = fixture();
  const receipt = deferred<boolean>();
  remove.mockImplementation(() => receipt.promise);
  await browser.load("all");
  expect(browser.beginForget("mem-original")).toBe(true);

  const unrendered = memoryForgetLayout(browser.state, 79, 19, 24);
  if (!unrendered) throw new Error("Missing unrendered RAM layout");
  await browser.confirmForget(unrendered.frame.token, unrendered.frame);
  expect(remove).not.toHaveBeenCalled();
  const first = rendered(browser);
  const initial = requiredFrame(first.model.memoryForgetFrame);
  expect(initial.canDelete).toBe(false);
  expect(first.text.split("\n").slice(0, 6)).toEqual([
    "删除所选记忆？",
    'ID：转义:"mem-original"',
    '范围：转义:"user"',
    '标题：转义:"测试偏好"',
    '来源：转义:"chat-example"',
    "删除后无法从此处撤销。",
  ]);
  await browser.confirmForget(initial.token, initial);
  expect(remove).not.toHaveBeenCalled();

  browser.ackForgetFrame(initial);
  const ready = requiredFrame(rendered(browser).model.memoryForgetFrame);
  expect(ready.canDelete).toBe(true);
  // A newly computed frame is not an acknowledged rendered frame yet.
  await browser.confirmForget(ready.token, ready);
  expect(remove).not.toHaveBeenCalled();
  browser.ackForgetFrame(ready);
  const pending = browser.confirmForget(ready.token, ready);
  try {
    await browser.confirmForget(ready.token, ready);
    expect(browser.state.deleting).toBe(true);
    expect(remove).toHaveBeenCalledExactlyOnceWith("mem-original");
  } finally {
    receipt.resolve(true);
    await pending;
  }
  expect(browser.state.deleting).toBe(false);
  expect(browser.state.catalog.data).toHaveLength(0);
  expect(browser.state.catalog.notice).toBe(
    '记忆 转义:"mem-original" 已确认删除；再次删除请先刷新目录',
  );
});

it("requires contiguous frames and preserves long escaped target fields in the review", async () => {
  const id = `legacy-${"x".repeat(72)}\tZ\u202e`;
  const scope = `v2-workspace-${"a".repeat(64)}`;
  const originSession = `session-${"s".repeat(45)}\nend`;
  const { browser, remove } = fixture([card({ id, scope, originSession })]);
  await browser.load("all");
  expect(browser.beginForget(id)).toBe(true);
  let frame = requiredFrame(rendered(browser, 24, 10).model.memoryForgetFrame);
  expect(frame.total).toBeGreaterThan(frame.end);
  await browser.confirmForget(frame.token, frame);
  expect(remove).not.toHaveBeenCalled();
  browser.ackForgetFrame(frame);

  const skipped: MemoryForgetFrame = {
    ...frame,
    start: frame.end + 1,
    end: Math.min(frame.total, frame.end + 2),
    canDelete: true,
  };
  browser.ackForgetFrame(skipped);
  expect(browser.state.confirmation?.seenThrough).toBe(frame.end);
  await browser.confirmForget(skipped.token, skipped);
  expect(remove).not.toHaveBeenCalled();

  const seen = new Map<number, string>();
  let done = false;
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const layout = memoryForgetLayout(browser.state, 23, 5, 10);
    if (!layout) throw new Error("Missing RAM review layout");
    frame = requiredFrame(rendered(browser, 24, 10).model.memoryForgetFrame);
    expect(frame).toEqual(layout.frame);
    layout.lines.forEach((line, index) => seen.set(frame.start + index, line));
    browser.ackForgetFrame(frame);
    if (frame.end === frame.total) {
      done = true;
      break;
    }
    browser.scrollForget(frame, frame.end - frame.start);
  }
  expect(done).toBe(true);
  expect(seen.size).toBe(frame.total);
  const complete = Array.from({ length: frame.total }, (_, index) => seen.get(index) ?? "").join(
    "",
  );
  expect(complete).toContain(`ID：转义:"legacy-${"x".repeat(72)}\\tZ\\u202e"`);
  expect(complete).toContain(`范围：转义:"${scope}"`);
  expect(complete).toContain(`来源：转义:"session-${"s".repeat(45)}\\nend"`);
  expect(complete).not.toMatch(/[\t\r\n\u202e]/u);
  const ready = requiredFrame(rendered(browser, 24, 10).model.memoryForgetFrame);
  expect(ready.canDelete).toBe(true);
  browser.ackForgetFrame(ready);
  await browser.confirmForget(ready.token, ready);
  expect(remove).toHaveBeenCalledExactlyOnceWith(id);
});

it("distinguishes invisible characters from literal escapes and recovers each original ID", async () => {
  const invisibleId = "mem-\u202e\u200d\u0301😀\u2028";
  const literalId = "mem-\\u202e\\u200d\\u0301\\ud83d\\ude00\\u2028";
  const { browser, remove } = fixture([card({ id: invisibleId }), card({ id: literalId })]);
  await browser.load("all");

  const reviewId = (id: string): string => {
    expect(browser.beginForget(id)).toBe(true);
    const layout = memoryForgetLayout(browser.state, 256, 24, 30);
    const line = layout?.lines.find((value) => value.startsWith("ID：转义:"));
    if (line === undefined) throw new Error("Missing full escaped ID in confirmation");
    return line.slice("ID：转义:".length);
  };
  const invisibleReview = reviewId(invisibleId);
  expect(invisibleReview).not.toMatch(/[\u202e\u200d\u0301\u2028😀]/u);
  expect(JSON.parse(invisibleReview)).toBe(invisibleId);

  const finishReview = async (serializedId: string): Promise<void> => {
    const first = requiredFrame(rendered(browser).model.memoryForgetFrame);
    browser.ackForgetFrame(first);
    const ready = requiredFrame(rendered(browser).model.memoryForgetFrame);
    expect(ready.canDelete).toBe(true);
    browser.ackForgetFrame(ready);
    await browser.confirmForget(ready.token, ready);
    expect(browser.state.catalog.notice).toBe(
      `记忆 转义:${serializedId} 已确认删除；再次删除请先刷新目录`,
    );
  };
  await finishReview(invisibleReview);
  await browser.load("all");
  const literalReview = reviewId(literalId);
  expect(invisibleReview).not.toBe(literalReview);
  expect(JSON.parse(literalReview)).toBe(literalId);
  await finishReview(literalReview);
  expect(remove.mock.calls).toEqual([[invisibleId], [literalId]]);
});

it.each([
  { order: "catalog before receipt", catalogFirst: true, ok: true },
  { order: "receipt before catalog", catalogFirst: false, ok: false },
])("retires an in-flight catalog after deletion: $order", async ({ catalogFirst, ok }) => {
  const receipt = deferred<boolean>();
  const page = deferred<MemoryCatalogResponse>();
  const remove = vi.fn<(id: string) => Promise<boolean>>(() => receipt.promise);
  const report = vi.fn<(message: string) => void>();
  const nextCard = card({ id: "mem-next", title: "另一条记忆" });
  let requests = 0;
  const transport: MemoryTransport = {
    catalog: async () => {
      requests += 1;
      if (requests === 1)
        return { data: [card()], currentScope: "project-fixture", nextCursor: "next" };
      if (requests === 2) return page.promise;
      return { data: [nextCard], currentScope: "project-fixture" };
    },
    read: async () => {
      throw new Error("Unexpected RAM memory read");
    },
    captureDeleteOwner: () => ({ current: () => true, remove }),
  };
  const browser = new MemoryBrowser(transport, () => {}, report);
  browser.showCatalog();
  await browser.load("all");
  expect(browser.beginForget("mem-original")).toBe(true);
  const first = requiredFrame(rendered(browser).model.memoryForgetFrame);
  browser.ackForgetFrame(first);
  const ready = requiredFrame(rendered(browser).model.memoryForgetFrame);
  expect(ready.canDelete).toBe(true);
  browser.ackForgetFrame(ready);
  const deletion = browser.confirmForget(ready.token, ready);
  expect(remove).toHaveBeenCalledExactlyOnceWith("mem-original");

  const navigation = browser.load("all", 1);
  const newerPage: MemoryCatalogResponse = { data: [nextCard], currentScope: "project-fixture" };
  if (catalogFirst) {
    page.resolve(newerPage);
    await navigation;
    expect(browser.state.deleting).toBe(true);
    receipt.resolve(ok);
    await deletion;
  } else {
    receipt.resolve(ok);
    await deletion;
    page.resolve(newerPage);
    await navigation;
  }

  expect(report).toHaveBeenCalledExactlyOnceWith(
    ok
      ? '记忆 转义:"mem-original" 已确认删除；再次删除请先刷新目录'
      : '记忆 转义:"mem-original" 删除结果未确认，请先刷新核实，再决定是否重试',
  );
  expect(browser.state.catalog.data.map((value) => value.id)).toEqual(["mem-next"]);
  expect(browser.beginForget("mem-next")).toBe(false);
  expect(remove).toHaveBeenCalledTimes(1);
  await browser.load("all");
  expect(browser.beginForget("mem-next")).toBe(true);
  browser.dismissForget();
});

it("retains the exact pending and settled delete notice after disconnect and close", async () => {
  for (const ok of [true, false]) {
    const id = "mem-\\u202e-\u202e";
    const { browser, remove, disconnect } = fixture([card({ id })]);
    const receipt = deferred<boolean>();
    remove.mockImplementation(() => receipt.promise);
    expect(browser.forgetExitNotice()).toBeUndefined();
    await browser.load("all");
    expect(browser.beginForget(id)).toBe(true);
    const preview = memoryForgetLayout(browser.state, 256, 24, 30);
    const label = preview?.lines.find((line) => line.startsWith("ID："))?.slice("ID：".length);
    if (label === undefined) throw new Error("Missing escaped ID in confirmation");
    expect(label.startsWith("转义:")).toBe(true);
    expect(JSON.parse(label.slice("转义:".length))).toBe(id);
    expect(browser.forgetExitNotice()).toBeUndefined();

    const first = requiredFrame(rendered(browser).model.memoryForgetFrame);
    browser.ackForgetFrame(first);
    const ready = requiredFrame(rendered(browser).model.memoryForgetFrame);
    expect(ready.canDelete).toBe(true);
    browser.ackForgetFrame(ready);
    const deletion = browser.confirmForget(ready.token, ready);
    const pendingNotice = `记忆 ${label}：退出时删除结果未确认，请重新打开 /memory 刷新核实，勿盲目重试。`;
    try {
      expect(remove).toHaveBeenCalledExactlyOnceWith(id);
      expect(browser.forgetExitNotice()).toBe(pendingNotice);
      disconnect();
      browser.cancel(true);
      expect(browser.forgetExitNotice()).toBe(pendingNotice);
      browser.cancel();
      expect(browser.forgetExitNotice()).toBe(pendingNotice);
    } finally {
      receipt.resolve(ok);
      await deletion;
    }
    expect(browser.forgetExitNotice()).toBe(
      ok
        ? `记忆 ${label} 已确认删除。`
        : `记忆 ${label} 删除结果未确认，请重新打开 /memory 刷新核实，勿盲目重试。`,
    );
    expect(remove).toHaveBeenCalledTimes(1);
  }
});

it("invalidates dismissed, moved, reloaded, disconnected, and resized confirmations", async () => {
  const { browser, remove, disconnect } = fixture([
    card(),
    card({ id: "mem-second", scope: "project" }),
  ]);
  await browser.load("all");

  expect(browser.beginForget("mem-original")).toBe(true);
  let stale = requiredFrame(rendered(browser).model.memoryForgetFrame);
  browser.ackForgetFrame(stale);
  browser.dismissForget();
  await browser.confirmForget(stale.token, stale);
  expect(remove).not.toHaveBeenCalled();

  expect(browser.beginForget("mem-original")).toBe(true);
  stale = requiredFrame(rendered(browser).model.memoryForgetFrame);
  browser.ackForgetFrame(stale);
  browser.move(1);
  await browser.confirmForget(stale.token, stale);
  expect(remove).not.toHaveBeenCalled();
  browser.move(-1);

  expect(browser.beginForget("mem-original")).toBe(true);
  stale = requiredFrame(rendered(browser).model.memoryForgetFrame);
  browser.ackForgetFrame(stale);
  await browser.load("all", 1);
  await browser.confirmForget(stale.token, stale);
  expect(remove).not.toHaveBeenCalled();

  expect(browser.beginForget("mem-original")).toBe(true);
  const first = requiredFrame(rendered(browser).model.memoryForgetFrame);
  browser.ackForgetFrame(first);
  const ready = requiredFrame(rendered(browser).model.memoryForgetFrame);
  expect(ready.canDelete).toBe(true);
  browser.ackForgetFrame(ready);
  const resized = requiredFrame(rendered(browser, 24, 10).model.memoryForgetFrame);
  browser.ackForgetFrame(resized);
  await browser.confirmForget(ready.token, ready);
  expect(remove).not.toHaveBeenCalled();
  expect(rendered(browser, 23, 9).model.memoryForgetFrame).toBeUndefined();

  disconnect();
  await browser.confirmForget(resized.token, resized);
  expect(remove).not.toHaveBeenCalled();
  expect(browser.state.confirmation).toBeUndefined();
});
