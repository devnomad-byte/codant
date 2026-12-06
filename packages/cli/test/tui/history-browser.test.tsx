// Four original history contracts; real browser and async Ink, transport explicitly RAM.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import type { SessionCatalogResponse } from "@codant/api/protocol";
import type { SessionHistoryBrowseResponse } from "@codant/api/history-attachment-protocol";
import type * as Ink from "ink";
import type * as React from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type {
  HistoryBrowser as Browser,
  HistoryReader,
  HistoryTransport,
  withEnglishHistoryMessage as WithEnglishHistoryMessage,
} from "../../src/tui/history-browser.js";
import type { TuiNotSentError as NotSentError } from "../../src/tui/connection-frame.js";
import type * as HistoryView from "../../src/tui/history-view.js";
import type * as View from "../../src/tui/view.js";
import type * as Layout from "../../src/tui/layout.js";
import type * as Composition from "../../src/tui/composer.js";

const audit = vi.hoisted(() => ({
  terminalFallbacks: 0,
  terminalReplacements: 0,
  deniedImports: 0,
  rootImports: 0,
  bootstrapImports: 0,
  rawModeRequests: 0,
  embeddedWasmLoads: 0,
}));
vi.mock("../../src/tui/root.js", () => {
  audit.rootImports++;
  throw new Error("History fixture forbids Root");
});
vi.mock("../../src/tui/daemon-bootstrap.js", () => {
  audit.bootstrapImports++;
  throw new Error("History fixture forbids daemon bootstrap");
});

let HistoryBrowser: typeof Browser;
let withEnglishHistoryMessage: typeof WithEnglishHistoryMessage;
let TuiNotSentError: typeof NotSentError;
let historyBodyLines: typeof HistoryView.historyBodyLines;
let historyCatalogLines: typeof HistoryView.historyCatalogLines;
let historyDetailLayout: typeof HistoryView.historyDetailLayout;
let fitScreenModel: typeof View.fitScreenModel;
let TuiView: typeof View.TuiView;
let draftTextWidth: typeof View.draftTextWidth;
let computeLayout: typeof Layout.computeLayout;
let Composer: typeof Composition.Composer;
let createElement: typeof React.createElement;
let render: typeof Ink.render;
let renderToString: typeof Ink.renderToString;
let hooks: ReturnType<typeof registerHooks> | undefined;
const previousDev = process.env.DEV;
const auditKey = Symbol.for("codant.ddd11.history-browser");
const previousAudit = Object.getOwnPropertyDescriptor(globalThis, auditKey);
function restore(): void {
  try {
    hooks?.deregister();
    hooks = undefined;
  } finally {
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousAudit) Object.defineProperty(globalThis, auditKey, previousAudit);
    else Reflect.deleteProperty(globalThis, auditKey);
    vi.unstubAllGlobals();
    vi.doUnmock("../../src/tui/root.js");
    vi.doUnmock("../../src/tui/daemon-bootstrap.js");
  }
}
beforeAll(async () => {
  try {
    process.env.DEV = "false";
    let embeddedWasm: string | undefined;
    vi.stubGlobal("fetch", async (input: unknown) => {
      if (typeof input === "string" && input === embeddedWasm) {
        audit.embeddedWasmLoads++;
        const bytes = Uint8Array.from(Buffer.from(input.slice(input.indexOf(",") + 1), "base64"));
        return new Response(bytes);
      }
      audit.deniedImports++;
      throw new Error("History render fixture forbids network");
    });
    Object.defineProperty(globalThis, auditKey, { value: audit, configurable: true });
    // Resolve installed metadata only, following actual dependencies, without loading probes.
    const roots = new Set<string>();
    const managed = new URL("../../../../node_modules/", import.meta.url).href;
    const queue = ["react", "ink", "string-width"].map((name) => ({
      name,
      from: new URL("../../package.json", import.meta.url),
    }));
    for (const { name, from } of queue) {
      const require = createRequire(from);
      let manifest: string | undefined;
      for (const parent of require.resolve.paths(name) ?? []) {
        try {
          manifest = realpathSync(join(parent, name, "package.json"));
          break;
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
      }
      assert.ok(manifest, "Installed renderer dependency missing: " + name);
      const root = new URL("./", pathToFileURL(manifest)).href;
      assert.ok(root.startsWith(managed), "Renderer dependency outside repository: " + root);
      if (roots.has(root)) continue;
      roots.add(root);
      assert.ok(roots.size <= 64, "Unexpected renderer dependency graph");
      const meta = JSON.parse(readFileSync(manifest, "utf8")) as {
        name: string;
        version: string;
        dependencies?: Record<string, string>;
      };
      if (name === "yoga-layout") {
        const binary = readFileSync(new URL("dist/binaries/yoga-wasm-base64-esm.js", root), "utf8");
        embeddedWasm = /H="(data:application\/octet-stream;base64,[^"]+)"/u.exec(binary)?.[1];
        assert.ok(embeddedWasm, "Installed Yoga embedded WASM missing");
      }
      const pin = (
        { react: "19.3.0", ink: "7.1.1", "string-width": "8.2.2" } as Record<string, string>
      )[name];
      if (pin) assert.equal(meta.version, pin);
      for (const dependency of Object.keys(meta.dependencies ?? {}))
        queue.push({ name: dependency, from: pathToFileURL(manifest) });
    }
    const denialUrl = "codant:history-browser-terminal-size-denial";
    const forbidden = new Set([
      "child_process",
      "node:child_process",
      "sqlite",
      "node:sqlite",
      "koffi",
      "net",
      "node:net",
      "tls",
      "node:tls",
      "http",
      "node:http",
      "https",
      "node:https",
    ]);
    hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? "";
        if ([...roots].some((root) => parent.startsWith(root))) {
          if (forbidden.has(specifier)) {
            audit.deniedImports++;
            throw new Error("Forbidden renderer import: " + specifier);
          }
          if (specifier === "terminal-size") {
            audit.terminalReplacements++;
            return { url: denialUrl, shortCircuit: true };
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === denialUrl)
          return {
            format: "module",
            shortCircuit: true,
            source:
              'export default function () { globalThis[Symbol.for("codant.ddd11.history-browser")].terminalFallbacks++; throw new Error("Terminal-size fallback forbidden"); }',
          };
        return nextLoad(url, context);
      },
    });
    ({ HistoryBrowser, withEnglishHistoryMessage } =
      await import("../../src/tui/history-browser.js"));
    ({ TuiNotSentError } = await import("../../src/tui/connection-frame.js"));
    ({ historyBodyLines, historyCatalogLines, historyDetailLayout } =
      await import("../../src/tui/history-view.js"));
    ({ fitScreenModel, TuiView, draftTextWidth } = await import("../../src/tui/view.js"));
    ({ computeLayout } = await import("../../src/tui/layout.js"));
    ({ Composer } = await import("../../src/tui/composer.js"));
    ({ createElement } = await import("react"));
    ({ render, renderToString } = await import("ink"));
  } catch (error) {
    restore();
    throw error;
  }
});
afterAll(restore);

