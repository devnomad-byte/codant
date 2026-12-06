import { describe, expect, it } from "vitest";

import { INITIAL_PANEL_STATE, panelReducer } from "../src/state.js";

describe("DDD31 B3：面板状态机", () => {
  it("工具步骤与完成不预判执行或结束原轮", () => {
    let state = panelReducer(INITIAL_PANEL_STATE, { type: "send-user", text: "测试" });
    state = panelReducer(state, {
      type: "session-event",
      event: { type: "tool/started", tool: "write_file" },
    });
    expect(state.phase).toBe("正在处理工具 write_file");
    state = panelReducer(state, { type: "session-event", event: { type: "tool/completed" } });
    expect(state).toMatchObject({ busy: true, phase: "蚁群工作中" });
    state = panelReducer(state, { type: "session-event", event: { type: "turn/completed" } });
    state = panelReducer(state, { type: "session-event", event: { type: "tool/started" } });
    state = panelReducer(state, { type: "session-event", event: { type: "tool/completed" } });
    expect(state.busy).toBe(false);
    expect(state.phase).toBeUndefined();
  });

  it("桥状态→文案（未连接引导语）", () => {
    const s = panelReducer(INITIAL_PANEL_STATE, { type: "bridge-status", status: "disconnected" });
    expect(s.connected).toBe(false);
    expect(s.statusText).toContain("codant serve --ide");
    const c = panelReducer(s, { type: "bridge-status", status: "connected" });
    expect(c.connected).toBe(true);
  });

  it("会话事件链：turn/started→plan/updated→turn/completed（reply 入流+busy 清）", () => {
    let s = panelReducer(INITIAL_PANEL_STATE, { type: "session-started", sessionId: "s1" });
    s = panelReducer(s, { type: "send-user", text: "干活" });
    expect(s.busy).toBe(true);
    s = panelReducer(s, { type: "session-event", event: { type: "turn/started" } });
    s = panelReducer(s, {
      type: "session-event",
      event: {
        type: "plan/updated",
        plan: [
          { step: "一", status: "completed" },
          { step: "二", status: "in_progress" },
        ],
      },
    });
    expect(s.messages.at(-1)?.text).toContain("☑ 一");
    expect(s.messages.at(-1)?.text).toContain("◐ 二");
    s = panelReducer(s, {
      type: "session-event",
      event: { type: "turn/completed", reply: "完成回复" },
    });
    expect(s.busy).toBe(false);
    expect(s.messages.at(-1)?.text).toBe("完成回复");
  });

  it("审批：请求→卡就位；resolved→清", () => {
    let s = panelReducer(INITIAL_PANEL_STATE, {
      type: "approval-request",
      request: { approvalId: "a1", tool: "write_file", path: "src/x.ts" },
    });
    expect(s.approval?.tool).toBe("write_file");
    s = panelReducer(s, { type: "approval-resolved" });
    expect(s.approval).toBeUndefined();
  });

  it("turn/failed→错误行+busy 清；消息窗 200 上限", () => {
    let s = INITIAL_PANEL_STATE;
    s = panelReducer(s, { type: "send-user", text: "x" });
    s = panelReducer(s, { type: "session-event", event: { type: "turn/failed", error: "boom" } });
    expect(s.busy).toBe(false);
    expect(s.messages.some((m) => m.text.includes("boom"))).toBe(true);
    for (let i = 0; i < 260; i += 1) {
      s = panelReducer(s, { type: "reply", text: `r${String(i)}` });
    }
    expect(s.messages.length).toBe(200);
  });
});
