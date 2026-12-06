import type * as Files from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as Net from "node:net";
import type * as Child from "node:child_process";
import type * as Crypto from "node:crypto";
import type { PassThrough } from "node:stream";
import { createElement } from "react";
import { render, renderToString, useInput } from "ink";
import stringWidth from "string-width";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionModelClientError } from "@codant/api/session-model-client";
import type { ModelListResponse } from "@codant/api/model-list-protocol";
import type {
  SessionModelQueryResponse,
  SessionModelSelectParams,
  SessionModelTargetResponse,
} from "@codant/api/session-model-protocol";
import { ModelBrowser } from "../../src/tui/model-browser.js";
import { useModelPanel } from "../../src/tui/model-panel.js";
import { runModelCommand } from "../../src/tui/model-command.js";
import type { ModelSelectionTransport } from "../../src/tui/daemon-model-selection.js";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenModel, ScreenProps } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import type { RawRecorder } from "./streams.js";
import { TuiRpcError } from "../../src/tui/connection.js";

const io = vi.hoisted(() => {
  const failures: unknown[] = [];
  let nonce = 0;
  const deny = (): never => {
    const error = new Error("External IO forbidden in model panel RAM test");
    failures.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
  return {
    failures,
    deny,
    block,
    uuid: () => `00000000-0000-4000-8000-${String(++nonce).padStart(12, "0")}`,
    reset: () => {
      nonce = 0;
    },
  };
});
vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof Crypto>()),
  randomUUID: io.uuid,
}));
vi.mock("node:fs/promises", async (original) => {
  const blocked = io.block(await original<typeof Files>());
  return { ...blocked, default: blocked };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>(),
    blocked = io.block(actual);
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises);
  return { ...blocked, default: blocked };
});
vi.mock("node:net", async (original) => {
  const blocked = io.block(await original<typeof Net>());
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const blocked = io.block(await original<typeof Child>());
  return { ...blocked, default: blocked };
});

type Work = {
  original: Promise<unknown>;
  label: string;
  settled: boolean;
  failure?: { reason: unknown };
};
const work: Work[] = [],
  expected = new Map<Promise<unknown>, unknown>();
const fixtures: { close(): Promise<void> }[] = [];
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>, label = "action"): Promise<T> {
  if (work.some((job) => job.original === original)) return original;
  const job: Work = { original, label, settled: false };
  work.push(job);
  void original.then(
    () => {
      job.settled = true;
    },
    (reason: unknown) => {
      job.settled = true;
      job.failure = { reason };
    },
  );
  return original;
}
const wait = (predicate: () => boolean) =>
  own(
    vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 1000, interval: 5 }),
    "observe",
  );