async function withBrowser(
  api: HistoryTransport,
  run: (browser: Browser) => Promise<void>,
): Promise<void> {
  const browser = new HistoryBrowser(api, () => {});
  let failure: { reason: unknown } | undefined;
  try {
    await run(browser);
  } catch (reason) {
    failure = { reason };
    throw reason;
  } finally {
    try {
      const status = await browser.dispose();
      if (status.failures.length)
        throw new AggregateError(status.failures, "History cleanup failed");
    } catch (reason) {
      if (failure)
        throw new AggregateError([failure.reason, reason], "History browser cleanup failed", {
          cause: failure.reason,
        });
      throw reason;
    }
  }
}
const row = (id: string): SessionCatalogResponse["data"][number] => ({
  id,
  messages: -1,
  size: 100,
  updatedAt: 1700000000,
});
const page = (cursor: number, done = false): SessionHistoryBrowseResponse => ({
  cursor,
  ...(done ? {} : { nextCursor: cursor + 1 }),
  done,
  progress: { readBytes: cursor + 1, totalBytes: 100 },
  fragments: [
    {
      kind: "text",
      lineOffset: 0,
      field: "content",
      textOffset: cursor * 4,
      text: "正文🙂",
      role: "assistant",
    },
  ],
});
function gate() {
  let resolve: ((value: SessionCatalogResponse) => void) | undefined;
  const promise = new Promise<SessionCatalogResponse>((done) => {
    resolve = done;
  });
  assert.ok(resolve);
  return { promise, resolve };
}
function transport() {
  const calls: unknown[][] = [];
  const api: HistoryTransport & HistoryReader = {
    identity: {},
    current: () => true,
    capture: () => api,
    async catalog(params) {
      calls.push(["catalog", params]);
      return {
        data: [row("old")],
        nextCursor: { source: "sessions", id: "old", mtimeMs: 1700000000000.25 },
      };
    },
    async open(id, source) {
      calls.push(["open", id, source]);
      return { handle: "h" + calls.length, id, source, size: 100, capturedAt: 1700000000 };
    },
    async read(handle, cursor) {
      calls.push(["read", handle, cursor]);
      return page(cursor);
    },
    async close(handle) {
      calls.push(["close", handle]);
      return { ok: true };
    },
  };
  return { api, calls };
}
it("catalog pending reply cannot move the directory bookmark behind detail", async () => {
  const { api, calls } = transport();
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    const before = historyCatalogLines(browser.state, 80, 15);
    const waiting = gate();
    api.catalog = async () => waiting.promise;
    const loading = browser.loadCatalog("older");
    let detail: Browser["state"]["detail"];
    try {
      const during = historyCatalogLines(browser.state, 80, 15);
      assert.deepEqual(during.selection, before.selection);
      assert.equal(during.lines.length, before.lines.length);
      await browser.viewSelected();
      assert.ok(browser.state.detail);
      browser.scroll(1, 20, 5);
      detail = browser.state.detail;
    } finally {
      waiting.resolve({
        data: [row("another")],
        previousCursor: { source: "sessions", id: "another", mtimeMs: 1 },
      });
      await loading;
    }
    browser.showCatalog();
    assert.ok(browser.selected);
    assert.equal(browser.selected.id, "old");
    assert.equal(browser.state.catalog.source, "sessions");
    await browser.viewSelected();
    assert.ok(browser.state.detail);
    assert.equal(browser.state.detail, detail);
    assert.equal(calls.filter((call) => call[0] === "open").length, 1);
  });
});
it("retry targets only the failed cursor and never advances successful or EOF pages", async () => {
  const { api, calls } = transport();
  let fail = true;
  api.read = async (handle, cursor) => {
    calls.push(["read", handle, cursor]);
    if (cursor === 1 && fail) throw new Error("读取失败（EACCES），可重试。");
    return page(cursor, cursor === 1);
  };
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    await browser.viewSelected();
    assert.ok(browser.state.detail);
    await browser.retry();
    assert.equal(calls.filter((call) => call[0] === "read").length, 1);
    const first = browser.state.detail.pages[0];
    await browser.page(1, 100, 2);
    assert.equal(browser.state.detail.pages[0], first);
    assert.match(browser.state.detail.error ?? "", /EACCES/u);
    fail = false;
    await browser.retry();
    assert.equal(browser.state.detail.pages.length, 2);
    assert.deepEqual(
      calls.filter((call) => call[0] === "read").map((call) => call[2]),
      [0, 1, 1],
    );
    await browser.retry();
    await browser.page(1, 100, 2);
    assert.equal(browser.state.detail.pages.length, 2);
  });
});
it("bounded cache and disconnect preserve read pages and require explicit Home", async () => {
  const { api, calls } = transport();
  api.read = async (handle, cursor) => {
    calls.push(["read", handle, cursor]);
    return page(cursor, cursor === 41);
  };
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    await browser.viewSelected();
    assert.ok(browser.state.detail);
    for (let i = 0; i < 41; i++) await browser.page(1, 100, 2);
    assert.equal(browser.state.detail.pages.length, 32);
    assert.ok(browser.state.detail.pages[0]);
    assert.equal(browser.state.detail.pages[0].cursor, 10);
    for (let i = 0; i < 31; i++) await browser.page(-1, 100, 2);
    await browser.page(-1, 100, 2);
    assert.match(browser.state.detail.error ?? "", /Home从头/u);
    const count = calls.filter((call) => call[0] === "read").length;
    await browser.retry();
    assert.equal(calls.filter((call) => call[0] === "read").length, count);
    const saved = browser.state.detail.pages;
    browser.disconnected();
    browser.showCatalog();
    await browser.viewSelected();
    assert.ok(browser.state.detail);
    assert.equal(browser.state.detail.pages, saved);
    await browser.retry();
    assert.equal(calls.filter((call) => call[0] === "read").length, count);
    await browser.home();
    assert.equal(browser.state.detail.pages.length, 1);
    assert.ok(browser.state.detail.pages[0]);
    assert.equal(browser.state.detail.pages[0].cursor, 0);
    assert.equal(calls.filter((call) => call[0] === "open").length, 2);
  });
});

