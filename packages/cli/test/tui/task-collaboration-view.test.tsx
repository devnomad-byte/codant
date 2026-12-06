import { createElement } from "react";
import { renderToString, type Key } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import type {
  SessionEventWire,
  TaskEvidenceResponse,
  TaskInspectResponse,
  TaskQueryRecord,
} from "@codant/api/protocol";
import type { TaskPlanResponse } from "@codant/api/task-plan-protocol";

import { PlanProjection } from "../../src/tui/plan-projection.js";
import { TaskBrowser, type TaskQueryTransport } from "../../src/tui/task-browser.js";
import { TaskPlanBrowser } from "../../src/tui/task-plans.js";
import { taskOverlayLayout } from "../../src/tui/task-view.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

const root = "5125d2e3-79c1-45d2-a929-c747be356144";
const child = "65fed31c-632e-4b8b-ad92-0a4ccb3e1e43";
const messageId = "a9c6a3cc-d2d0-492f-9e1d-c56eb6774be6";
type FoundEvidence = Extract<TaskEvidenceResponse, { status: "found" }>;

function record(text: string, seq = 62): TaskQueryRecord {
  return {
    journalSeq: seq,
    factIndex: 0,
    recordedAt: 1,
    command: "task.collaborationEvidence",
    ownerTaskId: root,
    source: "appendEvidence",
    version: 1,
    complete: true,
    recordDigest: "b".repeat(64),
    offset: 0,
    endOffset: text.length,
    recordLength: text.length,
    fragmentComplete: true,
    text,
  };
}
function fact(
  kind: "accepted" | "receipt",
  state: "model-request" | "recipient-unavailable" = "model-request",
): string {
  return JSON.stringify({
    version: 1,
    source: "host-collaboration",
    taskId: root,
    fact:
      kind === "accepted"
        ? {
            kind,
            category: "message",
            key: "synthetic-key",
            rootTaskId: root,
            senderTaskId: child,
            senderGeneration: 1,
            targetTaskId: "other-child",
            message: {
              id: messageId,
              from: "ant/a",
              to: "ant/b",
              content: "PING 测试消息",
              deliveryMode: "queue",
              sentAt: 1,
            },
            note: "受理",
          }
        : { kind, rootTaskId: root, messageId, state, at: 2, note: "投影" },
  });
}
function page(data: TaskQueryRecord[], nextCursor?: string): FoundEvidence {
  return {
    status: "found",
    source: "task-store-journal",
    version: 1,
    throughSeq: 182,
    fingerprint: "a".repeat(64),
    taskId: root,
    rootId: root,
    projectionVersion: 1,
    data,
    completePage: nextCursor === undefined,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}
function browser(
  evidence: TaskQueryTransport["evidence"],
  captureEvidence: () => TaskQueryTransport["evidence"] = () => evidence,
): TaskBrowser {
  const query = { evidence, captureEvidence } as TaskQueryTransport;
  const result = new TaskBrowser(query, () => undefined);
  const inspection = {
    status: "found",
    task: { id: root, rootTaskId: root },
  } as unknown as Extract<TaskInspectResponse, { status: "found" }>;
  result.state = {
    target: { taskId: root },
    phase: "ready",
    mode: "summary",
    inspection,
    scroll: 0,
  };
  return result;
}

it("scans at most four pages per action, keeps every matching fact in a page, and retains original paging", async () => {
  const noise = { ...record("large snapshot"), source: "task.patch" as const };
  const accepted = record(fact("accepted"));
  const receipt = record(fact("receipt"), 85);
  const mirror = { ...accepted, ownerTaskId: child };
  const evidence = vi.fn<TaskQueryTransport["evidence"]>(async ({ cursor }) => {
    switch (cursor) {
      case undefined:
        return page([noise], "c1");
      case "c1":
        return page([noise], "c2");
      case "c2":
        return page([noise], "c3");
      case "c3":
        return page([noise], "c4");
      case "c4":
        return page([noise, accepted, mirror, receipt], "c5");
      case "c5":
        return page([]);
      default:
        throw new Error("unexpected cursor");
    }
  });
  const subject = browser(evidence);
  await subject.showEvidence("collaboration");
  expect(evidence).toHaveBeenCalledTimes(4);
  expect(subject.state.collaborationPages).toBe(4);
  expect(subject.state.evidence).toMatchObject({ data: [], nextCursor: "c4" });
  expect(taskOverlayLayout(subject.state, 80, 24).lines.join("\n")).toContain("按 n 继续扫描");
  await subject.page(1);
  expect(evidence).toHaveBeenCalledTimes(5);
  expect(subject.state.evidence).toMatchObject({ data: [accepted, receipt], nextCursor: "c5" });
  await subject.page(-1);
  expect(evidence).toHaveBeenCalledTimes(5);
  expect(subject.state.evidence).toMatchObject({ data: [], nextCursor: "c4" });
  await subject.showEvidence("evidence");
  expect(subject.state.evidence).toMatchObject({ data: [noise], nextCursor: "c1" });
});

it("does not mix roots, repeat a cursor, or query an old page after disconnection", async () => {
  const wrongRoot = browser(async () => ({ ...page([]), rootId: child }));
  await wrongRoot.showEvidence("collaboration");
  expect(wrongRoot.state.phase).toBe("failed");
  expect(wrongRoot.state.error).toContain("身份或固定水位");

  const looping = vi.fn<TaskQueryTransport["evidence"]>(async () => page([], "same"));
  const subject = browser(looping);
  await subject.showEvidence("collaboration");
  expect(looping).toHaveBeenCalledTimes(2);
  expect(subject.state.error).toContain("游标未向前推进");
  subject.disconnected();
  await subject.showEvidence("collaboration");
  await subject.page(1);
  expect(looping).toHaveBeenCalledTimes(2);
});

it("keeps the confirmed page when a later page contradicts the fixed source", async () => {
  let count = 0;
  const subject = browser(async () => {
    count++;
    if (count === 1) return page([record(fact("accepted"))], "c1");
    if (count === 2)
      return {
        status: "not-found",
        source: "task-store-journal",
        version: 1,
        throughSeq: 182,
        fingerprint: "a".repeat(64),
        reason: "missing",
      };
    return { status: "unsupported", source: "unavailable", observedAt: 3, reason: "unavailable" };
  });
  await subject.showEvidence("collaboration");
  const confirmed = subject.state.evidence;
  await subject.page(1);
  expect(subject.state.phase).toBe("failed");
  expect(subject.state.evidence).toBe(confirmed);
  expect(subject.state.error).toContain("固定水位前后不一致");
  await subject.page(1);
  expect(subject.state.phase).toBe("unsupported");
  expect(subject.state.evidence).toBe(confirmed);
});

it("retains the last empty page and its cursor when an initial scan fails midway", async () => {
  let count = 0;
  const subject = browser(async ({ cursor }) => {
    count++;
    if (count === 1) return page([], "c1");
    if (count === 2)
      return { status: "unsupported", source: "unavailable", observedAt: 3, reason: "unavailable" };
    expect(cursor).toBe("c1");
    return page([record(fact("accepted"))]);
  });
  await subject.showEvidence("collaboration");
  expect(subject.state.phase).toBe("unsupported");
  expect(subject.state.evidence).toMatchObject({ data: [], nextCursor: "c1" });
  await subject.page(1);
  expect(subject.state.phase).toBe("ready");
  expect(subject.state.evidence).toMatchObject({ data: [{ journalSeq: 62 }] });
});

it("continues through the captured reader and refuses a replacement connection", async () => {
  let owner = 1;
  const dynamic = vi.fn<TaskQueryTransport["evidence"]>(async () => page([]));
  const captured = vi.fn<TaskQueryTransport["evidence"]>(async ({ cursor }) => {
    if (owner !== 1) throw new Error("查询连接已变化；请重连后按原 ID 查询。");
    return cursor === undefined ? page([record(fact("accepted"))], "c1") : page([]);
  });
  const subject = browser(dynamic, () => captured);
  await subject.showEvidence("collaboration");
  const confirmed = subject.state.evidence;
  owner = 2;
  await subject.page(1);
  expect(dynamic).not.toHaveBeenCalled();
  expect(subject.state.phase).toBe("failed");
  expect(subject.state.error).toContain("连接已变化");
  expect(subject.state.evidence).toBe(confirmed);
});

it("waits for the original cancelled read before starting a new owner's scan", async () => {
  let release: ((value: TaskEvidenceResponse) => void) | undefined;
  const evidence = vi.fn<TaskQueryTransport["evidence"]>(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const subject = browser(evidence);
  const old = subject.showEvidence("collaboration");
  subject.cancel();
  const replacement = browser(evidence).state;
  subject.state = replacement;
  const next = subject.showEvidence("collaboration");
  expect(evidence).toHaveBeenCalledTimes(1);
  expect(subject.state.error).toContain("等待上一条");
  const pendingFrame = renderToString(
    createElement(TuiView, { model: fitScreenModel(screen(subject, 40)), accent: undefined }),
    { columns: 40 },
  );
  expect(pendingFrame).toContain("正在查询");
  expect(pendingFrame).not.toContain("m通信");
  const firstRelease = release;
  if (!firstRelease) throw new Error("missing original request");
  firstRelease(page([record(fact("accepted"))]));
  await old;
  await vi.waitFor(() => expect(evidence).toHaveBeenCalledTimes(2));
  if (!release) throw new Error("missing replacement request");
  release(page([record(fact("receipt"), 85)]));
  await next;
  expect(subject.state.evidence).toMatchObject({ data: [{ journalSeq: 85 }] });
});

function screen(subject: TaskBrowser, columns: number): ScreenProps {
  return {
    layout: computeLayout({ columns, rows: 24, hasMessages: true }),
    ascii: true,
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
    compactCount: 0,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    swarmOpen: true,
    taskQuery: subject.state,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
}

it("keeps the task plan visible and pageable in a 24-column terminal", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const subject = browser(async () => page([]));
  const planText = "SOURCE PLAN: preserve original steps";
  subject.state = {
    ...subject.state,
    plan: {
      taskId: root,
      phase: "ready",
      observation: "unavailable",
      confirmed: { key: "confirmed", text: planText, relation: "current", proof: "confirmed" },
    },
  };
  subject.handleKey("l", {} as Key);
  expect(subject.state.mode).toBe("plan");

  for (const ascii of [true, false]) {
    const narrowScreen = () =>
      fitScreenModel({
        ...screen(subject, 24),
        layout: computeLayout({ columns: 24, rows: 10, hasMessages: true }),
        ascii,
      });
    const model = narrowScreen();
    expect(model.swarmDetailViewport).toMatchObject({ start: 0 });
    expect(model.normalInputVisible).toBeUndefined();
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 24,
    });
    expect(frame).toContain(ascii ? "Task | Plan" : "任务 · plan");
    expect(frame).toContain("Esc");
    expect(frame).toContain("PgUp/PgDn");
    expect(frame).toMatchSnapshot(ascii ? "24x10 ASCII" : "24x10 Chinese");

    subject.handleKey("", { pageDown: true } as Key, model.swarmDetailViewport);
    expect(narrowScreen().swarmDetailViewport?.start).toBeGreaterThan(0);
    subject.handleKey("", { end: true } as Key, narrowScreen().swarmDetailViewport);
    const last = narrowScreen();
    expect(last.swarmDetailViewport?.start).toBe(last.swarmDetailViewport?.maxStart);
    expect(
      renderToString(createElement(TuiView, { model: last, accent: undefined }), { columns: 24 }),
    ).toContain("SOURCE PLAN:");
    subject.handleKey("", { home: true } as Key, last.swarmDetailViewport);

    const wide = taskOverlayLayout(subject.state, 79, 24, ascii).lines.join("\n");
    expect(wide).toContain(ascii ? "Task plan query finished." : "本次任务计划查询已结束。");
    expect(wide).toContain(planText);
  }
  const pending = taskOverlayLayout(
    { ...subject.state, plan: { taskId: root, phase: "pending", observation: "observing" } },
    110,
    24,
    true,
  ).lines.join("\n");
  expect(pending).toContain("Source separate from the current session");
  expect(pending).toContain("awaiting matching confirmation from the host");
  expect(pending).toContain("stops observation without cancelling the task");

  const plans = new TaskPlanBrowser(undefined, () => {});
  const opening = plans.open(root);
  plans.disconnected();
  await opening;
  const disconnected = { ...subject.state, plan: plans.state };
  expect(taskOverlayLayout(disconnected, 110, 24, true).lines.join("\n")).toContain(
    "Reconnect and press r to read the task plan.",
  );
  const disconnectedChinese = taskOverlayLayout(disconnected, 110, 24).lines.join("\n");
  expect(disconnectedChinese).toContain("重连后按 r 读取原任务计划");
  expect(disconnectedChinese).not.toContain("保留上次完整计划");
});

