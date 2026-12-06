import { expect, it, vi } from "vitest";
import { createSessionQueueClient } from "@codant/api/session-queue-client";
import { InputQueueObserver } from "../../src/tui/input-queue-observer.js";
import type { InputQueueState } from "../../src/tui/input-queue-observer.js";
import type { TuiInputQueue } from "../../src/tui/connection-input-queue.js";

const snapshot = (mode: "confirm" | "plan") => ({
  version: 1 as const,
  sessionId: "session",
  sessionMode: mode,
  state: "active" as const,
  identity: { sessionId: "session", taskId: "task", agentId: "worker", generation: 1 },
  ceiling: "confirm" as const,
  effective: mode,
});
const page = { sessionId: "session", subscriptionId: "subscription", data: [], queueVersion: 0 };
const change = {
  sessionId: "session",
  subscriptionId: "subscription",
  queueVersion: 0,
  reason: "activity" as const,
};

it("does not publish an old permission response after an intervening notification", async () => {
  let resolve!: (value: ReturnType<typeof snapshot>) => void;
  const first = new Promise<ReturnType<typeof snapshot>>((done) => {
    resolve = done;
  });
  let reads = 0;
  const published: InputQueueState[] = [];
  const pair = {
    client: {
      supported: true,
      observe: async () => page,
      list: async () => page,
      activity: async () => ({ sessionId: "session", queueVersion: 0, guidanceOpen: false }),
      activityPermissions: () => (++reads === 1 ? first : Promise.resolve(snapshot("plan"))),
      takePendingChange: () => undefined,
      unobserve: async () => undefined,
    },
  } as unknown as TuiInputQueue;
  const observer = new InputQueueObserver(
    pair,
    "session",
    () => true,
    (state) => published.push(state),
    Promise.resolve(),
  );
  try {
    const started = observer.start();
    await vi.waitFor(() => expect(reads).toBe(1));
    resolve(snapshot("confirm"));
    queueMicrotask(() => observer.changed(change));
    await started;
    await vi.waitFor(() => expect(published.at(-1)?.permissions?.sessionMode).toBe("plan"));
    expect(published.some((state) => state.permissions?.sessionMode === "confirm")).toBe(false);
  } finally {
    await observer.close();
  }
});

it("holds a newly created observer during the original mode write", async () => {
  let mayPublish = false;
  const published: InputQueueState[] = [];
  const pair = {
    client: {
      supported: true,
      observe: async () => page,
      list: async () => page,
      activity: async () => ({ sessionId: "session", queueVersion: 0, guidanceOpen: false }),
      activityPermissions: async () => snapshot("plan"),
      takePendingChange: () => undefined,
      unobserve: async () => undefined,
    },
  } as unknown as TuiInputQueue;
  const observer = new InputQueueObserver(
    pair,
    "session",
    () => true,
    (state) => published.push(state),
    Promise.resolve(),
    "instance",
    () => mayPublish,
  );
  try {
    await observer.start();
    expect(published.at(-1)?.permissions).toBeUndefined();
    mayPublish = true;
    observer.refreshPermissions();
    await vi.waitFor(() => expect(published.at(-1)?.permissions?.sessionMode).toBe("plan"));
  } finally {
    await observer.close();
  }
});

it("treats an explicit old-daemon method-not-found as unavailable", async () => {
  const rejection = new Error("method not found");
  let calls = 0;
  const client = createSessionQueueClient({
    supportsInputQueue: true,
    interactive: true,
    isCurrent: () => true,
    call: async () => {
      calls++;
      throw rejection;
    },
    getRpcError: (error) => (error === rejection ? { code: -32601 } : undefined),
  });
  await expect(client.activityPermissions("session")).resolves.toBeUndefined();
  await expect(client.activityPermissions("session")).resolves.toBeUndefined();
  expect(calls).toBe(1);
});
