import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";

import {
  HISTORY_CAPABILITIES,
  MEMORY_CAPABILITIES,
  type MemoryCatalogParams,
  type MemoryCatalogResponse,
  type MemoryReadParams,
  type MemoryReadResponse,
} from "@codant/api/protocol";
import type * as Ink from "ink";
import { createElement, type RefObject } from "react";
import stringWidth from "string-width";
import { afterAll, afterEach, beforeAll, it, vi } from "vitest";

import { Composer } from "../../src/tui/composer.js";
import { TuiDaemonClient } from "../../src/tui/connection.js";
import { useDaemonMemory } from "../../src/tui/daemon-memory.js";
import { computeLayout } from "../../src/tui/layout.js";
import { MemoryBrowser, type MemoryTransport } from "../../src/tui/memory-browser.js";
import type * as View from "../../src/tui/view.js";

// Only the test endpoint and in-memory rendering streams are supplied. No daemon,
// native terminal, or memory store is opened by these original browsing scenarios.
const wire = vi.hoisted(() => ({
  connect: vi.fn(),
  denied: vi.fn((operation: string): never => {
    throw new Error("Memory browser fixture forbids " + operation);
  }),
}));
const endpoint = "memory-browser-fixture";
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: (target: unknown) =>
    target === endpoint ? wire.connect() : wire.denied("unknown socket"),
  connect: () => wire.denied("native socket"),
  createServer: () => wire.denied("native listener"),
}));
vi.mock("node:child_process", () => ({
  spawn: () => wire.denied("spawn"),
  spawnSync: () => wire.denied("spawnSync"),
  exec: () => wire.denied("exec"),
  execSync: () => wire.denied("execSync"),
  execFile: () => wire.denied("execFile"),
  execFileSync: () => wire.denied("execFileSync"),
  fork: () => wire.denied("fork"),
}));
vi.mock("../../src/tui/root.js", () => wire.denied("Root"));
vi.mock("../../src/tui/daemon-bootstrap.js", () => wire.denied("daemon bootstrap"));

let render: typeof Ink.render;
let view: typeof View;
let terminalHook: ReturnType<typeof registerHooks> | undefined;
const terminalAuditKey = Symbol.for("codant.memory-browser-terminal-audit");
const originalDev = process.env.DEV;
beforeAll(async () => {
  process.env.DEV = "false";
  vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async (input: unknown) => {
    const prefix = "data:application/octet-stream;base64,";
    // Yoga may load its bundled WASM through a local data URL.
    if (
      typeof input === "string" &&
      input.startsWith(prefix) &&
      input.length <= 512 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/u.test(input.slice(prefix.length))
    )
      return new Response(Uint8Array.from(Buffer.from(input.slice(prefix.length), "base64")));
    return wire.denied("network fetch");
  });
  Object.defineProperty(globalThis, terminalAuditKey, {
    configurable: true,
    value: () => wire.denied("terminal-size probe"),
  });
  const blockedTerminalSize = "codant:memory-browser-terminal-size";
  terminalHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "terminal-size") return { url: blockedTerminalSize, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === blockedTerminalSize)
        return {
          format: "module",
          source:
            'export default function () { return globalThis[Symbol.for("codant.memory-browser-terminal-audit")](); }',
          shortCircuit: true,
        };
      return nextLoad(url, context);
    },
  });
  ({ render } = await import("ink"));
  view = await import("../../src/tui/view.js");
});
afterAll(() => {
  terminalHook?.deregister();
  Reflect.deleteProperty(globalThis, terminalAuditKey);
  if (originalDev === undefined) delete process.env.DEV;
  else process.env.DEV = originalDev;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const browsers = new Set<MemoryBrowser>();
const clients = new Set<TuiDaemonClient>();
const sockets = new Set<MemorySocket>();
const operations = new Set<Promise<unknown>>();
const gates = new Set<() => void>();
function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => operations.delete(operation),
    () => operations.delete(operation),
  );
  return operation;
}
function gate<T>() {
  const pending = Promise.withResolvers<T>();
  const release = () => pending.reject(new Error("Memory browser fixture closing"));
  gates.add(release);
  void own(pending.promise);
  return {
    promise: pending.promise,
    resolve(value: T) {
      gates.delete(release);
      pending.resolve(value);
    },
  };
}
function browserFor(transport: MemoryTransport, changed: () => void = () => {}) {
  const browser = new MemoryBrowser(transport, changed);
  browsers.add(browser);
  return browser;
}
afterEach(async () => {
  try {
    for (const browser of browsers) browser.cancel();
    for (const client of clients) client.disconnect();
    for (const release of gates) release();
    await Promise.allSettled([...operations]);
    for (const socket of sockets) {
      await socket.closeObserved;
      assert.ok(socket.destroyed && socket.closed);
      socket.removeAllListeners();
    }
    assert.equal(operations.size, 0);
    assert.equal(wire.denied.mock.calls.length, 0);
  } finally {
    browsers.clear();
    clients.clear();
    sockets.clear();
    gates.clear();
    wire.connect.mockReset();
    wire.denied.mockClear();
    vi.restoreAllMocks();
  }
});