it("scrolls the task plan up immediately after enlarging the terminal", () => {
  vi.stubEnv("NO_COLOR", "1");
  const subject = browser(async () => page([]));
  const text = Array.from({ length: 24 }, (_, index) => `Original step ${index}`).join("\n");
  subject.state = {
    ...subject.state,
    plan: {
      taskId: root,
      phase: "ready",
      observation: "unavailable",
      confirmed: { key: "confirmed", text, relation: "current", proof: "confirmed" },
    },
  };
  subject.handleKey("l", {} as Key);
  const model = (columns: number, rows: number) =>
    fitScreenModel({
      ...screen(subject, columns),
      layout: computeLayout({ columns, rows, hasMessages: true }),
    });
  subject.handleKey("", { end: true } as Key, model(32, 11).swarmDetailViewport);

  const enlarged = () => model(110, 16);
  const viewport = enlarged().swarmDetailViewport;
  expect(viewport?.start).toBeLessThan(subject.state.scroll);
  subject.handleKey("", { upArrow: true } as Key, viewport);
  const frame = renderToString(createElement(TuiView, { model: enlarged(), accent: undefined }), {
    columns: 110,
  });
  expect(frame.match(/^Original step \d+/gmu)).toMatchInlineSnapshot(`
    [
      "Original step 13",
      "Original step 14",
      "Original step 15",
      "Original step 16",
      "Original step 17",
      "Original step 18",
      "Original step 19",
      "Original step 20",
      "Original step 21",
      "Original step 22",
    ]
  `);
});