const a: SessionModelTargetResponse["target"] = {
  version: 1,
  alias: "a",
  provider: "fixture",
  model: "model-a",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  configSource: "/RAM/config.toml",
  capabilities: [],
  contextWindow: 128000,
  contextBudget: { source: "configured", serviceVerified: false },
  fingerprint: "a".repeat(64),
};
const b = { ...a, alias: "b", model: "model-b", fingerprint: "b".repeat(64) };
const initial = (sessionId = "session-a"): SessionModelQueryResponse => ({
  sessionId,
  current: null,
  pending: null,
  failure: null,
});
function receipt(
  input: SessionModelSelectParams,
  phase: "queued" | "applied" | "failed",
): SessionModelQueryResponse {
  const requested = {
    role: "system",
    name: "codant_session_model",
    version: 1,
    sessionId: input.sessionId,
    selectionId: input.selectionId,
    previousSelectionId: input.expectedCurrentId,
    choice: input.choice,
    phase: "requested",
    ts: 1,
  } as const;
  if (phase === "queued")
    return {
      ...initial(input.sessionId),
      pending: { status: "queued", record: requested },
      selection: { status: "queued", record: requested },
    };
  if (phase === "failed") {
    const failed = { ...requested, phase: "failed", failureCode: "context" } as const;
    return {
      ...initial(input.sessionId),
      failure: failed,
      selection: { status: "failed", record: failed },
    };
  }
  const applied = { ...requested, phase: "applied" } as const;
  return {
    ...initial(input.sessionId),
    current: applied,
    selection: { status: "applied", record: applied },
  };
}
function transport() {
  let state = initial(),
    current: SessionModelTargetResponse = { sessionId: "session-a", target: a, source: "global" };
  let status: ModelSelectionTransport["status"] = "ready",
    owner = {},
    sessionId = "session-a",
    connected = true;
  let outcome: "applied" | "queued" | "unknown" = "applied";
  let rejected: { original: Promise<unknown>; reason: unknown } | undefined;
  const models: ModelListResponse = {
    models: Array.from({ length: 30 }, (_, index) => ({
      alias: index === 0 ? "a" : index === 1 ? "b" : `candidate-${String(index).padStart(2, "0")}`,
      provider: "fixture",
      model: index < 2 ? "model-" + (index === 0 ? "a" : "b") : "model-" + index,
      wire: a.wire,
      baseUrl: a.baseUrl,
      credential: "env",
      envNames: ["PUBLIC_FIXTURE_KEY"],
      contextWindow: 128000,
      capabilities: [],
      isDefault: index === 0,
      credentialStatus: { source: "env", verification: "configured-unverified" },
    })),
  };
  const query = vi.fn((params: Parameters<ModelSelectionTransport["query"]>[0]) =>
    own(
      Promise.resolve(
        params.selectionId === undefined
          ? { sessionId, current: state.current, pending: state.pending, failure: state.failure }
          : state,
      ),
      "query",
    ),
  );
  const target = vi.fn((params: Parameters<ModelSelectionTransport["target"]>[0]) =>
    own(
      Promise.resolve({
        sessionId: params.sessionId,
        target: params.alias === "b" ? b : { ...a, alias: params.alias ?? a.alias },
        source: params.alias === undefined ? ("global" as const) : ("configured" as const),
      }),
      "target",
    ),
  );
  const select = vi.fn((input: SessionModelSelectParams) => {
    if (outcome === "unknown") {
      status = "unknown";
      const reason = new SessionModelClientError("unknown", input.sessionId, input.selectionId);
      const original = own(Promise.reject(reason), "select");
      rejected = { original, reason };
      return original;
    }
    state = receipt(input, outcome);
    if (outcome === "applied")
      current = {
        sessionId,
        target: input.choice.kind === "alias" ? input.choice.sourceIdentity : a,
        source: input.choice.kind === "alias" ? "session" : "global",
      };
    return own(Promise.resolve(state), "select");
  });
  let source: ModelSelectionTransport = {
    owner,
    connectionIdentity: {},
    get sessionId() {
      return sessionId;
    },
    get ready() {
      return connected;
    },
    supported: true,
    get status() {
      return status;
    },
    get current() {
      return current;
    },
    get state() {
      return state;
    },
    error: undefined,
    isCurrent: () => connected,
    models: { list: vi.fn(() => own(Promise.resolve(models), "catalog")) },
    query,
    target,
    select,
  };
  return {
    get source() {
      return source;
    },
    query,
    target,
    select,
    get state() {
      return state;
    },
    set state(next: SessionModelQueryResponse) {
      state = next;
    },
    set outcome(next: typeof outcome) {
      outcome = next;
    },
    get rejected() {
      return rejected;
    },
    setSession(id: string) {
      sessionId = id;
      owner = {};
      state = initial(id);
      source = {
        ...source,
        owner,
        sessionId,
        get state() {
          return state;
        },
        get current() {
          return current;
        },
      };
    },
    disconnect() {
      connected = false;
      status = "disconnected";
      owner = {};
      source = { ...source, owner, ready: false, status: "disconnected" };
    },
    complete(input: SessionModelSelectParams, phase: "applied" | "failed") {
      state = receipt(input, phase);
      status = "ready";
      if (phase === "applied")
        current = {
          sessionId,
          target: input.choice.kind === "alias" ? input.choice.sourceIdentity : a,
          source: input.choice.kind === "alias" ? "session" : "global",
        };
    },
  };
}
function props(
  browser: ModelBrowser,
  open: boolean,
  composer: Composer,
  columns: number,
  rows: number,
): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: true }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "/RAM/project",
    version: "fixture",
    probe: { status: "ok" },
    approval: undefined,
    messages: [
      { id: 1, at: new Date("2026-10-20T00:00:00Z"), text: "原任务与回答保留", kind: "assistant" },
    ],
    messageScroll: 0,
    draftLines: composer.visualLines(columns - 3).map((line) => ({ text: line.clusters.join("") })),
    cursorVisual: composer.cursorVisual(columns - 3),
    pasteMode: false,
    mentionPanel: undefined,
    pendingImages: [{ mime: "image/png", dataB64: "AQID", label: "original.png" }],
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    modelOpen: open,
    models: browser,
  };
}
function mount(wire = transport(), columns = 80, rows = 24) {
  const input = fakeStdin() as ReturnType<typeof fakeStdin> &
      PassThrough & { readonly recorder: RawRecorder },
    output = new StandardTarget(columns, rows),
    errors = new StandardTarget(columns, rows);
  const closes = [input, output, errors].map((stream) => {
    const original = own(
      new Promise<void>((done) => {
        stream.once("close", done);
      }),
      "stream-close",
    );
    stream.on("error", (error) => {
      io.failures.push(error);
    });
    return { stream, original };
  });
  const composer = new Composer();
  composer.insert("原草稿");
  let panel: ReturnType<typeof useModelPanel> | undefined,
    model: ScreenModel | undefined,
    renderedOwner: object | undefined;
  let approval: ScreenProps["approval"],
    renders = 0;
  const messages: string[] = [];
  function Probe() {
    renders++;
    panel = useModelPanel(wire.source);
    const p = props(panel.browser, panel.open, composer, columns, rows);
    model = fitScreenModel(approval === undefined ? p : { ...p, approval });
    renderedOwner = panel.browser.owner;
    useInput((text, key) => {
      if (panel?.open) panel.handleKey(text, key, model);
    });
    return createElement(TuiView, { model, accent: undefined });
  }
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = own(app.waitUntilExit(), "ink-exit");
  let closing: Promise<void> | undefined;
  const f = {
    wire,
    composer,
    closes,
    renders: () => renders,
    get: () => {
      if (panel === undefined || model === undefined || renderedOwner === undefined)
        throw new Error("Panel not mounted");
      return { panel, model, renderedOwner };
    },
    command(text: string) {
      if (panel === undefined) throw new Error("Panel not mounted");
      return runModelCommand({
        text,
        panel,
        addMessage: (message) => {
          messages.push(message);
        },
      });
    },
    async press(key: string) {
      await own(
        new Promise<void>((done, reject) => {
          input.write(key, (error) => {
            if (error) reject(error);
            else done();
          });
        }),
        "input-write",
      );
    },
    redraw() {
      app.rerender(createElement(Probe));
    },
    approve(value: ScreenProps["approval"]) {
      approval = value;
      app.rerender(createElement(Probe));
    },
    frame(name: string) {
      if (model === undefined) throw new Error("Original rendered model missing");
      const current = model;
      const frame = renderToString(createElement(TuiView, { model: current, accent: undefined }), {
        columns,
      });
      expect(frame).toMatchSnapshot(name);
      return frame;
    },
    close: () =>
      (closing ??= own(
        (async () => {
          app.unmount();
          await exited;
          for (const stream of [output, errors])
            await own(
              new Promise<void>((done, reject) => {
                stream.write("", (error) => {
                  if (error) reject(error);
                  else done();
                });
              }),
              "write-barrier",
            );
          for (const { stream } of closes) stream.destroy();
          await Promise.all(closes.map((close) => close.original));
          expect(closes.every((close) => close.stream.closed)).toBe(true);
          expect(input.recorder.rawModeCalls.at(-1) ?? false).toBe(false);
        })(),
        "fixture-close",
      )),
  };
  fixtures.push(f);
  return f;
}
const realLoad = ModelBrowser.prototype.load,
  realOpen = ModelBrowser.prototype.openAlias;
