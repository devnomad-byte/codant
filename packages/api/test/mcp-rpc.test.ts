/** DDD23 D：mcp/status RPC 契约（schema/CAPABILITIES）。 */
import { describe, expect, it } from "vitest";

import { CAPABILITIES, mcpStatusParamsSchema, mcpStatusResponseSchema } from "../src/protocol.js";

describe("W-M9 mcp/status 契约", () => {
  it("CAPABILITIES 含 mcp/status", () => {
    expect(CAPABILITIES).toContain("mcp/status");
  });

  it("params 空对象；响应 servers 形状（connected/failed 两态+字段）", () => {
    expect(mcpStatusParamsSchema.parse({})).toEqual({});
    expect(
      mcpStatusResponseSchema.parse({
        servers: [
          { name: "fs", transport: "stdio", status: "connected", toolCount: 3 },
          { name: "bad", transport: "http", status: "failed", toolCount: 0, error: "超时" },
        ],
      }),
    ).toMatchObject({ servers: [{ name: "fs" }, { name: "bad", error: "超时" }] });
    expect(
      mcpStatusResponseSchema.safeParse({ servers: [{ name: "x", status: "weird" }] }).success,
    ).toBe(false);
  });
});
