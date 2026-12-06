import { expect, it } from "vitest";
import {
  ConnectionProtocol,
  initializeDesktopResponseSchema,
} from "../src/protocol-initialization.js";
import { desktopGrantParamsSchema } from "../src/desktop-protocol.js";
import { createDesktopClient } from "../src/desktop-client.js";
import { SessionLifecycleRequests } from "../src/session-lifecycle-rpc.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

const sessionId = "22222222-2222-4222-8222-222222222222";
/** Entire transport/runtime boundary is RAM; no sockets, models, native or filesystem are created. */
it("requires explicit desktop negotiation and rejects wire-supplied confirmation", async () => {
  const messages: unknown[] = [];
  const protocol = new ConnectionProtocol({
    instanceId: "RAM-instance",
    available: () => ({
      desktop: true,
      runtime: true,
      history: false,
      shutdown: false,
      submission: true,
      queries: false,
      inputQueue: true,
      permissionCeiling: true,
    }),
    connectApprovals: () => undefined,
    onInitialized: () => undefined,
    send: (value) => {
      messages.push(value);
      return true;
    },
    fail: (_id, _code, message) => {
      throw new Error(message);
    },
    failOperation: (_id, error) => {
      throw error;
    },
  });
  protocol.initialize("init", {
    protocolVersion: "0.14",
    requestPermissionCeiling: true,
    nonInteractive: false,
    requestDesktop: true,
  });
  const envelope = messages[0] as { result: unknown };
  const result = initializeDesktopResponseSchema.parse(envelope.result);
  expect(result.capabilities).toContain("desktop/grant");
  expect(protocol.desktopEnabled).toBe(true);
  expect(
    desktopGrantParamsSchema.safeParse({
      sessionId,
      confirmed: true,
      request: {
        scope: "session",
        permissions: [{ capability: "observe", targetId: sessionId }],
      },
    }).success,
  ).toBe(false);
  let calls = 0;
  const client = createDesktopClient({
    supported: () => false,
    isCurrent: () => true,
    call: async () => {
      calls++;
      throw new Error("must not send unsupported call");
    },
  });
  await expect(client.status({ sessionId })).rejects.toThrow("不支持宿主访问");
  expect(calls).toBe(0);
});

it("another connection's session exit revokes every original desktop owner before retiring the session", async () => {
  const steps: string[] = [];
  let release!: () => void;
  const closing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = {
    desktop: {
      revoke: (id: string, access: string | undefined, wait: boolean) => {
        expect([id, access, wait]).toEqual([sessionId, undefined, true]);
        steps.push("all-original-owners-revoked");
        return closing;
      },
    },
    sessions: {
      get: () => undefined,
      exit: async () => {
        steps.push("session-exit");
      },
    },
  } as unknown as ScoutRuntimeLike;
  const pending: Promise<void>[] = [];
  const requests = new SessionLifecycleRequests({
    runtime,
    protocolVersion: "0.13",
    startupMode: undefined,
    selectSession: () => undefined,
    run: (operation) => {
      pending.push(operation());
    },
    send: () => true,
    fail: (_id, _code, message) => {
      throw new Error(message);
    },
    failOperation: (_id, error) => {
      throw error;
    },
    notifyStorageFailure: () => undefined,
    releaseSession: () => {
      steps.push("requesting-client-detached");
    },
  });
  try {
    expect(requests.handle("exit", "session/exit", { sessionId })).toBe(true);
    expect(steps).toEqual(["all-original-owners-revoked"]);
    release();
    await Promise.all(pending);
    expect(steps).toEqual([
      "all-original-owners-revoked",
      "session-exit",
      "requesting-client-detached",
    ]);
  } finally {
    release();
    await Promise.allSettled(pending);
  }
});