it("waits for a replacing history open before closing its confirmed owner", async () => {
  const { api, calls } = transport();
  await withBrowser(api, async (browser) => {
    await browser.viewSession("old");
    const pending = Promise.withResolvers<{
      handle: string;
      id: string;
      source: "sessions";
      size: number;
      capturedAt: number;
    }>();
    api.open = async () => pending.promise;
    const opening = browser.viewSession("new");
    const closing = browser.dispose();
    let settled = false;
    void closing.then(
      () => (settled = true),
      () => (settled = true),
    );
    try {
      await Promise.resolve();
      assert.equal(settled, false);
      assert.equal(calls.filter((call) => call[0] === "close").length, 0);
      pending.resolve({
        handle: "new-handle",
        id: "new",
        source: "sessions",
        size: 10,
        capturedAt: 1,
      });
      await opening;
      await closing;
      await browser.dispose();
      assert.deepEqual(
        calls.filter((call) => call[0] === "close"),
        [["close", "new-handle"]],
      );
    } finally {
      pending.resolve({
        handle: "new-handle",
        id: "new",
        source: "sessions",
        size: 10,
        capturedAt: 1,
      });
      await Promise.allSettled([opening, closing]);
    }
  });
});

it("shares the actual close failure across concurrent history disposal", async () => {
  const { api } = transport();
  const started = Promise.withResolvers<string>();
  const finished = Promise.withResolvers<{ ok: true }>();
  api.close = (handle) => {
    started.resolve(handle);
    return finished.promise;
  };
  const browser = new HistoryBrowser(api, () => {});
  await browser.viewSession("old");
  const first = browser.dispose();
  const second = browser.dispose();
  const settled = Promise.allSettled([first, second]);
  try {
    assert.equal(first, second);
    assert.match(await started.promise, /^h/u);
    finished.reject(new Error("original close failed"));
    const results = await settled;
    assert.equal(results[0]?.status, "fulfilled");
    assert.equal(results[1]?.status, "fulfilled");
    const status = await browser.dispose();
    assert.equal(status.failures.length, 1);
    assert.match(String(status.failures[0]), /original close failed/u);
  } finally {
    finished.resolve({ ok: true });
    await settled;
  }
});