const realRecheck = ModelBrowser.prototype.recheck,
  realConfirm = ModelBrowser.prototype.confirm;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  io.reset();
  vi.stubEnv("DEV", false);
  vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(ModelBrowser.prototype, "load").mockImplementation(function (
    this: ModelBrowser,
    ...args
  ) {
    return own(realLoad.apply(this, args), "browser-load");
  });
  vi.spyOn(ModelBrowser.prototype, "openAlias").mockImplementation(function (
    this: ModelBrowser,
    ...args
  ) {
    return own(realOpen.apply(this, args), "browser-target");
  });
  vi.spyOn(ModelBrowser.prototype, "recheck").mockImplementation(function (
    this: ModelBrowser,
    ...args
  ) {
    return own(realRecheck.apply(this, args), "browser-query");
  });
  vi.spyOn(ModelBrowser.prototype, "confirm").mockImplementation(function (
    this: ModelBrowser,
    ...args
  ) {
    return own(realConfirm.apply(this, args), "browser-select");
  });
});

const visible = (f: ReturnType<typeof mount>): string =>
  f
    .get()
    .model.lines.map((line) => line.map((part) => part.text).join(""))
    .join("\n");
const waitRendered = (f: ReturnType<typeof mount>, predicate: () => boolean) =>
  wait(() => f.get().renderedOwner === f.get().panel.browser.owner && predicate());
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const unknown = () =>
    work.filter(
      (job) =>
        (job.failure !== undefined &&
          (!expected.has(job.original) || expected.get(job.original) !== job.failure.reason)) ||
        (!job.settled && job.label !== "ink-exit" && job.label !== "stream-close"),
    );
  if (unknown().length || io.failures.length) {
    retained = new AggregateError(
      [...unknown(), ...io.failures],
      "Original model panel graph retained",
      { cause: { work, fixtures } },
    );
    throw retained;
  }
  try {
    for (const f of fixtures) await f.close();
  } catch (cause) {
    retained = new AggregateError([cause], "Original model panel first-close retained", {
      cause: { work, fixtures },
    });
    throw retained;
  }
  expect(work.every((job) => job.settled)).toBe(true);
  expect(expected.size).toBe(work.filter((job) => job.failure !== undefined).length);
  fixtures.length = 0;
  work.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("pages the actual Ink picker, confirms only the displayed target, keeps the draft and images, and restores inheritance explicitly", async () => {
  const f = mount();
  expect(f.command("/model capacity list")).toBe(false);
  expect(f.command("/models")).toBe(false);
  expect(f.command("/model")).toBe(true);
  await waitRendered(
    f,
    () => f.get().panel.browser.state.models.length === 30 && f.get().panel.open,
  );
  f.frame("catalog");
  await f.press("\u001b[6~");
  await waitRendered(f, () => f.get().panel.browser.state.selected > 1);
  expect(f.get().model.modelSelection?.alias).toBe(f.get().panel.browser.selected?.alias);
  await f.press("\u001b[H");
  await waitRendered(f, () => f.get().panel.browser.state.selected === 0);
  await f.press("\u001b[B");
  await waitRendered(f, () => f.get().panel.browser.selected?.alias === "b");
  await f.press("\r");
  await waitRendered(
    f,
    () =>
      f.get().panel.browser.state.detail?.target.alias === "b" && visible(f).includes("目的端点："),
  );
  const displayed = f.get().panel.browser.state.detail?.target;
  expect(f.get().model.modelSelection?.kind).not.toBe("confirm");
  expect(f.wire.select).not.toHaveBeenCalled();
  expect(visible(f)).toContain("模型绑定输出值：后台未提供绑定值");
  f.frame("detail");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  await f.press("\r");
  await waitRendered(f, () => f.get().panel.browser.attempt?.status === "applied");
  expect(f.wire.select).toHaveBeenCalledOnce();
  const selected = f.wire.select.mock.calls[0]?.[0];
  expect(selected?.expectedCurrentId).toBeNull();
  expect(selected?.choice).toEqual({ kind: "alias", alias: "b", sourceIdentity: displayed });
  expect(f.wire.target).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-a", alias: "b" });
  await f.press("\u001b[H");
  await waitRendered(
    f,
    () => f.get().panel.browser.state.scroll === 0 && visible(f).includes("当前：b"),
  );
  f.frame("applied");
  await f.press("\u001b");
  await waitRendered(f, () => f.get().panel.browser.state.mode === "catalog");
  await f.press("\u001b");
  await waitRendered(f, () => !f.get().panel.open);
  expect(f.composer.text).toBe("原草稿");
  expect(f.frame("closed preserves task and attachment")).toContain("original.png");
  f.command("/model --inherit");
  await waitRendered(f, () => f.get().panel.browser.state.mode === "inherit");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  await f.press("\r");
  await waitRendered(
    f,
    () =>
      f.wire.select.mock.calls.length === 2 &&
      !f.get().panel.browser.state.operating &&
      f.get().panel.browser.attempt?.status === "applied",
  );
  expect(f.wire.select.mock.calls[1]?.[0].choice).toEqual({ kind: "inherit" });
  expect(f.wire.select.mock.calls[1]?.[0].expectedCurrentId).toBe(selected?.selectionId);
  expect(f.wire.target).toHaveBeenCalledOnce();
  expect(f.composer.text).toBe("原草稿");
  expect(f.renders()).toBeLessThan(100);
});

