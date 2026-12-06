/** DDD22 D：skills/list+skills/toggle 契约——schema/CAPABILITIES/透传（纯函数）。 */
import { describe, expect, it } from "vitest";

import {
  CAPABILITIES,
  skillsListParamsSchema,
  skillsListResponseSchema,
  skillsToggleParamsSchema,
  skillsToggleResponseSchema,
} from "../src/protocol.js";

describe("W-K6 skills RPC 契约", () => {
  it("CAPABILITIES 含两个方法", () => {
    expect(CAPABILITIES).toContain("skills/list");
    expect(CAPABILITIES).toContain("skills/toggle");
  });

  it("skills/list：workspaceRoot 必填；条目形状（name/scope/description/enabled）", () => {
    expect(skillsListParamsSchema.parse({ workspaceRoot: "D:/w" })).toEqual({
      workspaceRoot: "D:/w",
    });
    expect(skillsListParamsSchema.safeParse({}).success).toBe(false);
    expect(
      skillsListResponseSchema.parse({
        skills: [
          { name: "skill-creator", scope: "builtin", description: "创建技能", enabled: true },
        ],
      }),
    ).toMatchObject({ skills: [{ name: "skill-creator" }] });
    expect(
      skillsListResponseSchema.safeParse({ skills: [{ name: "x", scope: "bogus" }] }).success,
    ).toBe(false);
  });

  it("skills/toggle：name+enabled；ok 布尔", () => {
    expect(skillsToggleParamsSchema.parse({ name: "x", enabled: false })).toEqual({
      name: "x",
      enabled: false,
    });
    expect(skillsToggleParamsSchema.safeParse({ name: "x" }).success).toBe(false);
    expect(skillsToggleResponseSchema.parse({ ok: true })).toEqual({ ok: true });
  });
});
