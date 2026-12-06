import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { describeStartupDiagnostic } from "@codant/api/startup-diagnostic";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { bootstrapDaemon } from "../../src/tui/daemon-bootstrap.js";
import type { EnsureDaemonOptions } from "../../src/daemon-spawn.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

const f = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: f.ensure }));
afterEach(() => vi.clearAllMocks());

function startupScreenProps(events: readonly TuiDaemonEvent[], ascii: boolean): ScreenProps {
  return {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: false, hasNotes: true }),
    ascii,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "fail" },
    daemon: {
      status: "disconnected",
      model: undefined,
      sessionId: undefined,
      permissionMode: "confirm",
      busy: false,
      phase: undefined,
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    messages: events.flatMap((event, id) =>
      event.kind === "system" ? [{ id, text: event.text, at: new Date(0) }] : [],
    ),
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

it("renders the fixed diagnostic from the original candidate and preserves the editor", async () => {
  const diagnostic = { version: 1, kind: "user_config_invalid" } as const;
  f.ensure.mockImplementation(
    async (options: {
      onStartupNotice(notice: string): void;
      onStartupProgress(notice: string): void;
    }) => {
      options.onStartupProgress("本次后台启动进程已退出，正在检查是否已有其他后台服务…");
      options.onStartupNotice(describeStartupDiagnostic(diagnostic));
      return "failed";
    },
  );
  const events: TuiDaemonEvent[] = [];
  const client = {
    connect: async () => {
      throw new Error("private connect detail");
    },
    connected: false,
    reconnectAttempt: 0,
  } as unknown as TuiDaemonClient;
  await bootstrapDaemon({
    client,
    continueLast: false,
    initializeSession: async () => {
      throw new Error("unexpected session");
    },
    updateState: () => undefined,
    emit: (event) => events.push(event),
    getSessionId: () => undefined,
    isCurrent: () => true,
  });
  const props = startupScreenProps(events, true);
  const model = fitScreenModel(props);
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 80,
  });
  expect(frame.split("\n").find((line) => line.includes("本次后台启动时"))).toMatchInlineSnapshot(
    '"· 后台服务启动未确认：本次后台启动时用户配置无效；请检查配置文件"',
  );
  expect(
    frame.split("\n").find((line) => line.includes("本次后台启动进程已退出")),
  ).toMatchInlineSnapshot('"· 本次后台启动进程已退出，正在检查是否已有其他后台服务…"');
  expect(frame).toContain("草稿保留");
  expect(frame).not.toContain("private connect detail");
  expect(f.ensure).toHaveBeenCalledOnce();
  const pathModel = fitScreenModel({
    ...props,
    messages: [
      {
        id: 1,
        text: "受检目录：D:\\fixture",
        at: new Date(0),
      },
    ],
  });
  const pathFrame = renderToString(
    createElement(TuiView, { model: pathModel, accent: undefined }),
    {
      columns: 80,
    },
  );
  expect(pathFrame.split("\n").find((line) => line.includes("受检目录"))).toMatchInlineSnapshot(
    '"· 受检目录：D:\\fixture"',
  );
  if (process.platform === "win32") {
    const notice = describeStartupDiagnostic(
      { version: 1, kind: "command_rule_ancestor", depth: 0 },
      "D:\\fixture\\data",
    );
    const securityModel = fitScreenModel({
      ...props,
      messages: [{ id: 1, text: "后台服务启动未确认：" + notice, at: new Date(0) }],
    });
    const securityFrame = renderToString(
      createElement(TuiView, { model: securityModel, accent: undefined }),
      { columns: 80 },
    );
    const unwrapped = securityFrame.replace(/\n +/gu, "");
    expect(unwrapped).toContain("安全检查未通过");
    expect(unwrapped).toContain("受检目录：D:\\fixture\\data\\permissions");
    expect(securityFrame).toMatchInlineSnapshot(`
      "码蚁 / codant · 工作区 fixture
      daemon 已断开 · /status
      ! 无法确认服务状态 · /status
           #    #   #          #   #  #           #  #   #          #   #    #
        ##  ##    #####    ##   #    # ###    ##   #    # ###    ##  ##    #####
         ################   ################   ################   ################
        #### # #  ######   #### # #  ######   #### # #  ######   #### # #  ######
           ##  #   ##         ##   #  ##          #   #  #           #  #   #

                                            #               #
                                            #               #
                             ####  ###   ####  ###  ####  #####
                            #     #   # #   #     # #   #   #
                            #     #   # #   #  #### #   #   #
                            #     #   # #   # #   # #   #   # #
                             ####  ###   ####  #### #   #    #

      · 后台服务启动未确认：本次后台启动时命令规则目录的安全检查未通过；受检目录：D:\\
        fixture\\data\\permissions；请检查该目录的所有者及访问权限

      ───────────────────────────────────────────────────────────────────────────────
      > 草稿保留
      Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
    `);
    const directoryNotice = describeStartupDiagnostic(
      { version: 1, kind: "runtime_directory" },
      "D:\\fixture\\data",
    );
    const directoryModel = fitScreenModel({
      ...props,
      messages: [{ id: 1, text: "后台服务启动未确认：" + directoryNotice, at: new Date(0) }],
    });
    const directoryFrame = renderToString(
      createElement(TuiView, { model: directoryModel, accent: undefined }),
      { columns: 80 },
    );
    expect(directoryFrame.replace(/\n +/gu, "")).toContain("数据根：D:\\fixture\\data");
    expect(directoryFrame).toContain("草稿保留");
    expect(directoryFrame).toMatchInlineSnapshot(`
      "码蚁 / codant · 工作区 fixture
      daemon 已断开 · /status
      ! 无法确认服务状态 · /status
           #    #   #          #   #  #           #  #   #          #   #    #
        ##  ##    #####    ##   #    # ###    ##   #    # ###    ##  ##    #####
         ################   ################   ################   ################
        #### # #  ######   #### # #  ######   #### # #  ######   #### # #  ######
           ##  #   ##         ##   #  ##          #   #  #           #  #   #

                                            #               #
                                            #               #
                             ####  ###   ####  ###  ####  #####
                            #     #   # #   #     # #   #   #
                            #     #   # #   #  #### #   #   #
                            #     #   # #   # #   # #   #   # #
                             ####  ###   ####  #### #   #    #

      · 后台服务启动未确认：本次后台启动时数据目录或任务库文件检查未通过；请检查所有
        者、访问权限及链接，保留已有数据；数据根：D:\\fixture\\data

      ───────────────────────────────────────────────────────────────────────────────
      > 草稿保留
      Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
    `);
  }
});

