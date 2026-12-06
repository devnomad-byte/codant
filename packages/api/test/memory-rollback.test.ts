/** DDD19 E 组：memory/rollback 受保护契约——schema/能力目录/响应形状（纯函数）。 */
import { describe, expect, it } from "vitest";

import {
  CAPABILITIES,
  memoryRollbackParamsSchema,
  memoryRollbackResponseSchema,
} from "../src/protocol.js";

describe("W-HE3 memory/rollback 契约", () => {
  it("CAPABILITIES 含 memory/rollback", () => {
    expect(CAPABILITIES).toContain("memory/rollback");
  });

  it("params：cardId 必填非空", () => {
    expect(memoryRollbackParamsSchema.parse({ cardId: "mem-abc" })).toEqual({ cardId: "mem-abc" });
    expect(memoryRollbackParamsSchema.safeParse({}).success).toBe(false);
    expect(memoryRollbackParamsSchema.safeParse({ cardId: "" }).success).toBe(false);
    expect(memoryRollbackParamsSchema.safeParse({ cardId: "x", extra: 1 }).success).toBe(false);
  });

  it("response：restored（带 restoredId）/removed/reason 失败三形态", () => {
    expect(
      memoryRollbackResponseSchema.parse({ ok: true, action: "restored", restoredId: "mem-1" }),
    ).toMatchObject({ ok: true, action: "restored" });
    expect(memoryRollbackResponseSchema.parse({ ok: true, action: "removed" })).toEqual({
      ok: true,
      action: "removed",
    });
    expect(
      memoryRollbackResponseSchema.parse({
        ok: false,
        action: "restored",
        reason: "手写记忆受保护，拒绝回滚",
      }),
    ).toMatchObject({ ok: false });
    expect(memoryRollbackResponseSchema.safeParse({ ok: true, action: "bogus" }).success).toBe(
      false,
    );
  });
});