it("renders the output value supplied by the daemon without treating it as the provider limit", async () => {
  const wire = transport();
  wire.target.mockImplementation((params) =>
    own(
      Promise.resolve({
        sessionId: params.sessionId,
        target: { ...a, alias: params.alias ?? a.alias, maxOutputTokens: 8192 },
        source: "configured" as const,
      }),
      "target",
    ),
  );
  const f = mount(wire);
  expect(f.command("/model")).toBe(true);
  await waitRendered(f, () => f.get().panel.browser.state.models.length === 30);
  await f.press("\r");
  await waitRendered(f, () => visible(f).includes("模型绑定输出值：8192"));
  expect(visible(f)).toContain("单次请求可能不同");
  f.frame("confirmed daemon output value");
});

it("keeps the actual model while a choice is queued and displays the confirmed failure without retrying it", async () => {
  const f = mount();
  f.wire.outcome = "queued";
  f.command("/model b");
  await waitRendered(f, () => f.get().panel.browser.state.detail?.target.alias === "b");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  await f.press("\r");
  await waitRendered(
    f,
    () =>
      f.get().panel.browser.attempt?.status === "queued" && !f.get().panel.browser.state.operating,
  );
  expect(f.wire.source.current?.target.alias).toBe("a");
  await f.press("\u001b[H");
  await waitRendered(
    f,
    () => f.get().panel.browser.state.scroll === 0 && visible(f).includes("等待原轮收束"),
  );
  expect(f.frame("busy pending keeps original model")).toContain("等待原轮收束");
  expect(f.get().model.modelSelection).toBeUndefined();
  const input = f.wire.select.mock.calls[0]?.[0];
  if (input === undefined) throw new Error("Original selection missing");
  f.wire.complete(input, "failed");
  f.redraw();
  await waitRendered(
    f,
    () => f.get().panel.browser.attempt?.status === "failed" && visible(f).includes("failed"),
  );
  expect(f.frame("confirmed context failure")).toContain("context");
  expect(f.wire.source.current?.target.alias).toBe("a");
  expect(f.wire.select).toHaveBeenCalledOnce();
  expect(f.composer.text).toBe("原草稿");
});

