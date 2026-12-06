/** DDD20：中断与蚁群操作契约——schema/CAPABILITIES/事件类型（纯函数）。 */
import { describe, expect, it } from "vitest";

import {
  CAPABILITIES,
  sessionEventTypeSchema,
  sessionInterruptParamsSchema,
  sessionInterruptResponseSchema,
  swarmInterruptParamsSchema,
  swarmInterruptResponseSchema,
  swarmMessageParamsSchema,
  swarmMessageResponseSchema,
} from "../src/protocol.js";

describe("W-O1 中断/蚁群操作契约", () => {
  it("CAPABILITIES 含三个新方法", () => {
    expect(CAPABILITIES).toContain("session/interrupt");
    expect(CAPABILITIES).toContain("swarm/interrupt");
    expect(CAPABILITIES).toContain("swarm/message");
  });

  it("session/interrupt：sessionId 必填；响应 ok/status/reason", () => {
    expect(sessionInterruptParamsSchema.parse({ sessionId: "s1" })).toEqual({ sessionId: "s1" });
    expect(sessionInterruptParamsSchema.safeParse({}).success).toBe(false);
    expect(sessionInterruptResponseSchema.parse({ ok: true, status: "interrupted" })).toMatchObject(
      { ok: true },
    );
    expect(sessionInterruptResponseSchema.parse({ ok: false, reason: "会话不存在" })).toMatchObject(
      { ok: false },
    );
  });

  it("swarm/interrupt：antId 可选+urgency 枚举；interrupted 计数", () => {
    expect(swarmInterruptParamsSchema.parse({})).toEqual({});
    expect(swarmInterruptParamsSchema.parse({ antId: "a1", urgency: "urgent" })).toEqual({
      antId: "a1",
      urgency: "urgent",
    });
    expect(swarmInterruptParamsSchema.safeParse({ urgency: "bogus" }).success).toBe(false);
    expect(swarmInterruptResponseSchema.parse({ interrupted: 3 })).toEqual({ interrupted: 3 });
  });

  it("swarm/message：antId+content（≤64K）；ok 字面量", () => {
    expect(swarmMessageParamsSchema.parse({ antId: "a1", content: "hi" })).toEqual({
      antId: "a1",
      content: "hi",
    });
    expect(swarmMessageParamsSchema.safeParse({ antId: "a1", content: "" }).success).toBe(false);
    expect(
      swarmMessageParamsSchema.safeParse({ antId: "a1", content: "x".repeat(65_537) }).success,
    ).toBe(false);
    expect(swarmMessageResponseSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(swarmMessageResponseSchema.safeParse({ ok: false }).success).toBe(false);
  });

  it("事件类型表含 turn/interrupted（一等终态）", () => {
    expect(sessionEventTypeSchema.parse("turn/interrupted")).toBe("turn/interrupted");
  });
});