it("renders ASCII task plan and compaction states with original source text", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const identity = {
    schemaVersion: 1,
    revision: 1,
    taskId: root,
    rootTaskId: root,
    attempt: 0,
    agentId: "ant-a",
    generation: 1,
    sourceRecord: { recordId: "00000000-0000-4000-8000-000000000001", toolCallId: "plan-call" },
  } as const;
  const explanation = "原说明，保持原文";
  const base = {
    status: "found",
    taskId: root,
    rootTaskId: root,
    source: "task-store-journal",
    version: 1,
    throughSeq: 3,
    fingerprint: "a".repeat(64),
    rawBytes: 768,
  } as const;
  let response: TaskPlanResponse = {
    ...base,
    state: "confirmed",
    confirmed: {
      identity,
      factSHA256: "b".repeat(64),
      relation: "current",
      event: { turnId: "task-1", seq: 2, at: 1 },
      data: [
        { step: "完成一步", status: "completed" },
        { step: "Step in progress", status: "in_progress" },
        { step: "待确认事项", status: "pending" },
      ],
      offset: 0,
      endOffset: 3,
      totalSteps: 3,
      explanation: {
        text: explanation,
        offset: 0,
        endOffset: explanation.length,
        totalLength: explanation.length,
        complete: true,
      },
      redacted: false,
    },
  };
  const read = async () => response;
  let receive: ((event: SessionEventWire) => void) | undefined;
  let taskEnded: (() => void) | undefined;
  const plans = new TaskPlanBrowser(
    () => ({
      supported: true,
      current: () => true,
      read,
      observe: async (onEvent, _disconnected, onEnd) => {
        receive = onEvent;
        taskEnded = onEnd;
        return true;
      },
      close: async () => {},
    }),
    () => {},
  );
  await plans.open(root);
  if (!receive || !taskEnded) throw new Error("Task observation did not open");
  const subject = browser(async () => page([]));
  const state = () => ({ ...subject.state, mode: "plan" as const, plan: plans.state });
  const text = (ascii = true) => taskOverlayLayout(state(), 108, 25, ascii).lines.join("\n");
  expect(text()).toContain("Plan | Current confirmed | Revision 1");
  expect(text()).toContain(explanation);
  expect(text()).toContain("[x] 完成一步\n[~] Step in progress\n[ ] 待确认事项");
  expect(text(false)).toContain("当前已确认 · 版本 1");
  expect(text(false)).toContain("☑ 完成一步\n◐ Step in progress\n☐ 待确认事项");
  const sessionText: string[] = [];
  const session = new PlanProjection(
    { kind: "session", id: "session-original" },
    { current: () => true, read },
    (value) => sessionText.push(value.text),
  );
  await session.restore();
  expect(sessionText[0]).toContain("来源：会话 session-original");
  expect(sessionText[0]).toContain("☑ 完成一步");
  session.dispose();

  const event = { sessionId: root, turnId: "task-1", at: 1, antId: "ant-a" } as const;
  receive({ ...event, seq: 3, type: "compact/started" });
  expect(text()).toContain("Task compaction started");
  receive({ ...event, seq: 4, type: "compact/completed", beforeMessages: 8, keptMessages: 0 });
  expect(text()).toContain("Compacted view adopted: 8 -> 0 model messages");
  const frame = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({
        ...screen(subject, 110),
        taskQuery: state(),
      }),
      accent: undefined,
    }),
    { columns: 110 },
  );
  expect(frame).toContain("Compacted view adopted:");
  expect(frame).toContain("Plan | Current confirmed");
  expect(frame).toMatchSnapshot("ASCII task plan from source");
  receive({ ...event, seq: 5, type: "compact/failed", error: "原诊断", circuitOpen: true });
  expect(text()).toContain("Compaction failed: 原诊断 Automatic retries stopped.");
  receive({ ...event, seq: 6, type: "compact/started" });
  taskEnded();
  expect(text()).toContain("Task ended. Compaction outcome is unconfirmed.");

  response = { ...base, state: "unavailable", reason: "来源诊断原文" };
  await plans.refresh();
  expect(text()).toContain("Active ownership unknown");
  expect(text()).toContain("来源诊断原文");
  expect(text()).not.toContain("Matched host confirmation and tool result");
  plans.close();
  await plans.settle();

  const missingTrace = "原计划轨迹尚不可用；没有宿主确认，未猜测为无计划。";
  response = { ...base, rawBytes: 0, state: "unavailable", reason: missingTrace };
  await plans.open(root);
  expect(text()).toContain("Plan source unconfirmed");
  expect(text()).toContain("The original plan trace is unavailable. Plan status is unconfirmed.");
  expect(text()).not.toContain(missingTrace);
  expect(text(false)).toContain(missingTrace);
  plans.close();
  await plans.settle();

  response = {
    ...base,
    state: "legacy",
    legacy: {
      toolCallId: "legacy",
      text: "旧文本原文",
      truncated: true,
      source: "historical-tool-text",
    },
  };
  await plans.open(root);
  expect(text()).toContain("Historical tool text | No host confirmation");
  expect(text()).toContain("旧文本原文");
  expect(text()).toContain("Preview only");
  receive({
    ...event,
    seq: 7,
    type: "plan/updated",
    planIdentity: identity,
    plan: [{ step: "原实时步骤", status: "in_progress" }],
  });
  expect(text()).toContain("Live notice awaiting confirmation");
  expect(text()).toContain("[~] 原实时步骤");
  plans.close();
  await plans.settle();
});