type Card = MemoryCatalogResponse["data"][number];
type Page = NonNullable<MemoryReadResponse>;
const version = "a".repeat(64);
function card(id = "mem-project", title = "项目知识🙂"): Card {
  return {
    id,
    title,
    scope: "fixture-project",
    topic: "fixture",
    type: "reference",
    importance: 7.5,
    strength: 3.125,
    created: "2026-10-03T00:00:00.000Z",
    modified: "2026-10-03T00:00:00.000Z",
    originSession: "retained-source.arc",
    manual: true,
    status: "active",
  };
}
function page(
  id: string,
  content: string,
  cursor = 0,
  totalCharacters = content.length,
  change: Partial<Page> = {},
): Page {
  const end = cursor + content.length;
  return {
    id,
    content,
    cursor,
    version,
    totalCharacters,
    ...(cursor === 0 ? { metadata: card(id) } : {}),
    ...(end < totalCharacters ? { nextCursor: end } : {}),
    ...change,
  };
}

interface Request {
  id: string;
  method: string;
  params: { protocolVersion?: string; requestSearchStatusEvents?: boolean };
}
class MemorySocket extends EventEmitter {
  destroyed = false;
  closed = false;
  readonly closeObserved = new Promise<void>((resolve) => this.once("close", resolve));
  constructor(
    private readonly handle: (frame: Request, peer: MemorySocket) => void,
    private readonly faults: unknown[],
  ) {
    super();
  }
  write(line: string, callback?: () => void): boolean {
    const frame = JSON.parse(line) as Request;
    const operation = own(Promise.resolve().then(() => this.handle(frame, this)));
    void operation.catch((error: unknown) => {
      this.faults.push(error);
      this.emit("error", error);
    });
    queueMicrotask(() => callback?.());
    return true;
  }
  respond(
    frame: Request,
    outcome: { result: unknown } | { error: { code: number; message: string } },
  ) {
    assert.equal(this.destroyed, false);
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...outcome }) + "\n");
    const emoji = bytes.indexOf(Buffer.from("🙂"));
    const split = emoji < 0 ? 1 : emoji + 1;
    this.emit("data", bytes.subarray(0, split));
    this.emit("data", bytes.subarray(split));
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      queueMicrotask(() => {
        this.closed = true;
        this.emit("close");
      });
    }
    return this;
  }
}

