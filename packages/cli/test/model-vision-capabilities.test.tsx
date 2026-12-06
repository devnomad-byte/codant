import { PassThrough } from "node:stream";
import type * as ProcessModule from "node:process";
import { stripVTControlCharacters } from "node:util";

import { render, renderToString } from "ink";
import type { Instance } from "ink";
import { createElement, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelListItem } from "@codant/api/model-list-protocol";
import { runModelCommand } from "../src/model.js";
import { bootstrapDaemon } from "../src/tui/daemon-bootstrap.js";
import type { TuiDaemonClient } from "../src/tui/connection.js";
import { useDaemonMessages } from "../src/tui/daemon-messages.js";
import { computeLayout } from "../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../src/tui/view.js";
import type { Message, ScreenProps } from "../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./tui/streams.js";

const ports = vi.hoisted(() => ({
  input: undefined as (PassThrough & { isTTY: boolean }) | undefined,
  read: vi.fn(),
  configure: vi.fn(),
  use: vi.fn(),
  ask: vi.fn(),
  providers: vi.fn(),
  models: vi.fn(),
  discover: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("External model, credential, process or filesystem work forbidden");
  }),
}));
vi.mock("node:process", async (original) => ({
  ...(await original<typeof ProcessModule>()),
  get stdin() {
    return ports.input;
  },
}));
vi.mock("@codant/api/model", () => ({
  readModelVision: ports.read,
  configureModelVision: ports.configure,
  useModel: ports.use,
  listModelProviders: ports.providers,
  listModelsLocal: ports.models,
  listModels: ports.denied,
  discoverModels: ports.discover,
  modelConfigPaths: () => ({ config: "RAM/config.toml", auth: "RAM/auth-unavailable.toml" }),
  getModelSuggestions: () => [],
  testModel: ports.denied,
  createModelCredentials: ports.denied,
  loginModelCredential: ports.denied,
  logoutModelCredential: ports.denied,
}));
vi.mock("../src/model-prompt.js", () => ({ askModelQuestion: ports.ask }));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: ports.denied }));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execFile: ports.denied,
  execSync: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  readFile: ports.denied,
  writeFile: ports.denied,
  mkdir: ports.denied,
  rename: ports.denied,
  open: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));

const model: ModelListItem = {
  alias: "picture",
  provider: "fixture",
  model: "original-model-id",
  wire: "openai-chat-completions",
  baseUrl: "http://127.0.0.1:11434/v1",
  credential: "none",
  envNames: [],
  contextWindow: 8192,
  capabilities: [],
  isDefault: true,
  modelOrigin: "manual",
};
const pending = new Set<Promise<unknown>>();
const releaseGates = new Set<() => void>();
const streams = new Map<PassThrough | StandardTarget, Promise<void>>();
const streamFailures: unknown[] = [];
const apps: { app: Instance; exited: Promise<unknown>; closeStarted: boolean }[] = [];
let stdout = "",
  stderr = "";
let blocked: AggregateError | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function tracked<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}

function ownStream<T extends PassThrough | StandardTarget>(stream: T): T {
  stream.on("error", (cause: Error) => streamFailures.push(cause));
  streams.set(stream, new Promise<void>((resolve) => stream.once("close", resolve)));
  return stream;
}

