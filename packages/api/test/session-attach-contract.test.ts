import type { ZodType } from "zod";
import { expect, it } from "vitest";
import {
  CAPABILITIES,
  PROTOCOL_VERSION,
  initializeResponseSchema,
  protocolSchemas,
} from "../src/protocol.js";

it("keeps the legacy strict reader and separates the v2 attachment capabilities", () => {
  const legacy = {
    protocolVersion: "0.1",
    serverVersion: "fixture",
    instanceId: "X",
    capabilities: [...CAPABILITIES],
  };
  expect(PROTOCOL_VERSION).toBe("0.1");
  expect(initializeResponseSchema.parse(legacy)).toEqual(legacy);
  expect(
    initializeResponseSchema.safeParse({
      ...legacy,
      capabilities: [...CAPABILITIES, "session/attach"],
    }).success,
  ).toBe(false);
  const modern = Reflect.get(protocolSchemas, "initializeV2Response") as ZodType | undefined;
  expect(modern).toBeDefined();
  if (!modern) throw new Error("Missing v2 reader");
  const v2 = {
    ...legacy,
    protocolVersion: "0.2",
    capabilities: [...CAPABILITIES, "session/attach", "session/state"],
  };
  expect(modern.parse(v2)).toEqual(v2);
  expect(modern.safeParse({ ...v2, protocolVersion: "0.1" }).success).toBe(false);
  expect(modern.safeParse({ ...v2, capabilities: ["unknown"] }).success).toBe(false);
});

it("publishes strict attachment and state schemas without an idle-shaped unavailable state", () => {
  const attach = Reflect.get(protocolSchemas, "sessionAttachResponse") as ZodType | undefined;
  const state = Reflect.get(protocolSchemas, "sessionStateNotification") as ZodType | undefined;
  expect(attach).toBeDefined();
  expect(state).toBeDefined();
  if (!attach || !state) throw new Error("Missing attachment contracts");
  const idle = { sessionId: "S", status: "idle", mode: "confirm" };
  expect(attach.parse(idle)).toEqual(idle);
  expect(state.parse({ sessionId: "S", status: "unavailable" })).toEqual({
    sessionId: "S",
    status: "unavailable",
  });
  expect(attach.safeParse({ sessionId: "S", status: "unavailable" }).success).toBe(false);
  expect(state.safeParse({ ...idle, status: "unavailable" }).success).toBe(false);
  expect(attach.safeParse({ ...idle, mode: "unknown" }).success).toBe(false);
});
