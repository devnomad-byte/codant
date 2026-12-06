import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { render, renderToString, type Key } from "ink";
import type { TaskHistoryBrowseResponse } from "@codant/api/task-history-protocol";
import stringWidth from "string-width";
import { expect, it, vi } from "vitest";
import { useSwarmPanel } from "../../src/tui/swarm-panel.js";
import type { SwarmPanelState } from "../../src/tui/daemon-types.js";
import type { TaskQueryTransport } from "../../src/tui/task-browser.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenModel, type ScreenProps } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";

// Actual hook/TaskBrowser/View/Ink; only the daemon query and terminal streams are RAM ports.
// No daemon, model, native action or host input. Saved TXT frames use a fresh directory and wx.
const kinds = ["trail", "intent", "doubt", "alarm", "success"] as const;
function snapshot(): SwarmPanelState {
  return {
    ants: [],
    tasks: [
      { id: "task-a", title: "原任务数值", status: "running", claimedBy: "worker-original" },
      { id: "task-b", title: "另一任务", status: "pending" },
    ],
    pheromones: kinds.map((type, index) => ({
      taskId: "task-a",
      type,
      effective: 10 + index * 20,
      count: index + 1,
    })),
    seq: 12,
    loaded: true,
  };
}
type Panel = ReturnType<typeof useSwarmPanel>;
function props(
  swarm: SwarmPanelState,
  panel: Panel,
  columns: number,
  rows: number,
  ascii: boolean,
): ScreenProps {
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
    draftLines: [{ text: "保留原草稿" }],
    cursorVisual: { row: 0, column: 0 },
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
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm,
    ...panel.props,
    exitConfirm: false,
    screenReader: false,
  };
}
const key = (partial: Partial<Key> = {}): Key => ({
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
  ...partial,
});
async function mounted(
  columns: number,
  rows: number,
  ascii = false,
  overrides: Partial<TaskQueryTransport> = {},
) {
  let swarm = snapshot(),
    panel: Panel | undefined,
    model: ScreenModel | undefined;
  const denied: string[] = [];
  const no = (name: string): never => {
    denied.push(name);
    throw new Error("Unselected " + name);
  };
  const inspect = vi.fn<TaskQueryTransport["inspect"]>(async ({ taskId }) => ({
    status: "not-found",
    source: "task-store-journal",
    version: 1,
    throughSeq: 12,
    fingerprint: "a".repeat(64),
    reason: "RAM 查询没有持久任务 " + taskId,
  }));
  const query: TaskQueryTransport = {
    inspect,
    status: async () => ({
      source: "runtime",
      enabled: true,
      maxParallelAnts: 1,
      maxTurnsPerSubtask: 1,
      thresholdPersist: false,
      stopped: false,
      failed: false,
      observedAt: 1,
      threshold: {
        loaded: true,
        source: "fixture",
        unsaved: false,
        pendingSaves: 0,
        saveFailed: false,
      },
    }),
    evidence: () => no("evidence"),
    catalog: () => no("catalog"),
    history: () => no("history"),
    changeList: () => no("changeList"),
    changeRead: () => no("changeRead"),
    ...overrides,
  };
  const refresh = vi.fn(async () => undefined);
  function Harness() {
    panel = useSwarmPanel(swarm, refresh, query, ascii);
    model = fitScreenModel(props(swarm, panel, columns, rows, ascii));
    return createElement(TuiView, { model, accent: undefined });
  }
  const input = fakeStdin(),
    output = new StandardTarget(columns, rows),
    errors = new StandardTarget();
  let app: ReturnType<typeof render> | undefined;
  const close = async (): Promise<void> => {
    try {
      app?.unmount();
      await app?.waitUntilExit();
    } finally {
      input.destroy();
      output.destroy();
      errors.destroy();
    }
    expect(denied).toEqual([]);
    expect(errors.bytes).toBe("");
  };
  try {
    app = render(createElement(Harness), {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const current = () => {
      if (!panel || !model) throw new Error("Original mounted panel missing");
      return { panel, model };
    };
    const flush = async () => {
      await app?.waitUntilRenderFlush();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await app?.waitUntilRenderFlush();
    };
    await flush();
    current().panel.openPanel();
    await flush();
    current().panel.handleKey("", key({ tab: true }), current().model);
    await flush();
    return {
      current,
      inspect,
      close,
      flush,
      async press(text: string, pressed = key(), visible = current().model) {
        current().panel.handleKey(text, pressed, visible);
        await flush();
      },
      async replace(value: SwarmPanelState) {
        swarm = value;
        app?.rerender(createElement(Harness));
        await flush();
      },
      frame() {
        return renderToString(
          createElement(TuiView, { model: current().model, accent: undefined }),
          { columns },
        );
      },
    };
  } catch (cause) {
    try {
      await close();
    } catch (closing) {
      throw new AggregateError([cause, closing], "mount and close failed", { cause });
    }
    throw cause;
  }
}

it("opens only the visible matrix task's numbers and keeps Esc then Enter on the original query path", async () => {
  const f = await mounted(80, 24);
  try {
    const original = f.current().model;
    expect(original.swarmSelection).toEqual({ kind: "task", id: "task-a" });
    for (const pressed of [key({ ctrl: true }), key({ eventType: "release" })]) {
      await f.press("i", pressed);
      expect(f.current().panel.props.swarmDetail).toBeUndefined();
    }
    await f.press("i", key(), { ...original, swarmSelection: undefined });
    expect(f.current().panel.props.swarmDetail).toBeUndefined();
    await f.press("", key({ downArrow: true }));
    await f.press("i", key(), original);
    expect(f.current().panel.props.swarmDetail).toBeUndefined();
    await f.press("", key({ home: true }));
    await f.press("i");
    for (const [index, type] of kinds.entries())
      expect(f.current().panel.props.swarmDetail).toContain(
        `${type}：有效浓度 ${10 + index * 20} · 有效条数 ${index + 1}`,
      );
    expect(f.inspect).not.toHaveBeenCalled();
    await f.press("", key({ escape: true }));
    expect(f.current().panel.props.swarmDetail).toBeUndefined();
    expect(f.current().panel.props.swarmView).toBe("matrix");
    await f.press("", key({ return: true }));
    await vi.waitFor(() => expect(f.current().panel.props.taskQuery?.phase).toBe("ready"));
    expect(f.inspect).toHaveBeenCalledTimes(1);
    expect(f.inspect).toHaveBeenLastCalledWith({ taskId: "task-a" });
    expect(f.current().panel.props.taskQuery?.target).toEqual({ taskId: "task-a" });
  } finally {
    await f.close();
  }
});

it("keeps the original history read through task detail and nested file changes", async () => {
  const taskId = "f8e025f8-5266-49af-ac91-8e830d418063";
  const prefix = {
    source: "task-store-journal",
    version: 1,
    throughSeq: 12,
    fingerprint: "a".repeat(64),
  } as const;
  const raw = {
    state: "readable",
    source: "raw",
    taskId,
    rootTaskId: taskId,
    capturedBytes: 100,
  } as const;
  const first: TaskHistoryBrowseResponse = {
    ...prefix,
    status: "found",
    taskId,
    rootTaskId: taskId,
    history: {
      ...raw,
      progress: { readBytes: 50, totalBytes: 100 },
      data: [],
      complete: false,
      nextCursor: "original-next",
    },
  };
  const second: TaskHistoryBrowseResponse = {
    ...first,
    history: {
      ...raw,
      progress: { readBytes: 100, totalBytes: 100 },
      data: [
        {
          kind: "tool",
          field: "content",
          lineOffset: 50,
          textOffset: 0,
          text: "原在途工具正文",
          end: true,
        },
      ],
      complete: true,
    },
  };
  const pending = Promise.withResolvers<TaskHistoryBrowseResponse>();
  const history = vi
    .fn<NonNullable<TaskQueryTransport["history"]>>()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(pending.promise);
  const inspect = vi.fn<TaskQueryTransport["inspect"]>().mockResolvedValue({
    ...prefix,
    status: "found",
    task: {
      id: taskId,
      rootTaskId: taskId,
      logicalTaskId: taskId,
      status: "completed",
      createdAt: 1,
      updatedAt: 2,
      titlePreview: "从历史打开的原任务",
      acceptancePreview: "只读验收",
      attempt: 0,
      effective: true,
    },
    children: [],
    childrenComplete: true,
    fullTaskCursor: "original-full",
    effectiveDependencies: [],
    dependenciesComplete: true,
    dependencyCount: 0,
    budget: { state: "uninitialized", rootId: taskId, source: "root-token-budget", version: 1 },
    live: { source: "cold-unknown", observedAt: 1, owned: false },
    latestDecisions: (["queue", "file", "threshold", "budget"] as const).map((category) => ({
      category,
      state: "unknown" as const,
      reason: "无决定记录",
    })),
  });
  const changeList = vi.fn<NonNullable<TaskQueryTransport["changeList"]>>().mockResolvedValue({
    status: "found",
    taskId,
    rootTaskId: taskId,
    data: [],
    prefix: null,
    journal: null,
    coverage: "file-tools-only",
    notice: "无文件成果",
  });
  const f = await mounted(120, 35, false, { history, inspect, changeList });
  try {
    f.current().panel.openHistory({ method: "task/history", params: { taskId } });
    await f.flush();
    expect(f.current().panel.props.taskHistory?.phase).toBe("ready");
    await f.press("n");
    expect(f.current().panel.props.taskHistory?.phase).toBe("loading");
    await f.press("s");
    expect(f.current().panel.props.taskQuery?.inspection?.status).toBe("found");
    expect(f.current().panel.props.taskHistory).toBeUndefined();
    await f.press("w");
    expect(f.current().panel.props.taskChanges?.phase).toBe("ready");
    expect(changeList).toHaveBeenCalledTimes(1);
    expect(changeList).toHaveBeenCalledWith({ taskId });
    await f.press("", key({ escape: true }));
    expect(f.current().panel.props.taskChanges).toBeUndefined();
    expect(f.current().panel.props.taskQuery?.target).toEqual({ taskId });
    expect(f.current().panel.props.taskHistory).toBeUndefined();
    await f.press("", key({ escape: true }));
    expect(f.current().panel.props.taskHistory?.phase).toBe("loading");

    pending.resolve(second);
    await f.flush();
    expect(f.current().panel.props.taskHistory?.phase).toBe("ready");
    expect(history.mock.calls).toEqual([
      [{ taskId, includeSearchSources: true }],
      [{ taskId, cursor: "original-next" }],
    ]);
    const frame = f.frame();
    expect(frame).toContain("原在途工具正文");
    const directory = await mkdtemp(join(tmpdir(), "codant-nested-history-"));
    await writeFile(join(directory, "returned-history.txt"), frame, { flag: "wx" });
    process.stdout.write("Preserved nested history Ink frame: " + directory + "\n");
  } finally {
    pending.resolve(second);
    await f.close();
  }
});

it("renders retained snapshot details and scrollable numbers through actual Ink at wide and narrow widths", async (context) => {
  vi.stubEnv("NO_COLOR", "1");
  try {
    const directory = await mkdtemp(join(tmpdir(), "codant-matrix-detail-"));
    context.onTestFinished(() => {
      process.stdout.write("Preserved matrix Ink frames: " + directory + "\n");
    });
    for (const [columns, rows] of [
      [80, 24],
      [40, 16],
    ] as const) {
      const f = await mounted(columns, rows);
      try {
        const matrix = f.frame();
        expect(matrix.replace(/\s/g, "")).toContain("i浓度");
        expect(matrix.replace(/\s/g, "")).toContain("Enter任务");
        await f.press("i");
        await f.replace({ ...snapshot(), phase: "disconnected" });
        const head = f.frame();
        expect(head).toContain("上次快照详情");
        expect(head).toContain("daemon 已断开");
        if (columns === 40)
          expect(f.current().model.swarmDetailViewport?.maxStart).toBeGreaterThan(0);
        await f.press("", key({ end: true }));
        const tail = f.frame();
        expect(tail.replace(/\s/g, "")).toContain("success：有效浓度90·有效条数5");
        expect(tail).toContain("保留原草稿");
        for (const [part, frame] of [
          ["head", head],
          ["tail", tail],
        ] as const) {
          expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
          expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true);
          expect(Buffer.byteLength(frame)).toBeLessThan(16 * 1024);
          await writeFile(join(directory, `${columns}x${rows}-${part}.txt`), frame, { flag: "wx" });
        }
      } finally {
        await f.close();
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  [80, 24],
  [40, 16],
] as const)(
  "renders ASCII swarm navigation at %sx%s while retaining original content",
  async (columns, rows) => {
    vi.stubEnv("NO_COLOR", "1");
    let f: Awaited<ReturnType<typeof mounted>> | undefined;
    try {
      f = await mounted(columns, rows, true);
      const matrix = f.frame();
      expect(matrix.replace(/\s/g, "")).toContain("isignals|Entertask");
      expect(matrix.replace(/\s/g, "")).toContain("Tabmain");
      expect(matrix).toMatch(/> task-a +1 2 3 3 4/u);
      await f.press("i");
      const detail = f.frame();
      expect(detail).toContain("Title 原任务数值");
      expect(detail).toContain("trail intensity 10 | count 1");
      await f.press("", key({ end: true }));
      expect(f.frame()).toContain("success intensity 90 | count 5");
      await f.press("", key({ escape: true }));
      await f.press("", key({ tab: true }));
      await f.replace({
        ...snapshot(),
        ants: [
          {
            id: "ant-original",
            caste: "worker",
            status: "running",
            depth: 1,
            agentPath: "/worker/original",
            spawnedAt: 0,
            lastActiveAt: 0,
            detail: "现场备注",
          },
        ],
      });
      const main = f.frame();
      expect(main).toContain("> * running | ant-original");
      expect(main.replace(/\s/g, "")).toContain("Tabmatrix");
      if (columns === 40) expect(main).toContain("~");
      await f.press("", key({ return: true }));
      const ant = f.frame();
      expect(ant).toContain("Path /worker/original");
      expect(ant).toContain("Activity 现场备注");
      const directory = await mkdtemp(join(tmpdir(), `codant-swarm-ascii-${columns}x${rows}-`));
      for (const [part, frame] of [
        ["main", main],
        ["matrix", matrix],
        ["signals", detail],
        ["agent", ant],
      ]) {
        expect(frame).toContain("保留原草稿");
        expect(frame).toContain("Esc");
        expect(frame.replace(/保留原草稿|原任务数值|另一任务|现场备注/gu, "")).not.toMatch(
          /[^\u0000-\u007f]/u,
        );
        expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true);
        await writeFile(join(directory, `${part}.txt`), frame, { flag: "wx" });
      }
      process.stdout.write("Preserved swarm ASCII frames: " + directory + "\n");
    } finally {
      try {
        await f?.close();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  },
);

it("keeps the ASCII matrix and disconnected details readable at the minimum supported width", async () => {
  const f = await mounted(24, 16, true);
  try {
    const matrix = f.frame();
    expect(matrix).toContain("D=doubt A=alarm");
    expect(matrix).toContain("S=success");
    expect(matrix).toContain("> task-a");
    await f.press("i");
    await f.replace({ ...snapshot(), phase: "disconnected" });
    const frame = f.frame();
    expect(frame).toMatch(/Swarm \| Last snapshot\s*~/u);
    expect(frame).toContain("Daemon disconnected");
    expect(frame).toContain("Esc");
    expect(frame.split("\n").every((line) => stringWidth(line) <= 24)).toBe(true);
    const directory = await mkdtemp(join(tmpdir(), "codant-swarm-ascii-24x16-"));
    await writeFile(join(directory, "matrix.txt"), matrix, { flag: "wx" });
    await writeFile(join(directory, "disconnected.txt"), frame, { flag: "wx" });
    process.stdout.write("Preserved minimum-width swarm ASCII frames: " + directory + "\n");
  } finally {
    await f.close();
  }
});