it("distinguishes unsent and unknown opens and keeps old handles on their original owner", async () => {
  const absent = transport();
  absent.api.open = async () => {
    throw new TuiNotSentError("old daemon unsupported");
  };
  const unsupported = new HistoryBrowser(absent.api, () => {});
  await unsupported.viewSession("old");
  assert.equal((await unsupported.dispose()).failures.length, 0);
  assert.equal(absent.calls.filter((call) => call[0] === "close").length, 0);

  const lost = transport();
  let attempts = 0;
  lost.api.open = async (id, historySource) => {
    if (attempts++ === 0) throw new Error("open response unknown");
    return { handle: "later", id, source: historySource, size: 10, capturedAt: 1 };
  };
  const uncertain = new HistoryBrowser(lost.api, () => {});
  await uncertain.viewSession("unknown");
  await uncertain.viewSession("later");
  assert.equal((await uncertain.dispose()).failures.length, 1);
  assert.deepEqual(
    lost.calls.filter((call) => call[0] === "close"),
    [["close", "later"]],
  );

  const source = transport();
  const sent: string[] = [];
  let current = "first";
  const owner = (name: string): HistoryReader => ({
    identity: {},
    current: () => current === name,
    open: async (id, historySource) => ({
      handle: name + "-handle",
      id,
      source: historySource,
      size: 10,
      capturedAt: 1,
    }),
    read: async () => page(0),
    close: async (handle) => {
      if (current !== name) throw new TuiNotSentError("original socket replaced");
      sent.push(name + ":" + handle);
      return { ok: true };
    },
  });
  const first = owner("first"),
    second = owner("second");
  source.api.capture = () => (current === "first" ? first : second);
  const browser = new HistoryBrowser(source.api, () => {});
  await browser.viewSession("old");
  browser.disconnected();
  current = "second";
  await browser.viewSession("new");
  const status = await browser.dispose();
  assert.equal(status.failures.length, 0);
  assert.deepEqual(status.unconfirmed, ["原历史连接已不可用，读取器释放状态未确认。"]);
  assert.deepEqual(sent, ["second:second-handle"]);

  const local = transport();
  local.api.close = async () => {
    throw new TuiNotSentError("request id exhausted");
  };
  const notSent = new HistoryBrowser(local.api, () => {});
  await notSent.viewSession("local");
  const localStatus = await notSent.dispose();
  assert.equal(localStatus.failures.length, 1);
  assert.deepEqual(localStatus.unconfirmed, []);
});

