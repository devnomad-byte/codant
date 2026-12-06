import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SessionManager } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";

import { createDesktopClient } from "../src/desktop-client.js";
import {
  desktopGrantParamsSchema,
  desktopRevokeParamsSchema,
  desktopTargetsParamsSchema,
} from "../src/desktop-protocol.js";
import { DesktopRuntime } from "../src/desktop-runtime.js";

// Real wire client and runtime; only transport and the resident-session lookup are RAM.
// No helper is acquired, and no process, screen, clipboard or filesystem is touched.
describe("WIKI125 original desktop session identity", () => {
  it.each([
    `chat-${Date.now().toString(36)}-${randomUUID()}`,
    "chat-retained-legacy-session",
    "exec-retained-legacy-session",
    randomUUID(),
  ])("preserves the original %s session in requests and responses", async (sessionId) => {
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      expect(params.sessionId).toBe(sessionId);
      if (method === "desktop/targets")
        return { sessionId, targets: [], selected: false, truncated: false };
      if (method === "desktop/grant")
        return {
          sessionId,
          accessId: randomUUID(),
          owned: false,
          grant: {
            grantId: null,
            state: "idle",
            reason: null,
            expiresAt: null,
            remainingSeconds: 0,
            permissions: [],
            targets: [],
            inFlight: null,
          },
        };
      return { sessionId, accesses: [] };
    });
    const client = createDesktopClient({ isCurrent: () => true, supported: () => true, call });
    expect(
      (await client.targets({ sessionId, operation: "list", targetKind: "window" })).sessionId,
    ).toBe(sessionId);
    expect(
      (
        await client.grant({
          sessionId,
          request: {
            scope: "session",
            permissions: [{ capability: "observe", targetId: randomUUID() }],
          },
        })
      ).sessionId,
    ).toBe(sessionId);
    expect((await client.status({ sessionId })).sessionId).toBe(sessionId);
    expect((await client.revoke({ sessionId })).sessionId).toBe(sessionId);
    expect(call).toHaveBeenCalledTimes(4);
  });

  it.each(["", "x".repeat(257)])(
    "rejects malformed identity asynchronously in every public method before RPC",
    async (sessionId) => {
      const call = vi.fn(async () => undefined);
      const client = createDesktopClient({ isCurrent: () => true, supported: () => true, call });
      const actions = [
        () => client.targets({ sessionId, operation: "list", targetKind: "window" }),
        () =>
          client.grant({
            sessionId,
            request: {
              scope: "session",
              permissions: [{ capability: "observe", targetId: randomUUID() }],
            },
          }),
        () => client.status({ sessionId }),
        () => client.revoke({ sessionId }),
      ];
      for (const action of actions) {
        let pending: ReturnType<typeof action> | undefined;
        expect(() => {
          pending = action();
        }).not.toThrow();
        expect(pending).toBeInstanceOf(Promise);
        await expect(pending).rejects.toMatchObject({ name: "ZodError" });
      }
      expect(call).not.toHaveBeenCalled();
    },
  );

  it("retains strict authority UUIDs and rejects wire-supplied confirmation", () => {
    const sessionId = "chat-retained-session";
    expect(
      desktopTargetsParamsSchema.safeParse({
        sessionId,
        operation: "select",
        targetKind: "window",
        targetId: sessionId,
      }).success,
    ).toBe(false);
    expect(desktopRevokeParamsSchema.safeParse({ sessionId, accessId: sessionId }).success).toBe(
      false,
    );
    for (const request of [
      { scope: "turn", submissionId: sessionId },
      { scope: "session", permissions: [{ capability: "observe", targetId: sessionId }] },
    ])
      expect(
        desktopGrantParamsSchema.safeParse({
          sessionId,
          request: {
            permissions: [{ capability: "observe", targetId: randomUUID() }],
            ...request,
          },
        }).success,
      ).toBe(false);
    expect(
      desktopGrantParamsSchema.safeParse({
        sessionId,
        confirmed: true,
        request: {
          scope: "session",
          permissions: [{ capability: "observe", targetId: randomUUID() }],
        },
      }).success,
    ).toBe(false);
  });

  it("does not turn compatible routing IDs into an existing session or exec grant", () => {
    const originals = new Map([
      ["chat-legacy", { session: { executionOrigin: undefined } }],
      ["exec-legacy", { session: { executionOrigin: "exec" } }],
    ]);
    const sessions = {
      get: (id: string) => originals.get(id),
      status: (id: string) => {
        if (!originals.has(id)) throw new Error("original session not found");
      },
    } as unknown as SessionManager;
    const runtime = new DesktopRuntime({} as PheromoneBus, sessions);
    expect(runtime.status({}, "chat-legacy")).toEqual({ sessionId: "chat-legacy", accesses: [] });
    for (const sessionId of ["../chat-legacy", "missing", "exec-legacy"])
      expect(() => runtime.acquire({}, sessionId, () => undefined)).toThrow("原交互会话");
    expect(() => runtime.status({}, "../chat-legacy")).toThrow("original session not found");
    expect(() =>
      runtime.acquire({}, "chat-legacy", () => {
        throw new Error("original connection lost");
      }),
    ).toThrow("original connection lost");
    expect(runtime.hasActiveWork).toBe(false);
  });
});