it("renders the ASCII startup failure while keeping the original draft", async () => {
  const events: TuiDaemonEvent[] = [];
  f.ensure.mockImplementation(async (options: EnsureDaemonOptions) => {
    expect(options.ascii).toBe(true);
    options.onStartupProgress?.("Startup process exited. Checking for another daemon...");
    options.onStartupNotice?.(
      describeStartupDiagnostic(
        { version: 1, kind: "runtime_directory" },
        undefined,
        options.ascii,
      ),
    );
    return "failed";
  });
  const client = {
    connect: async () => {
      throw new Error("private connect detail");
    },
    connected: false,
    reconnectAttempt: 0,
  } as unknown as TuiDaemonClient;
  await bootstrapDaemon({
    ascii: true,
    client,
    continueLast: false,
    initializeSession: async () => {
      throw new Error("unexpected session");
    },
    updateState: () => undefined,
    emit: (event) => events.push(event),
    getSessionId: () => undefined,
    isCurrent: () => true,
  });
  const model = fitScreenModel(startupScreenProps(events, true));
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 80,
  });
  expect(frame).toContain("Data directory or task database check failed.");
  expect(frame).toContain("Checking for another daemon");
  expect(frame).not.toContain("private connect detail");
  expect(frame).toContain("草稿保留");
  expect(frame).toMatchInlineSnapshot(`
    "codant | Workspace fixture
    Daemon disconnected
    Daemon state unknown | /status
       ################   ################   ################   ################
      #### # #  ######   #### # #  ######   #### # #  ######   #### # #  ######
         ##  #   ##         ##   #  ##          #   #  #           #  #   #

                                          #               #
                                          #               #
                           ####  ###   ####  ###  ####  #####
                          #     #   # #   #     # #   #   #
                          #     #   # #   #  #### #   #   #
                          #     #   # #   # #   # #   #   # #
                           ####  ###   ####  #### #   #    #

    - Starting the daemon...
    - Startup process exited. Checking for another daemon...
    - Daemon startup unconfirmed: Data directory or task database check failed. Che
      ck ownership, permissions and links. Keep existing data. Run codant ping. If
      the daemon is not running, run codant serve for details.
    -------------------------------------------------------------------------------
    > 草稿保留
    Ctrl+N new line | Ctrl+G help | /mode permissions | Ctrl+P paste | Ctrl+R check"
  `);
});