it("keeps a visible history selection under a narrow host banner", async () => {
  const { api } = transport();
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    const normal = historyCatalogLines(browser.state, 23, 2);
    assert.deepEqual(normal.selection, { id: "old", index: 0 });
    assert.match(normal.lines[1] ?? "", /old/u);
    assert.equal(historyCatalogLines(browser.state, 23, 1).selection, undefined);
    const withNotice = {
      ...browser.state,
      catalog: { ...browser.state.catalog, notice: "读取失败\n伪装\u202e，稍后重试" },
    };
    const compact = historyCatalogLines(withNotice, 23, 2);
    assert.deepEqual(compact.selection, { id: "old", index: 0 });
    assert.match(compact.lines[0] ?? "", /历史会话.*读取失败/u);
    assert.match(compact.lines[1] ?? "", /old/u);
    assert.equal(compact.lines[0]?.includes("\n"), false);
    assert.equal(compact.lines[0]?.includes("\u202e"), false);
    const asciiCompact = historyCatalogLines(browser.state, 23, 2, true);
    assert.deepEqual(asciiCompact.selection, compact.selection);
    assert.match(asciiCompact.lines.join("\n"), /^[\x20-\x7e\n]*$/u);
    const layout = computeLayout({ columns: 24, rows: 10, hasMessages: true });
    const composer = new Composer();
    const screen: View.ScreenProps = {
      layout,
      computer: { phase: "ready" },
      sendMode: "排队发送",
      ascii: false,
      accent: undefined,
      brandFrame: 0,
      cwd: "fixture",
      version: "fixture",
      probe: { status: "ok" },
      messages: [],
      messageScroll: 0,
      draftLines: [{ text: "" }],
      cursorVisual: composer.cursorVisual(draftTextWidth(layout.usableColumns)),
      pasteMode: false,
      mentionPanel: undefined,
      approval: undefined,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      compactCount: undefined,
      contextData: undefined,
      memoryOpen: false,
      sessionsOpen: true,
      history: withNotice,
      sessionList: [],
      sessionCursor: 0,
      swarm: undefined,
      exitConfirm: false,
      screenReader: false,
    };
    const model = fitScreenModel(screen);
    assert.equal(model.listSelection?.id, "old");
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 24,
    });
    assert.match(frame, /old/u);
    expect(frame).toMatchInlineSnapshot(`
      "宿主：已撤权 · /compute
      r status
      历史会话 · 读取失败\\u0…
      ▶ old · 待统计

      排队发送
      > 输入任务草稿或 /help
      ↑↓选择·Enter继续·v查看"
    `);
    const asciiModel = fitScreenModel({
      ...screen,
      ascii: true,
      history: browser.state,
      sendMode: "Send to queue",
    });
    assert.equal(asciiModel.listSelection?.id, "old");
    const asciiFrame = renderToString(
      createElement(TuiView, { model: asciiModel, accent: undefined }),
      { columns: 24 },
    );
    assert.match(asciiFrame, /Enter:go v:view a:arc/u);
  });
});