it("shows that the original notice was not delivered in narrow ASCII and Chinese views", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const evidence = vi.fn<TaskQueryTransport["evidence"]>(async () =>
    page([record(fact("receipt", "recipient-unavailable"))]),
  );
  const subject = browser(evidence);
  subject.handleKey("m", {} as Key);
  await vi.waitFor(() => expect(subject.state.phase).toBe("ready"));

  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(screen(subject, 40)), accent: undefined }),
    { columns: 40 },
  );
  expect(frame).toContain("Root task fact | Not delivered");
  const english = taskOverlayLayout(subject.state, 120, 24, true).lines.join("\n");
  expect(english).toContain(`Not delivered (recipient unavailable) | Message ${messageId}`);
  const chinese = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({ ...screen(subject, 120), ascii: false }),
      accent: undefined,
    }),
    { columns: 120 },
  );
  expect(chinese).toContain(`未投递（接收方不可用） · 消息 ${messageId}`);
});

it("renders the real Ink message view at 40 columns and never promotes inconsistent fragments", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const evidence = vi.fn<TaskQueryTransport["evidence"]>(async (args) =>
    args.cursor === "original-next"
      ? page([record(fact("accepted"), 86)])
      : page([record(fact("receipt"), 85)], "original-next"),
  );
  const subject = browser(evidence);
  const summary = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({
        ...screen(subject, 40),
        taskQuery: { ...subject.state, phase: "loading", inspection: undefined },
      }),
      accent: undefined,
    }),
    { columns: 40 },
  );
  expect(summary).toContain("Esc back | m collaboration");
  subject.handleKey("m", {} as Key);
  await vi.waitFor(() => expect(subject.state.phase).toBe("ready"));
  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(screen(subject, 40)), accent: undefined }),
    { columns: 40 },
  );
  expect(frame).toContain("Included in model");
  expect(frame).toContain("Esc back");
  expect(frame).toContain("n/p pages");
  expect(frame).toMatchSnapshot();
  const disconnected = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({
        ...screen(subject, 40),
        taskQuery: { ...subject.state, phase: "disconnected" },
      }),
      accent: undefined,
    }),
    { columns: 40 },
  );
  expect(disconnected).toContain("Esc back | r refresh");
  expect(disconnected).not.toContain("n/p pages");
  const english = taskOverlayLayout(subject.state, 200, 40, true).lines.join("\n");
  expect(english).toContain("understanding and completion unconfirmed");
  expect(english).toContain("n continue | p previous | e all evidence");
  expect(english).toContain(messageId);
  const chinese = taskOverlayLayout(subject.state, 200, 40).lines.join("\n");
  expect(chinese).toContain("已进入模型请求（不代表理解或完成）");

  subject.handleKey("n", {} as Key);
  await vi.waitFor(() =>
    expect(subject.state.evidence).toMatchObject({ data: [{ journalSeq: 86 }] }),
  );
  expect(evidence).toHaveBeenCalledTimes(2);
  expect(evidence.mock.calls[1]?.[0]).toMatchObject({ cursor: "original-next" });
  const next = taskOverlayLayout(subject.state, 200, 40, true).lines.join("\n");
  expect(next).toContain("Root task fact | Accepted");
  expect(next).toContain("PING 测试消息");
  expect(next).toContain("p previous | e all evidence");
  subject.handleKey("p", {} as Key);
  expect(subject.state.evidence).toMatchObject({ data: [{ journalSeq: 85 }] });
  expect(evidence).toHaveBeenCalledTimes(2);

  const malicious = record(fact("receipt") + "\u202e\u001b");
  const malformed = { ...malicious, recordLength: malicious.recordLength + 1 };
  subject.state = { ...subject.state, evidence: page([malformed]) };
  const text = taskOverlayLayout(subject.state, 200, 40, true).lines.join("\n");
  expect(text).toContain("Evidence fragment, status unconfirmed");
  expect(text).toContain("\\u202e\\u001b");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u202e");
  subject.state = {
    ...subject.state,
    evidence: page([record(fact("receipt").replace('"model-request"', '"toString"'))]),
  };
  expect(taskOverlayLayout(subject.state, 200, 40, true).lines.join("\n")).toContain(
    "Collaboration evidence, status unconfirmed",
  );
});