it("retains the stable unknown selection across closing and only queries that original ID without another select", async () => {
  const f = mount();
  f.wire.outcome = "unknown";
  f.command("/model b");
  await waitRendered(f, () => f.get().panel.browser.state.detail?.target.alias === "b");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  await f.press("\r");
  await waitRendered(f, () => f.get().panel.browser.attempt?.status === "unknown");
  const input = f.wire.select.mock.calls[0]?.[0];
  if (input === undefined) throw new Error("Original selection missing");
  await f.press("\u001b[H");
  await waitRendered(
    f,
    () => f.get().panel.browser.state.scroll === 0 && visible(f).includes("结果未确认"),
  );
  expect(f.frame("unknown retains original selection ID")).toContain(input.selectionId);
  await f.press("\r");
  expect(f.wire.select).toHaveBeenCalledOnce();
  await f.press("\u001b");
  await waitRendered(f, () => f.get().panel.browser.state.mode === "catalog");
  await f.press("\u001b");
  await waitRendered(f, () => !f.get().panel.open);
  const queued = receipt(input, "queued");
  const record = queued.pending?.record;
  if (record === undefined) throw new Error("Original unknown requested record missing");
  f.wire.query.mockImplementationOnce(() => {
    f.wire.state = {
      ...queued,
      pending: { status: "unconfirmed", record },
      selection: { status: "unconfirmed", record },
    };
    return own(Promise.resolve(f.wire.state), "query");
  });
  f.command("/model");
  await waitRendered(
    f,
    () => !f.get().panel.browser.state.loading && f.wire.query.mock.calls.length === 2,
  );
  expect(f.get().panel.browser.attempt?.input.selectionId).toBe(input.selectionId);
  expect(f.get().panel.browser.attempt?.status).toBe("unknown");
  f.wire.query.mockImplementationOnce(() => {
    f.wire.complete(input, "applied");
    return own(Promise.resolve(f.wire.state), "query");
  });
  await f.press("r");
  await waitRendered(f, () => f.get().panel.browser.attempt?.status === "applied");
  expect(f.wire.query).toHaveBeenCalledWith({
    sessionId: input.sessionId,
    selectionId: input.selectionId,
  });
  expect(f.wire.select).toHaveBeenCalledOnce();
  expect(f.wire.target).toHaveBeenCalledOnce();
  expect(f.composer.text).toBe("原草稿");
  const rejected = f.wire.rejected;
  if (rejected === undefined) throw new Error("Original unknown cause missing");
  expect(work.find((job) => job.original === rejected.original)?.failure?.reason).toBe(
    rejected.reason,
  );
  expected.set(rejected.original, rejected.reason);
});