it("shows a recoverable history failure in a narrow actual Ink frame", async () => {
  const { api, calls } = transport();
  api.read = async (handle, cursor) => {
    calls.push(["read", handle, cursor]);
    if (cursor === 1) throw new Error("历史来源已变化，已读内容保留，请按Home重新打开。");
    return {
      ...page(cursor),
      fragments: [
        {
          kind: "text",
          lineOffset: 0,
          field: "content",
          textOffset: 0,
          text: "旧页内容".repeat(100),
          role: "assistant",
        },
      ],
    };
  };
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    await browser.viewSelected();
    const bodyLength = historyBodyLines(browser.state, 23).length;
    browser.scroll(1000, bodyLength, 1);
    const originalScroll = browser.state.detail?.scroll;
    await browser.page(1, 1, bodyLength);
    assert.equal(browser.state.detail?.terminal, true);
    assert.equal(browser.state.detail?.scroll, originalScroll);
    const view = historyDetailLayout(browser.state, 23, 5);
    assert.match(view.lines.join("\n"), /Home/u);
    assert.match(view.lines.join("\n"), /来源已变化/u);
    const layout = computeLayout({ columns: 24, rows: 10, hasMessages: true });
    const composer = new Composer();
    const model = fitScreenModel({
      layout,
      ascii: false,
      accent: undefined,
      brandFrame: 0,
      cwd: "fixture",
      version: "fixture",
      probe: { status: "ok" },
      messages: [],
      messageScroll: 0,
      draftLines: [{ text: "草稿保留" }],
      cursorVisual: composer.cursorVisual(draftTextWidth(layout.usableColumns)),
      pasteMode: false,
      mentionPanel: undefined,
      approval: undefined,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      compactCount: undefined,
      contextData: undefined,
      memoryOpen: false,
      sessionsOpen: true,
      history: browser.state,
      sessionList: [],
      sessionCursor: 0,
      swarm: undefined,
      exitConfirm: false,
      screenReader: false,
    });
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 24,
    });
    assert.match(frame, /Home/u);
    assert.match(frame, /来源已变化/u);
    expect(frame).toMatchInlineSnapshot(`
      "Home重开
      会话原文 · old
      提示：历史来源已变化，
      已读内容保留，请按Home
      重新打开。

      > 草稿保留
      ↑↓ 行 · PgUp/PgDn 翻页"
    `);
    browser.scroll(1, view.total, view.capacity);
    assert.equal(browser.state.detail?.scroll, originalScroll);
    assert.notDeepEqual(historyDetailLayout(browser.state, 23, 5).lines, view.lines);
    const count = calls.filter((call) => call[0] === "read").length;
    browser.disconnected();
    const disconnected = historyDetailLayout(browser.state, 23, 5);
    assert.match(disconnected.lines.join("\n"), /重连.*Home/u);
    await browser.page(1, disconnected.capacity, disconnected.total);
    assert.equal(calls.filter((call) => call[0] === "read").length, count);
  });
});

it("keeps failed target identity and bounded diagnostics navigable", async () => {
  const { api } = transport();
  await withBrowser(api, async (browser) => {
    await browser.loadCatalog();
    await browser.viewSelected();
    const beforeSwitch = browser.state.detail;
    assert.ok(beforeSwitch);
    browser.state = {
      ...browser.state,
      detail: { ...beforeSwitch, pages: [page(10)], index: 0 },
    };
    const pages = browser.state.detail?.pages;
    const target = "other-session\n伪装\u202e";
    let loadingLines: string[] = [];
    api.open = async () => {
      loadingLines = historyDetailLayout(browser.state, 80, 20).lines;
      throw new TuiNotSentError("读取失败\u001b[31m\u202e" + "很长".repeat(2000));
    };
    await browser.viewSession(target);
    assert.doesNotMatch(loadingLines.join("\n"), /Home从头读取/u);
    assert.equal(browser.state.detail?.pages, pages);
    assert.equal(browser.state.detail?.pending?.id, target);
    const original = browser.state.detail;
    assert.ok(original);
    await browser.page(-1, 1, 1);
    assert.equal(browser.state.detail?.error, original.error);
    assert.equal(browser.state.detail?.errorAction, "retry");
    assert.equal(browser.state.detail?.pending?.id, target);
    const narrow = historyDetailLayout(browser.state, 23, 5);
    assert.match(narrow.lines.join("\n"), /原页保留.*r/u);
    const all = historyDetailLayout(browser.state, 23, 10000).lines.join("\n");
    assert.match(all.replaceAll("\n", ""), /other-session\\u000a伪装\\u202e/u);
    assert.match(all, /截断/u);
    assert.equal(all.includes("\u001b"), false);
    assert.equal(all.includes("\u202e"), false);
    const detail = browser.state.detail;
    assert.ok(detail);
    const oldId = `old-${"x".repeat(50)}`;
    const longSource = { ...browser.state, detail: { ...detail, id: oldId } };
    const longView = historyDetailLayout(longSource, 23, 10000).lines.join("");
    assert.match(longView, new RegExp(oldId, "u"));
    const one = historyDetailLayout(browser.state, 23, 1);
    assert.equal(one.capacity, 1);
    assert.ok(one.total > 1);
    assert.match(one.lines.join("\n"), /r.*重试/u);
    browser.scroll(1, one.total, one.capacity);
    const next = historyDetailLayout(browser.state, 23, 1);
    assert.match(next.lines.join("\n"), /r.*重试/u);
    assert.notDeepEqual(next.lines, one.lines);
  });
});

