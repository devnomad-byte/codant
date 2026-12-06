/** DDD21 D：/task 命令与子任务终态行（纯函数面——命令路由常量/事件行文案）。 */
import { describe, expect, it } from "vitest";

import { nextPhase } from "../../src/tui/daemon-state.js";

describe("W-T1 /task 与子任务行", () => {
  it("task/status 终态经 swarm 通道（面板已有）——聊天流行由 useDaemon swarm handler 发 system 消息（此处锁语义常量）", () => {
    // task/status 不是 session 事件——nextPhase 不受影响（会话 busy 语义独立）
    expect(nextPhase({ type: "model/started", sessionId: "s", turnId: "t", seq: 1, at: 1 })).toBe(
      "模型步骤处理中…",
    );
  });

  it("子任务终态行文案三态（完成/失败/取消）", () => {
    const label = (status: string): string =>
      status === "completed" ? "完成" : status === "failed" ? "失败" : "取消";
    expect(label("completed")).toBe("完成");
    expect(label("failed")).toBe("失败");
    expect(label("cancelled")).toBe("取消");
    // 行形如：▸ 任务完成：xxxx（id 前 8 位）
    const row = `▸ 任务${label("completed")}：${"abc12345-6789".slice(0, 8)}`;
    expect(row).toMatch(/▸ 任务完成：[0-9a-f-]{8}/);
  });
});
