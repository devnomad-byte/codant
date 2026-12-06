/** DDD26 C：session/send images 字段契约（schema 形状/可选性/上限）。 */
import { describe, expect, it } from "vitest";

import { sessionSendParamsSchema } from "../src/protocol.js";

describe("W-I5 session/send images 契约", () => {
  it("可选字段：无 images 照常解析；有 images 解析 mime 枚举+dataB64", () => {
    expect(sessionSendParamsSchema.parse({ sessionId: "s1", text: "看图" })).toEqual({
      sessionId: "s1",
      text: "看图",
    });
    const parsed = sessionSendParamsSchema.parse({
      sessionId: "s1",
      text: "看图",
      images: [{ mime: "image/png", dataB64: "abc" }],
    });
    expect(parsed.images?.[0]).toEqual({ mime: "image/png", dataB64: "abc" });
  });

  it("非法：mime 越枚举/超 4 张/空 dataB64 拒绝", () => {
    expect(
      sessionSendParamsSchema.safeParse({
        sessionId: "s",
        text: "t",
        images: [{ mime: "image/bmp", dataB64: "x" }],
      }).success,
    ).toBe(false);
    expect(
      sessionSendParamsSchema.safeParse({
        sessionId: "s",
        text: "t",
        images: Array.from({ length: 5 }, () => ({ mime: "image/png", dataB64: "x" })),
      }).success,
    ).toBe(false);
    expect(
      sessionSendParamsSchema.safeParse({
        sessionId: "s",
        text: "t",
        images: [{ mime: "image/png", dataB64: "" }],
      }).success,
    ).toBe(false);
  });
});