it("does not publish a final directory to a different scene of the same client", async () => {
  let scene = true;
  const events: TuiDaemonEvent[] = [];
  const updateState = vi.fn();
  f.ensure.mockImplementation(async (options: { onStartupNotice(notice: string): void }) => {
    options.onStartupNotice("受检目录：D:\\private");
    scene = false;
    return "failed";
  });
  const client = {
    connect: async () => {
      throw new Error("fixture disconnected");
    },
    connected: false,
    reconnectAttempt: 0,
  } as unknown as TuiDaemonClient;
  await bootstrapDaemon({
    client,
    continueLast: false,
    initializeSession: async () => {
      throw new Error("unexpected session");
    },
    updateState,
    emit: (event) => events.push(event),
    getSessionId: () => undefined,
    isCurrent: () => true,
    isProgressCurrent: () => scene,
  });
  expect(updateState).toHaveBeenCalledWith({ status: "disconnected" });
  expect(events).toEqual([{ kind: "system", text: "正在启动后台服务…" }]);
});

it("does not publish progress after a scene change or startup completion", async () => {
  let current = true,
    scene = true;
  let progress!: (notice: string) => void;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const events: TuiDaemonEvent[] = [];
  f.ensure.mockImplementation(async (options: { onStartupProgress(notice: string): void }) => {
    progress = options.onStartupProgress;
    progress("本次启动仍在检查");
    await pending;
    return "failed";
  });
  const client = {
    connect: async () => {
      throw new Error("private connect detail");
    },
    connected: false,
    reconnectAttempt: 0,
  } as unknown as TuiDaemonClient;
  const running = bootstrapDaemon({
    client,
    continueLast: false,
    initializeSession: async () => {
      throw new Error("unexpected session");
    },
    updateState: () => undefined,
    emit: (event) => events.push(event),
    getSessionId: () => undefined,
    isCurrent: () => current,
    isProgressCurrent: () => scene,
  });
  await vi.waitFor(() => expect(progress).toBeTypeOf("function"));
  expect(events).toEqual([
    { kind: "system", text: "正在启动后台服务…" },
    { kind: "system", text: "本次启动仍在检查" },
  ]);
  scene = false;
  progress("旧场景迟到提示");
  current = false;
  finish();
  await running;
  progress("启动完成后迟到提示");
  expect(events).toHaveLength(2);
});

it("reports the competing daemon ready only after its handshake and subscription", async () => {
  let finishInitialize!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishInitialize = resolve;
  });
  const events: TuiDaemonEvent[] = [];
  const connect = vi.fn().mockRejectedValueOnce(new Error("not yet"));
  const initialize = vi.fn(() => pending);
  const client = {
    connect,
    initialize,
    busSubscribe: async () => undefined,
  } as unknown as TuiDaemonClient;
  f.ensure.mockImplementation(async (options: { onStartupProgress(notice: string): void }) => {
    options.onStartupProgress("本次后台启动进程已退出，正在检查是否已有其他后台服务…");
    return "spawned";
  });
  const running = bootstrapDaemon({
    client,
    continueLast: false,
    initializeSession: async () => ({ client, sessionId: "fixture-session" }),
    updateState: () => undefined,
    emit: (event) => events.push(event),
    getSessionId: () => "fixture-session",
    isCurrent: () => true,
  });
  await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
  expect(events.some((event) => event.kind === "system" && event.text.includes("已就绪"))).toBe(
    false,
  );
  finishInitialize();
  await running;
  expect(events.at(-1)).toEqual({ kind: "system", text: "后台服务已就绪（codant stop 可停止）" });
});

it("does not publish a late startup notice to a changed TUI owner", async () => {
  let current = true;
  const events: TuiDaemonEvent[] = [];
  f.ensure.mockImplementation(async (options: { onStartupNotice(notice: string): void }) => {
    current = false;
    options.onStartupNotice(describeStartupDiagnostic({ version: 1, kind: "user_config_invalid" }));
    return "failed";
  });
  const client = {
    connect: async () => {
      throw new Error("private connect detail");
    },
    connected: false,
    reconnectAttempt: 0,
  } as unknown as TuiDaemonClient;
  await bootstrapDaemon({
    client,
    continueLast: false,
    initializeSession: async () => {
      throw new Error("unexpected session");
    },
    updateState: () => undefined,
    emit: (event) => events.push(event),
    getSessionId: () => undefined,
    isCurrent: () => current,
  });
  expect(events).toEqual([{ kind: "system", text: "正在启动后台服务…" }]);
});