it("real client negotiates both memory capabilities and rejects invalid or stale replies", async () => {
  const frames: Request[] = [];
  const faults: unknown[] = [];
  async function connect(
    capabilities: readonly string[],
    handler: (frame: Request, peer: MemorySocket) => void,
    protocol = "0.11",
  ) {
    frames.length = 0;
    wire.connect.mockImplementationOnce(() => {
      const socket = new MemorySocket((frame, peer) => {
        frames.push(frame);
        if (frame.method === "daemon/initialize")
          return peer.respond(
            frame,
            frame.params.protocolVersion === protocol
              ? {
                  result: {
                    protocolVersion: protocol,
                    serverVersion: "fixture",
                    instanceId: "fixture",
                    capabilities,
                  },
                }
              : { error: { code: -32001, message: "unsupported" } },
          );
        if (frame.method === "approval/subscribe")
          return peer.respond(frame, { error: { code: -32601, message: "Method not found" } });
        if (frame.method === "bus/subscribe")
          return peer.respond(frame, { result: { lastSeq: 0 } });
        assert.ok(
          ["memory/catalog", "memory/read"].includes(frame.method),
          "No legacy memory or mutation RPC",
        );
        handler(frame, peer);
      }, faults);
      sockets.add(socket);
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    });
    const client = new TuiDaemonClient(endpoint);
    clients.add(client);
    await own(client.connect());
    await own(client.initialize());
    await own(client.busSubscribe());
    assert.equal(client.connected, true);
    const initialize = frames.filter((frame) => frame.method === "daemon/initialize");
    assert.equal(initialize[0]?.params.requestSearchStatusEvents, true);
    assert.deepEqual(initialize[1]?.params, { protocolVersion: "0.14" });
    const modern = ["0.14", "0.14", "0.13", "0.12", "0.11"];
    assert.deepEqual(
      initialize.map((frame) => frame.params.protocolVersion),
      protocol === "0.4" ? [...modern, "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4"] : modern,
    );
    return client;
  }
  const metadata = card();
  let invalid = false;
  const current = await connect(MEMORY_CAPABILITIES, (frame, peer) =>
    peer.respond(frame, {
      result: invalid
        ? { data: "not-an-array", currentScope: metadata.scope }
        : frame.method === "memory/catalog"
          ? { data: [metadata], currentScope: metadata.scope }
          : page(metadata.id, "受控正文🙂"),
    }),
  );
  assert.deepEqual((await own(current.memory.catalog({ scope: "all", limit: 20 }))).data, [
    metadata,
  ]);
  assert.deepEqual(frames.find((frame) => frame.method === "memory/catalog")?.params, {
    scope: "all",
    limit: 20,
    cwd: process.cwd(),
  });
  const detail = await own(current.memory.read({ id: metadata.id }));
  assert.equal(detail?.metadata?.originSession, metadata.originSession);
  assert.equal(detail?.content, "受控正文🙂");
  invalid = true;
  await assert.rejects(own(current.memory.catalog({ scope: "user" })));
  current.disconnect();
  for (const [capabilities, protocol] of [
    [MEMORY_CAPABILITIES.filter((entry) => entry !== "memory/read"), "0.11"],
    [HISTORY_CAPABILITIES, "0.4"],
  ] as const) {
    const old = await connect(
      capabilities,
      () => {
        throw new Error("Unsupported browser must stop before RPC");
      },
      protocol,
    );
    await assert.rejects(own(old.memory.catalog({ scope: "all" })), /升级/);
    await assert.rejects(own(old.memory.read({ id: metadata.id })), /升级/);
    assert.equal(frames.filter((frame) => frame.method.startsWith("memory/")).length, 0);
    old.disconnect();
  }
  const owner = await connect(MEMORY_CAPABILITIES, (frame, peer) => {
    peer.respond(frame, { result: page(metadata.id, "不得提交的迟到正文") });
    owner.disconnect();
  });
  await assert.rejects(own(owner.memory.read({ id: metadata.id })), /连接已变化|已断开/);
  assert.equal(owner.connected, false);
  const before = frames.length;
  await assert.rejects(own(owner.memory.catalog({ scope: "all" })), /连接已变化|已断开/);
  assert.equal(frames.length, before);
  assert.deepEqual(faults, []);
});