it("keeps narrow frames bounded, preserves approval priority, and removes confirmation after disconnection", async () => {
  const f = mount(transport(), 24, 10);
  f.command("/model b");
  await waitRendered(f, () => f.get().panel.browser.state.detail?.target.alias === "b");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  f.frame("narrow visible confirmation");
  expect(f.get().model.lines.length).toBeLessThanOrEqual(9);
  expect(
    f.get().model.lines.every((line) => stringWidth(line.map((part) => part.text).join("")) <= 23),
  ).toBe(true);
  f.approve({ approvalId: "approval-first", tool: "write_file", path: "owned.txt" });
  await waitRendered(f, () => f.get().model.approvalActionVisible === true);
  expect(f.get().model.modelSelection).toBeUndefined();
  f.frame("approval priority");
  await f.press("\r");
  expect(f.wire.select).not.toHaveBeenCalled();
  f.approve(undefined);
  f.wire.disconnect();
  f.redraw();
  await waitRendered(f, () => f.get().panel.browser.state.stale);
  expect(f.get().model.modelSelection).toBeUndefined();
  f.frame("disconnected keeps draft");
  await f.press("\u001b");
  await waitRendered(f, () => !f.get().panel.open);
  expect(f.composer.text).toBe("原草稿");
});

it("treats the original peer expected-current refusal as failed instead of retaining a nonexistent unknown ID", async () => {
  const f = mount();
  const reason = new TuiRpcError(-32022, "当前模型选择已变化；原ID未登记");
  let rejected: Promise<SessionModelQueryResponse> | undefined;
  f.wire.select.mockImplementationOnce(() => (rejected = own(Promise.reject(reason), "select")));
  f.command("/model b");
  await waitRendered(f, () => f.get().panel.browser.state.detail?.target.alias === "b");
  await f.press("\u001b[F");
  await waitRendered(f, () => f.get().model.modelSelection?.kind === "confirm");
  await f.press("\r");
  await waitRendered(f, () => f.get().panel.browser.attempt?.status === "failed");
  expect(f.get().panel.browser.blocked).toBe(false);
  expect(f.get().panel.browser.attempt?.cause).toBe(reason);
  expect(f.wire.source.current?.target.alias).toBe("a");
  expect(f.wire.select).toHaveBeenCalledOnce();
  expect(rejected).toBeDefined();
  if (rejected === undefined) throw new Error("Original definite refusal missing");
  expected.set(rejected, reason);
});

it("reclaims thirty-two terminal UI records and queries a new server pending ID without recursive loading or selecting", async () => {
  const wire = transport(),
    browser = new ModelBrowser(wire.source, () => undefined);
  for (let index = 0; index < 32; index++) {
    wire.setSession(`session-${index}`);
    const input: SessionModelSelectParams = {
      sessionId: `session-${index}`,
      selectionId: `old-${index}`,
      expectedCurrentId: null,
      choice: { kind: "inherit" },
    };
    wire.state = receipt(input, "queued");
    browser.bind(wire.source);
    wire.state = receipt(input, "applied");
    browser.bind(wire.source);
    expect(browser.attempt?.status).toBe("applied");
  }
  wire.setSession("server-pending");
  const pending: SessionModelSelectParams = {
    sessionId: "server-pending",
    selectionId: "original-server-id",
    expectedCurrentId: null,
    choice: { kind: "inherit" },
  };
  wire.state = receipt(pending, "queued");
  browser.bind(wire.source);
  await browser.recheck();
  expect(browser.attempt?.input.selectionId).toBe(pending.selectionId);
  expect(wire.query).toHaveBeenCalledExactlyOnceWith({
    sessionId: pending.sessionId,
    selectionId: pending.selectionId,
  });
  expect(wire.source.models.list).not.toHaveBeenCalled();
  expect(wire.select).not.toHaveBeenCalled();
});
