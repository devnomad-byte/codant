/** DDD20 A：中断 UX——busy 文案状态机清空 + system 提示行通道（纯函数）。 */
import { describe, expect, it } from "vitest";

import { nextPhase } from "../../src/tui/daemon-state.js";
import { applyTuiEvent } from "../../src/tui/messages.js";

describe("W-U1 中断 UX", () => {
  it("nextPhase：turn/interrupted → undefined（busy 清空，回输入态）", () => {
    expect(
      nextPhase({ type: "turn/interrupted", sessionId: "s", turnId: "t", seq: 1, at: 1 }),
    ).toBeUndefined();
  });

  it("system 类 TuiDaemonEvent 不走投影器（提示行由 root addMessage 直加）——投影器保持无操作", () => {
    const prev = applyTuiEvent([], {
      kind: "assistant-final",
      turnId: "t1",
      text: "已有内容",
    });
    const next = applyTuiEvent(prev, {
      kind: "system",
      text: "── 轮次已中断（可继续对话）──",
    });
    expect(next).toHaveLength(prev.length); // 投影器无操作；中断提示行的渲染职责在 root 层
  });
});