it("browser keeps scope/page bookmarks, validates fragments and never trusts an uncertain deletion", async () => {
  const a = card("mem-a", "第一条"),
    b = card("mem-b", "第二条"),
    u = card("mem-user", "用户习惯");
  const lists: MemoryCatalogParams[] = [],
    reads: MemoryReadParams[] = [];
  let changes = 0,
    failNext = true;
  let catalog: MemoryTransport["catalog"] = async (params) => {
    if (params.cursor === "project-next") {
      if (failNext) throw new Error("fixture catalogue EACCES");
      return { data: [card("mem-next", "下一页")], currentScope: "fixture-project" };
    }
    return {
      data: params.scope === "user" ? [u] : [a, b],
      currentScope:
        params.scope === "user" || params.scope === "all" ? params.scope : "fixture-project",
      ...(params.scope === "project" ? { nextCursor: "project-next" } : {}),
    };
  };
  let read: MemoryTransport["read"] = async (params) =>
    page(params.id, params.cursor ? "后段" : "前段", params.cursor ?? 0, 4);
  let remove: (id: string) => Promise<boolean> = async () => false;
  const connection = { connected: true, identity: {}, instanceId: "fixture-instance" };
  const browser = browserFor(
    {
      catalog: (params) => {
        lists.push(params);
        return own(catalog(params));
      },
      read: (params) => {
        reads.push(params);
        return own(read(params));
      },
      captureDeleteOwner: () => {
        const { identity, instanceId } = connection;
        const current = () =>
          connection.connected &&
          connection.identity === identity &&
          connection.instanceId === instanceId;
        return {
          current,
          remove: (id) => {
            assert.equal(current(), true);
            return own(remove(id));
          },
        };
      },
    },
    () => {
      changes++;
    },
  );
  await own(browser.load());
  browser.move(1);
  const firstRows = browser.state.catalog.data;
  await own(browser.load(undefined, 1));
  assert.equal(browser.state.catalog.data, firstRows);
  assert.equal(browser.selected?.id, b.id);
  assert.match(browser.state.catalog.notice ?? "", /EACCES/);
  failNext = false;
  await own(browser.retry());
  assert.equal(browser.selected?.id, "mem-next");
  assert.equal(browser.state.catalog.cursor, "project-next");
  await own(browser.load(undefined, -1));
  assert.deepEqual(browser.state.catalog.data, firstRows);
  await own(browser.load("all"));
  assert.equal(browser.state.catalog.scope, "all");
  assert.equal(browser.state.catalog.cursor, undefined);
  const waiting = gate<MemoryCatalogResponse>(),
    originalCatalog = catalog;
  catalog = (params) => (params.scope === "project" ? waiting.promise : originalCatalog(params));
  const lateCatalog = own(browser.load("project"));
  await own(browser.load("user"));
  waiting.resolve({ data: [a], currentScope: "fixture-project" });
  await lateCatalog;
  assert.equal(browser.selected?.id, u.id);
  assert.equal(browser.state.catalog.scope, "user");
  assert.ok(lists.every((params) => params.limit === 20));
  await own(browser.open());
  assert.equal(reads.length, 1);
  await own(browser.page(1, 12, 4));
  assert.equal(browser.state.detail?.scroll, 4);
  assert.equal(reads.length, 1, "scroll within the rendered page before another RPC");
  await own(browser.page(1, 12, 4));
  await own(browser.page(1, 12, 4));
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.at(-1), { id: u.id, cursor: 2, version });
  assert.equal(browser.state.detail?.pages.map((part) => part.content).join(""), "前段后段");
  browser.showCatalog();
  assert.equal(browser.selected?.id, u.id);
  assert.equal(browser.state.catalog.scope, "user");
  await own(browser.open());
  assert.equal(reads.length, 2, "Esc/Enter keeps the same selected card and cached detail");
  const correct = read;
  for (const change of [
    { id: "other" },
    { cursor: 3 },
    { version: "b".repeat(64) },
    { totalCharacters: 5 },
    { nextCursor: 2 },
  ]) {
    read = correct;
    await own(browser.home());
    const preserved: Page[] | undefined = browser.state.detail?.pages;
    read = async (params) => {
      const response = await correct(params);
      assert.ok(response);
      return { ...response, ...change };
    };
    await own(browser.page(1, 1, 5));
    assert.equal(browser.state.detail?.pages, preserved);
    assert.equal(browser.state.detail?.terminal, true);
    assert.match(browser.state.detail?.error ?? "", /Home/);
    const count: number = reads.length;
    await own(browser.retry());
    assert.equal(reads.length, count);
  }
  read = correct;
  await own(browser.home());
  const detail = browser.state.detail?.pages,
    late = gate<MemoryReadResponse>();
  read = () => late.promise;
  const reading = own(browser.page(1, 1, 5));
  browser.cancel(true);
  late.resolve(page(u.id, "错段", 2, 4));
  await reading;
  assert.equal(browser.state.detail?.pages, detail);
  assert.equal(browser.state.detail?.terminal, true);
  browser.showCatalog();
  const confirmFrame = () => {
    assert.equal(browser.beginForget(u.id), true);
    const token = browser.state.confirmation?.token;
    assert.ok(token);
    const frame = {
      token,
      layoutKey: "fixture-layout",
      start: 0,
      end: 4,
      total: 4,
      canDelete: true,
    };
    browser.ackForgetFrame({ ...frame, canDelete: false });
    browser.ackForgetFrame(frame);
    return frame;
  };
  for (const outcome of [false, new Error("fixture lost acknowledgement")]) {
    await own(browser.load("user"));
    remove = async (id) => {
      assert.equal(id, u.id);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
    const frame = confirmFrame();
    await own(browser.confirmForget(frame.token, frame));
    assert.equal(browser.selected?.id, u.id);
    assert.match(browser.state.catalog.notice ?? "", /未确认.*核实/);
  }
  await own(browser.load("user"));
  const ack = gate<boolean>();
  remove = () => ack.promise;
  const delayedFrame = confirmFrame();
  const removing = own(browser.confirmForget(delayedFrame.token, delayedFrame));
  assert.equal(browser.state.deleting, true);
  assert.equal(browser.selected?.id, u.id);
  browser.cancel();
  const beforeLateAck = changes;
  ack.resolve(true);
  await removing;
  assert.equal(
    browser.selected?.id,
    u.id,
    "late deletion acknowledgement cannot mutate a departed owner",
  );
  assert.equal(changes, beforeLateAck, "a closed browser never publishes a late completion");
  browser.showCatalog();
  await own(browser.load("user"));
  remove = async () => true;
  const finalFrame = confirmFrame();
  await own(browser.confirmForget(finalFrame.token, finalFrame));
  assert.equal(browser.state.catalog.data.length, 0);

  const cached = browserFor({
    catalog: async () => ({ data: [a], currentScope: "fixture-project" }),
    read: async (params) => page(a.id, "页", params.cursor ?? 0, 35),
  });
  await own(cached.load());
  await own(cached.open());
  for (let index = 0; index < 34; index++) await own(cached.page(1, 1, 5));
  assert.equal(cached.state.detail?.pages.length, 32);
  assert.equal(cached.state.detail?.pages[0]?.cursor, 3);
  for (let index = 0; index < 32; index++) await own(cached.page(-1, 1, 5));
  assert.match(cached.state.detail?.error ?? "", /Home/);
  await own(cached.home());
  assert.equal(cached.state.detail?.pages.length, 1);
  assert.equal(cached.state.detail?.pages[0]?.cursor, 0);
});

