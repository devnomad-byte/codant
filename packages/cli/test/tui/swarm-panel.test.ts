/**
 * DDD17 C/D/E 组测试：TUI 压缩可见性与蚁群面板（U09-U21）。
 * 用户约束：不在本机执行（云电脑跑）；纯渲染/纯函数断言，零命令执行。
 */
import { describe, expect, it } from "vitest";

import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";
import { applyTuiEvent } from "../../src/tui/messages.js";
import { nextPhase } from "../../src/tui/daemon-state.js";
import type { SwarmPanelState } from "../../src/tui/daemon-types.js";
import type { SessionEventWire } from "@codant/api/protocol";

const base = {
  ascii: false,
  accent: "#0F766E",
  brandFrame: 0,
  cwd: "D:\\codant",
  version: "0.0.1",
  probe: { status: "ok" as const, at: new Date(), instanceId: "abcd1234" },
  messageScroll: 0,
  pasteMode: false,
  helpOpen: false,
  helpScroll: 0,
  statusOpen: false,
  exitConfirm: false,
  screenReader: false,
};

const swarmState: SwarmPanelState = {
  seq: 3,
  loaded: true,
  ants: [
    {
      id: "ant-1111",
      caste: "worker",
      status: "running",
      depth: 0,
      agentPath: "/queen/worker-1111",
      spawnedAt: Date.now() - 240_000,
      lastActiveAt: Date.now() - 1000,
      detail: "bash 运行中",
    },
    {
      id: "ant-2222",
      caste: "soldier",
      status: "interrupted",
      depth: 1,
      agentPath: "/queen/soldier-2222",
      spawnedAt: Date.now() - 60_000,
      lastActiveAt: Date.now() - 5000,
    },
  ],
  tasks: [{ id: "t-1", title: "修登录超时", status: "running", claimedBy: "ant-1111" }],
  pheromones: [
    { taskId: "t-1", type: "trail", effective: 45.5, count: 3 },
    { taskId: "t-1", type: "alarm", effective: 80, count: 5 },
  ],
};

function renderSwarm(overrides: Partial<ScreenProps> = {}, columns = 100): string {
  const layout = computeLayout({ columns, rows: 30, hasMessages: true });
  const width = layout.usableColumns;
  const composer = new Composer("");
  const props: ScreenProps = {
    ...base,
    layout,
    swarmOpen: true,
    swarm: swarmState,
    swarmSelectedId: "ant-1111",
    swarmView: "main",
    swarmGroup: "caste",
    messages: [{ id: 1, text: "hi", at: new Date(), kind: "user" }],
    draftLines: composer
      .visualLines(draftTextWidth(width))
      .map((l) => ({ text: l.clusters.join("") })),
    cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    ...overrides,
  };
  return fitScreenModel(props)
    .lines.map((segs) => segs.map((s) => s.text).join(""))
    .join("\n");
}

describe("U09/U11 压缩 busy 文案与事件行", () => {
  const wire = (type: string, extra: Record<string, unknown> = {}): SessionEventWire =>
    ({ sessionId: "s", turnId: "t", seq: 1, type, at: Date.now(), ...extra }) as SessionEventWire;

  it("nextPhase：压缩三态文案", () => {
    expect(nextPhase(wire("compact/started", { beforeMessages: 34, reason: "auto" }))).toContain(
      "正在压缩上下文",
    );
    expect(nextPhase(wire("compact/completed", { beforeMessages: 34, keptMessages: 8 }))).toContain(
      "34→8",
    );
    expect(nextPhase(wire("compact/failed", {}))).toBeUndefined();
  });

  it("applyTuiEvent：compact-done 插入分隔行（含条数与秒）", () => {
    const rows = applyTuiEvent([], {
      kind: "compact-done",
      beforeMessages: 34,
      keptMessages: 8,
      durationMs: 12_300,
    });
    expect(rows.at(-1)?.text).toBe("── 上下文已压缩 34→8 条 · 12.3s ──");
  });
});

describe("U20 工具行蚁名归属", () => {
  it("antLabel 存在时 [蚁名] 前缀；单蚁（无标签）保持 [工具]", () => {
    const labeled = applyTuiEvent([], {
      kind: "tool-start",
      turnId: "t1",
      tool: "bash",
      antLabel: "ant-1111",
    });
    expect(labeled.at(-1)?.text).toContain("[ant-1111] bash");
    const plain = applyTuiEvent([], { kind: "tool-start", turnId: "t1", tool: "bash" });
    expect(plain.at(-1)?.text).toContain("[工具] bash");
  });

  it("tool-end 改写带蚁名的运行行", () => {
    const started = applyTuiEvent([], {
      kind: "tool-start",
      turnId: "t1",
      tool: "bash",
      summary: "echo ok",
      antLabel: "ant-1111",
    });
    const ended = applyTuiEvent(started, {
      kind: "tool-end",
      turnId: "t1",
      tool: "bash",
      preview: "ok",
      antLabel: "ant-1111",
    });
    expect(ended.at(-1)?.toolState).toBe("done");
    expect(ended.at(-1)?.text).toContain("[ant-1111] bash echo ok");
  });
});

describe("U13-U18 蚁群面板渲染", () => {
  it("主视图：任务区+分组蚁行+信息素条（含选中标记与状态点）", () => {
    const out = renderSwarm();
    expect(out).toContain("任务（1）");
    expect(out).toContain("修登录超时");
    expect(out).toContain("worker × 1");
    expect(out).toContain("● running · ant-1111 [worker] · bash 运行中");
    expect(out).toContain("⊘ interrupted · ant-2222 [soldier]");
    expect(out).toContain("trail");
    expect(out).toContain("alarm");
  });

  it("空态分档：未连接 vs 空蚁群", () => {
    const unloaded = renderSwarm({ swarm: undefined });
    expect(unloaded).toContain("（未连接）");
    const empty = renderSwarm({
      swarm: { seq: 0, loaded: true, ants: [], tasks: [], pheromones: [] },
    });
    expect(empty).toContain("（空）还没有蚁在活动");
  });

  it("矩阵视图：任务×五类浓度档位", () => {
    const out = renderSwarm({ swarmView: "matrix" });
    expect(out).toContain("信息素矩阵");
    expect(out).toContain("█"); // alarm 80 ≥75；使用真实浓度档位。
    expect(out).toContain("·"); // 未沉积类型
  });

  it("窄屏（<80 列）：降列——仅蚁行区", () => {
    const out = renderSwarm({}, 60);
    expect(out).toContain("蚁群（2 只");
    expect(out).not.toContain("任务（1）");
  });

  it("详情浮层：Enter 的蚁详情文本", () => {
    const out = renderSwarm({ swarmDetail: "ant-1111 · worker · running · 深度0" });
    expect(out).toContain("详情");
    expect(out).toContain("ant-1111");
  });
});