function screen(messages: readonly Message[]): ScreenProps {
  return {
    layout: computeLayout({ columns: 120, rows: 26, hasMessages: true, hasNotes: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "RAM workspace",
    version: "fixture",
    probe: { status: "ok" },
    daemon: {
      status: "connected",
      model: "picture",
      sessionId: "fresh",
      permissionMode: "confirm",
      busy: false,
      phase: undefined,
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    messages,
    messageScroll: 0,
    draftLines: [{ text: "草稿保留" }],
    cursorVisual: { row: 0, column: 8 },
    approval: undefined,
    mentionPanel: undefined,
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    compactCount: undefined,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
  };
}

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  stdout = "";
  stderr = "";
  ports.denied.mockClear();
  ports.input = ownStream(Object.assign(new PassThrough(), { isTTY: true }));
  ports.read.mockReset().mockResolvedValue({ alias: "picture", vision: false });
  ports.configure.mockReset().mockResolvedValue(undefined);
  ports.use.mockReset().mockResolvedValue(undefined);
  ports.ask.mockReset();
  ports.providers.mockReset().mockResolvedValue([
    {
      id: "fixture",
      type: "openai-chat-completions",
      baseUrl: model.baseUrl,
      builtin: false,
      requiresCredential: false,
    },
  ]);
  ports.models.mockReset().mockResolvedValue({ models: [model] });
  ports.discover.mockReset().mockResolvedValue({
    configSource: "RAM/config.toml",
    totals: { providers: 1, added: 0, skippedNonChat: 0, failed: 0 },
    reports: [
      {
        provider: "fixture",
        status: "unchanged",
        addedCount: 0,
        skippedNonChatCount: 0,
        added: [],
        skippedNonChat: [],
        truncated: false,
      },
    ],
    truncated: false,
  });
  vi.stubGlobal("fetch", ports.denied);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const release of releaseGates) release();
  const outcomes = await Promise.allSettled([...pending]);
  for (const result of outcomes) if (result.status === "rejected") failures.push(result.reason);
  for (const original of apps) {
    if (original.closeStarted) continue;
    original.closeStarted = true;
    try {
      original.app.unmount();
      await original.exited;
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const original of streams.keys()) original.destroy();
  const closes = await Promise.allSettled(streams.values());
  for (const result of closes) if (result.status === "rejected") failures.push(result.reason);
  failures.push(...streamFailures);
  try {
    expect(ports.denied).not.toHaveBeenCalled();
  } catch (cause) {
    failures.push(cause);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  if (failures.length) {
    blocked = new AggregateError(failures, "Original RAM model/TUI owners retained");
    throw blocked;
  }
  apps.length = 0;
  streams.clear();
  streamFailures.length = 0;
  pending.clear();
  releaseGates.clear();
});

describe("model vision declaration entry points", () => {
  it("routes query/on/off and rejects malformed arguments before either local API", async () => {
    expect(await tracked(runModelCommand(["capabilities", "picture"]))).toBe(0);
    expect(ports.read).toHaveBeenCalledWith("picture");
    expect(stdout).toContain("图片未声明");
    expect(stdout).toContain("未实测");
    expect(ports.configure).not.toHaveBeenCalled();
    for (const [value, enabled] of [
      ["on", true],
      ["off", false],
    ] as const) {
      expect(await tracked(runModelCommand(["capabilities", "picture", "--vision", value]))).toBe(
        0,
      );
      expect(ports.configure).toHaveBeenLastCalledWith("picture", enabled);
    }
    for (const args of [
      [],
      ["picture", "--vision"],
      ["picture", "--vision", "yes"],
      ["picture", "--unknown"],
      ["picture", "other"],
      ["picture", "--vision", "on", "--vision", "off"],
    ]) {
      ports.read.mockClear();
      ports.configure.mockClear();
      expect(await tracked(runModelCommand(["capabilities", ...args]))).toBe(1);
      expect(ports.read).not.toHaveBeenCalled();
      expect(ports.configure).not.toHaveBeenCalled();
    }
    expect(stderr).toContain("用法");
    expect(ports.use).not.toHaveBeenCalled();
    expect(ports.discover).not.toHaveBeenCalled();
  });

  it("collects setup choices before one commit and preserves discovery facts on invalid or cancelled input", async () => {
    for (const vision of ["on", ""] as const) {
      ports.ask
        .mockReset()
        .mockResolvedValueOnce("fixture")
        .mockResolvedValueOnce("picture")
        .mockResolvedValueOnce(vision);
      ports.configure.mockClear();
      ports.use.mockClear();
      expect(await tracked(runModelCommand(["setup"]))).toBe(0);
      if (vision === "on") {
        expect(ports.configure).toHaveBeenCalledTimes(1);
        expect(ports.configure).toHaveBeenCalledWith("picture", true, { makeDefault: true });
        expect(ports.use).not.toHaveBeenCalled();
      } else {
        expect(ports.configure).not.toHaveBeenCalled();
        expect(ports.use).toHaveBeenCalledTimes(1);
        expect(ports.use).toHaveBeenCalledWith("picture");
      }
    }
    expect(stdout).toContain("图片未声明");
    expect(stdout).toContain("未实测");
    ports.ask
      .mockReset()
      .mockResolvedValueOnce("fixture")
      .mockResolvedValueOnce("picture")
      .mockResolvedValueOnce("maybe");
    ports.configure.mockClear();
    ports.use.mockClear();
    expect(await tracked(runModelCommand(["setup"]))).toBe(1);
    expect(ports.configure).not.toHaveBeenCalled();
    expect(ports.use).not.toHaveBeenCalled();
    expect(stderr).toContain("本次默认模型与图片能力未提交");
    expect(stdout + stderr).toContain("此前模型发现可能已保存配置");
    expect(stdout + stderr).not.toContain("原配置完全保留");
    const cancel = new Error("RAM capability question cancelled");
    ports.ask
      .mockReset()
      .mockResolvedValueOnce("fixture")
      .mockResolvedValueOnce("picture")
      .mockRejectedValueOnce(cancel);
    await expect(tracked(runModelCommand(["setup"]))).rejects.toBe(cancel);
    expect(ports.configure).not.toHaveBeenCalled();
    expect(ports.use).not.toHaveBeenCalled();
  });

  it("keeps the actual bootstrap statement after session clear in real Ink and rejects a stale owner", async () => {
    const mounted = deferred<ReturnType<typeof useDaemonMessages>>();
    let ui: ReturnType<typeof useDaemonMessages> | undefined;
    function Harness() {
      const messages = useDaemonMessages();
      ui = messages;
      useLayoutEffect(() => {
        mounted.resolve(messages);
      }, [messages]);
      return createElement(TuiView, {
        model: fitScreenModel(screen(messages.messages)),
        accent: undefined,
      });
    }
    const input = ownStream(fakeStdin() as unknown as PassThrough);
    const output = ownStream(new StandardTarget(120, 26));
    const errors = ownStream(new StandardTarget(120, 26));
    const app = render(createElement(Harness), {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      interactive: false,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const exited = app.waitUntilExit();
    void exited.catch(() => undefined);
    apps.push({ app, exited, closeStarted: false });
    await Promise.race([
      mounted.promise,
      exited.then((): never => {
        throw new Error("Original Ink owner exited before mount");
      }),
    ]);
    const actualUi = () => {
      if (ui === undefined) throw new Error("Original message hook was not mounted");
      return ui;
    };
    for (const state of ["on", "off", "stale"] as const) {
      const entered = deferred<undefined>();
      const gate = deferred<undefined>();
      const release = () => gate.resolve(undefined);
      releaseGates.add(release);
      let current = true;
      let sessionId: string | undefined;
      const client = {
        connect: async () => undefined,
        initialize: async () => undefined,
        busSubscribe: async () => undefined,
        modelList: async () => ({
          models: [{ ...model, capabilities: state === "off" ? [] : ["vision"] }],
        }),
        connected: true,
        reconnectAttempt: 0,
      } as unknown as TuiDaemonClient;
      const running = tracked(
        bootstrapDaemon({
          client,
          continueLast: false,
          updateState: () => undefined,
          isCurrent: () => current,
          getSessionId: () => sessionId,
          emit: (event) => actualUi().onDaemonEvent(event),
          initializeSession: async () => {
            actualUi().onDaemonEvent({ kind: "session-cleared" });
            entered.resolve(undefined);
            await gate.promise;
            sessionId = "fresh";
            return { client, sessionId };
          },
        }),
      );
      try {
        await Promise.race([
          entered.promise,
          running.then((): never => {
            throw new Error("Bootstrap ended before original session initialization");
          }),
        ]);
        await vi.waitFor(() =>
          expect(actualUi().messages.map((m) => m.text)).toEqual(["已开新会话"]),
        );
        if (state === "stale") current = false;
      } finally {
        release();
      }
      await running;
      if (state === "stale") {
        expect(actualUi().messages.map((m) => m.text)).toEqual(["已开新会话"]);
        continue;
      }
      const declaration = state === "on" ? "图片已声明" : "图片未声明";
      await vi.waitFor(() =>
        expect(actualUi().messages.some((m) => m.text.includes(declaration))).toBe(true),
      );
      const frame = stripVTControlCharacters(
        renderToString(
          createElement(TuiView, {
            model: fitScreenModel(screen(actualUi().messages)),
            accent: undefined,
          }),
          { columns: 120 },
        ),
      );
      expect(frame).toContain(declaration);
      expect(frame).toContain("能力未实测");
      expect(frame).toContain("草稿保留");
      expect(frame).toMatchSnapshot(`initialized ${state} declaration`);
    }
    expect(errors.bytes).toBe("");
  });
});