it("actual Ink renders five bounded memory states and hook ownership rejects a replaced client", async () => {
  const directory = await mkdtemp(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "memory-frames-"),
  );
  const chunks: string[] = [],
    errors: string[] = [],
    reads: MemoryReadParams[] = [];
  function target(output: string[]) {
    return Object.assign(
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          output.push(chunk.toString());
          done();
        },
      }),
      { columns: 120, rows: 38, isTTY: false },
    );
  }
  const stdout = target(chunks),
    stderr = target(errors);
  const stdin = Object.assign(new PassThrough(), {
    isTTY: false,
    setRawMode: () => wire.denied("native terminal input"),
  });
  const composer = new Composer();
  composer.insert("未发送草稿保留");
  const draft = { text: composer.text, cursor: composer.cursor };
  const project: Card = {
    ...card("mem-project", "项目知识🙂\u001b[31m"),
    scope: "v2-workspace-abcdef" + "0".repeat(54) + "1234",
  };
  const user: Card = { ...card("mem-user", "用户习惯"), scope: "user" };
  const first = "首段可读正文🙂\u0000\n".repeat(20),
    second = "续段正文🙂\n".repeat(20);
  let read: MemoryTransport["read"] = async (params) =>
    page(
      params.id,
      params.cursor ? second : first,
      params.cursor ?? 0,
      first.length + second.length,
      params.cursor ? {} : { metadata: project },
    );
  const transport: TuiDaemonClient["memory"] = {
    usage: () => wire.denied("memory usage"),
    catalog: async (params) => ({
      data: params.scope === "all" ? [project, user] : [project],
      currentScope: params.scope === "all" ? "all" : project.scope,
      nextCursor: "visible-next",
    }),
    read: (params) => {
      reads.push(params);
      return own(read(params));
    },
  };
  function inMemoryClient() {
    const client = new TuiDaemonClient(endpoint);
    clients.add(client);
    vi.spyOn(client, "connected", "get").mockReturnValue(true);
    vi.spyOn(client, "memory", "get").mockReturnValue(transport);
    return client;
  }
  const ref: RefObject<TuiDaemonClient | undefined> = { current: inMemoryClient() };
  let reader: ReturnType<typeof useDaemonMemory> | undefined;
  let model: View.ScreenModel | undefined;
  let instance: ReturnType<typeof render> | undefined;
  let lastFrame = "";
  const activeReader = () => {
    assert.ok(reader);
    return reader;
  };
  const browser = browserFor({
    catalog: (params) => activeReader().catalog(params),
    read: (params) => activeReader().read(params),
  });
  function Harness() {
    reader = useDaemonMemory(ref);
    const layout = computeLayout({ columns: stdout.columns, rows: stdout.rows, hasMessages: true });
    const width = view.draftTextWidth(layout.usableColumns);
    model = view.fitScreenModel({
      layout,
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: directory,
      version: "fixture",
      probe: { status: "ok", instanceId: "fixture" },
      messages: [],
      messageScroll: 0,
      draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
      cursorVisual: composer.cursorVisual(width),
      pasteMode: false,
      mentionPanel: undefined,
      approval: undefined,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      compactCount: undefined,
      contextData: undefined,
      memoryOpen: true,
      memory: browser.state,
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      swarm: undefined,
      exitConfirm: false,
      screenReader: false,
    });
    return createElement(view.TuiView, { model, accent: undefined });
  }
  async function flush() {
    chunks.length = 0;
    assert.ok(instance);
    instance.rerender(createElement(Harness));
    await instance.waitUntilRenderFlush();
    const frame = chunks.join("") || lastFrame;
    lastFrame = frame;
    assert.ok(frame.length > 0 && model);
    assert.ok(model.lines.length <= stdout.rows - 1);
    for (const line of model.lines)
      assert.ok(stringWidth(line.map((segment) => segment.text).join("")) <= stdout.columns - 1);
    assert.ok(!frame.includes("\u0000") && !frame.includes("\u001b[31m"));
    return frame;
  }
  async function snapshot(name: string, expected: readonly string[]) {
    const frame = await flush();
    await writeFile(join(directory, name + ".txt"), frame, { flag: "wx" });
    for (const text of expected)
      assert.ok(frame.includes(text), "Missing visible memory text: " + text);
  }
  try {
    instance = render(createElement(Harness), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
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
    await own(browser.load());
    await snapshot("catalog-project", ["当前项目", "项目知识🙂", "PgDn", "未发送草稿保留"]);
    await own(browser.load("all"));
    await snapshot("catalog-all", [
      "全部项目与用户记忆",
      "mem-project",
      "项目范围#abcdef…1234",
      "用户范围",
      "用户习惯",
    ]);
    await own(browser.open());
    const firstFrame = await flush();
    assert.ok(firstFrame.includes("retained-source.arc"));
    assert.ok(firstFrame.includes("mem-project"));
    assert.ok(firstFrame.includes(project.scope));
    for (let step = 0; browser.state.detail?.pages.length === 1 && step < 10; step++) {
      const viewport = model?.memoryViewport;
      assert.ok(viewport && viewport.capacity > 0);
      await own(browser.page(1, viewport.total, viewport.capacity));
      await flush();
    }
    assert.equal(reads.length, 2);
    assert.equal(browser.state.detail?.pages.length, 2);
    await snapshot("detail-continuation", ["续段正文🙂", "已到正文末尾", "Esc 目录"]);
    read = async () => {
      throw new Error("fixture EACCES，请重试");
    };
    await own(browser.home());
    await snapshot("detail-error", ["EACCES", "续段正文🙂", "r 重试"]);
    stdout.columns = 52;
    stdout.rows = 18;
    await snapshot("narrow", ["记忆", "EACCES", "未发送草稿保留"]);
    const waiting = gate<MemoryReadResponse>();
    read = () => waiting.promise;
    const late = own(activeReader().read({ id: project.id }));
    ref.current = inMemoryClient();
    waiting.resolve(page(project.id, "不得接入的旧实例内容"));
    await assert.rejects(late, /读取连接已变化/);
    assert.deepEqual({ text: composer.text, cursor: composer.cursor }, draft);
    assert.equal(errors.join(""), "");
  } finally {
    try {
      if (instance) {
        instance.unmount();
        await instance.waitUntilExit();
      }
    } finally {
      await Promise.all(
        [stdin, stdout, stderr].map(async (stream) => {
          if (stream.closed) return;
          const closed = once(stream, "close");
          stream.destroy();
          await closed;
        }),
      );
    }
  }
});