it("retains first-open failure and disconnected cache guidance", async () => {
  const { api } = transport();
  let attempts = 0;
  await withBrowser(api, async (browser) => {
    let loadingLines: string[] = [];
    api.open = async (id, source) => {
      attempts += 1;
      if (attempts === 1) {
        loadingLines = historyDetailLayout(browser.state, 80, 8).lines;
        throw new TuiNotSentError("");
      }
      return { handle: "opened", id, source, size: 100, capturedAt: 1700000000 };
    };
    await browser.viewSession("first");
    assert.match(loadingLines.join("\n"), /读取中/u);
    assert.doesNotMatch(loadingLines.join("\n"), /原页保留/u);
    assert.equal(browser.state.detail?.error, "");
    assert.match(historyDetailLayout(browser.state, 23, 5).lines.join("\n"), /r重试/u);
    await browser.page(-1, 1, 1);
    assert.equal(browser.state.detail?.error, "");
    await browser.retry();
    assert.equal(attempts, 2);
    assert.equal(browser.state.detail?.pages.length, 1);
    const detail = browser.state.detail;
    assert.ok(detail);
    browser.state = { ...browser.state, detail: { ...detail, pages: [page(10)], index: 0 } };
    browser.disconnected();
    await browser.page(-1, 1, 1);
    assert.match(browser.state.detail?.error ?? "", /重连后.*Home/u);
    assert.match(historyDetailLayout(browser.state, 23, 5).lines.join("\n"), /重连后Home/u);
  });
});
function memoryStream(chunks: string[]) {
  return Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString("utf8"));
        callback();
      },
    }),
    { columns: 80, rows: 24, isTTY: false },
  );
}
it("actual Ink renders empty errors, archive original and pending record feedback", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "codant-ddd11-history-frames-"));
  const composer = new Composer();
  composer.insert("待发送草稿保留");
  const draftBefore = { text: composer.text, cursor: composer.cursor };
  const { api } = transport();
  const browser = new HistoryBrowser(api, () => {}, true);
  const chunks: string[] = [],
    errors: string[] = [],
    stdout = memoryStream(chunks),
    stderr = memoryStream(errors);
  const stdin = Object.assign(new PassThrough(), {
    isTTY: false,
    setRawMode() {
      audit.rawModeRequests++;
      throw new Error("Native terminal denied");
    },
  });
  let instance: ReturnType<typeof render> | undefined;
  let primary: { reason: unknown } | undefined;
  function Harness() {
    const layout = computeLayout({ columns: 80, rows: 24, hasMessages: true });
    const model = fitScreenModel({
      layout,
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: fixture,
      version: "fixture",
      probe: { status: "ok", instanceId: "fixture" },
      daemon: {
        status: "connected",
        sessionId: "kept-session",
        model: "fixture",
        permissionMode: "plan",
        busy: false,
        phase: undefined,
        contextRatio: undefined,
        reconnectAttempt: 0,
        elapsedMs: 0,
      },
      messages: [],
      messageScroll: 0,
      draftLines: composer
        .visualLines(draftTextWidth(layout.usableColumns))
        .map((line) => ({ text: line.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(layout.usableColumns)),
      pasteMode: false,
      mentionPanel: undefined,
      approval: undefined,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      compactCount: undefined,
      contextData: undefined,
      memoryOpen: false,
      sessionsOpen: true,
      history: browser.state,
      sessionList: [],
      sessionCursor: 0,
      swarm: undefined,
      exitConfirm: false,
      screenReader: false,
    });
    return createElement(TuiView, { model, accent: undefined });
  }
  try {
    instance = render(createElement(Harness), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      debug: true,
      interactive: false,
      patchConsole: false,
      exitOnCtrlC: false,
      alternateScreen: false,
      kittyKeyboard: { mode: "disabled" },
      isScreenReaderEnabled: false,
      concurrent: false,
    });
    await instance.waitUntilRenderFlush();
    const mounted = instance;
    async function snapshot(name: string, expected: string[]): Promise<string> {
      chunks.length = 0;
      mounted.rerender(createElement(Harness));
      await mounted.waitUntilRenderFlush();
      const frame = chunks.join("");
      assert.ok(frame.length);
      for (const value of expected)
        assert.ok(frame.includes(value), "Missing visible text: " + value);
      await writeFile(join(fixture, name + ".txt"), frame, { flag: "wx" });
      return frame;
    }
    const loading = gate();
    api.catalog = async () => loading.promise;
    const pending = browser.loadCatalog();
    try {
      await snapshot("loading", ["Loading sessions", "Enter resume"]);
    } finally {
      loading.resolve({ data: [] });
      await pending;
    }
    api.catalog = async () => {
      throw withEnglishHistoryMessage(
        new TuiNotSentError("原文浏览需要新版daemon，请升级并重新连接。"),
        "Update the daemon and reconnect to browse history.",
      );
    };
    await browser.loadCatalog();
    await snapshot("upgrade", ["Update the daemon and reconnect", "待发送草稿保留"]);
    api.catalog = async () => ({ data: [row("saved.arc-7")] });
    await browser.loadCatalog(undefined, true);
    const archives = await snapshot("archive-list", [
      "Archives (read-only)",
      "saved.arc-7",
      "count pending",
      "Enter/v view",
    ]);
    assert.ok(!archives.includes("Enter resume"));
    await browser.viewSelected();
    assert.ok(historyBodyLines(browser.state, 79).join("\n").includes("记录解析中"));
    await snapshot("archive-detail", [
      "Saved archive",
      "saved.arc-7",
      "Parsing record",
      "正文🙂",
      "待发送草稿保留",
    ]);
    api.read = async () => ({
      ...page(1, true),
      fragments: [
        { kind: "record", lineOffset: 0, role: "assistant", compacted: true, valid: true },
      ],
    });
    await browser.page(1, 100, 2);
    await browser.page(-1, 100, 2);
    assert.ok(historyBodyLines(browser.state, 79).join("\n").includes("压缩记录"));
    assert.equal(historyBodyLines(browser.state, 79).join("\n").includes("记录解析中"), false);
    await snapshot("late-record", ["Compacted record", "正文🙂"]);
    let attempts = 0;
    api.read = async () => {
      attempts++;
      throw withEnglishHistoryMessage(
        new TuiNotSentError("历史读取连接已变化，原资源关闭未确认。"),
        "The history connection changed. Reader close is unconfirmed.",
        "reconnect-home",
      );
    };
    await browser.home();
    assert.equal(browser.state.detail?.errorAction, "reconnect-home");
    assert.equal(browser.state.detail?.terminal, true);
    await browser.retry();
    assert.equal(attempts, 1);
    await snapshot("reconnect", ["Reconnect, then Home", "Pages retained", "saved.arc-7"]);
    assert.deepEqual({ text: composer.text, cursor: composer.cursor }, draftBefore);
    assert.equal(errors.join(""), "");
    assert.equal(audit.terminalFallbacks, 0);
    assert.ok(audit.terminalReplacements > 0, "External Ink terminal probe was intercepted");
    assert.equal(audit.deniedImports, 0);
    assert.equal(audit.rawModeRequests, 0);
    assert.equal(audit.embeddedWasmLoads, 1);
    assert.equal(audit.rootImports, 0);
    assert.equal(audit.bootstrapImports, 0);
  } catch (reason) {
    primary = { reason };
    throw reason;
  } finally {
    const settled = await Promise.allSettled([
      browser.dispose(),
      (async () => {
        try {
          instance?.unmount();
        } finally {
          if (instance) await instance.waitUntilExit();
        }
      })(),
    ]);
    const failures = settled
      .filter((item) => item.status === "rejected")
      .map((item) => item.reason);
    const closed = await Promise.allSettled(
      [stdin, stdout, stderr].map(async (stream) => {
        if (stream.closed) return;
        const completion = once(stream, "close");
        stream.destroy();
        await completion;
      }),
    );
    for (const result of closed) if (result.status === "rejected") failures.push(result.reason);
    if (failures.length)
      throw new AggregateError(
        primary ? [primary.reason, ...failures] : failures,
        "History render fixture cleanup failed",
        primary ? { cause: primary.reason } : undefined,
      );
  }
});
