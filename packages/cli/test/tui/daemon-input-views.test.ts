import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

import type * as InputViewClient from "@codant/api/session-input-view-client";
import type { SessionInputViewWire } from "@codant/api/session-input-view-protocol";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";

const mocked = vi.hoisted(() => ({ observe: vi.fn() }));
vi.mock("@codant/api/session-input-view-client", async (importOriginal) => ({
  ...(await importOriginal<typeof InputViewClient>()),
  observeSessionInputViews: mocked.observe,
}));
import { TuiInputViews, type InputViewBudget } from "../../src/tui/daemon-input-views.js";

const metadata: SessionInputViewWire = {
  recordId: "11111111-1111-4111-8111-111111111111",
  taskId: "task",
  turnId: "turn",
  generation: 1,
  submissionId: "submission",
  version: 1,
  units: 4,
  available: true,
  sha256: "a".repeat(64),
  imageCount: 0,
  fileCount: 0,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function client() {
  const emitter = new EventEmitter();
  const connection = {};
  const fake = Object.assign(emitter, {
    connected: true,
    connectionIdentity: connection,
    instanceId: "daemon",
    inputQueue: undefined,
    call: vi.fn(),
    retireConnection: vi.fn(),
  }) as unknown as TuiDaemonClient;
  return { fake, connection };
}

function observer(read: () => Promise<string>): InputViewClient.SessionInputViewObserver {
  return {
    sessionId: "session",
    subscriptionId: "subscription",
    epoch: "epoch",
    read,
    refresh: async () => undefined,
    close: async () => undefined,
  };
}

beforeEach(() => {
  mocked.observe.mockReset();
});

it("transfers an in-flight read to the new observer without the old owner clearing it", async () => {
  const { fake, connection } = client();
  const firstRead = deferred<string>(),
    secondRead = deferred<string>();
  const budget: InputViewBudget = { records: new Map(), units: 0 };
  const firstEvents: TuiDaemonEvent[] = [],
    secondEvents: TuiDaemonEvent[] = [];
  mocked.observe
    .mockImplementationOnce(
      async (_connection, _session, handlers: InputViewClient.SessionInputViewHandlers) => {
        handlers.input(metadata, "epoch", "snapshot");
        return observer(() => firstRead.promise);
      },
    )
    .mockImplementationOnce(
      async (_connection, _session, handlers: InputViewClient.SessionInputViewHandlers) => {
        handlers.input(metadata, "epoch", "snapshot");
        return observer(() => secondRead.promise);
      },
    );
  const first = new TuiInputViews(
    fake,
    "session",
    "daemon",
    connection,
    () => true,
    () => true,
    () => false,
    (event) => firstEvents.push(event),
    true,
    budget,
    [],
  );
  await first.start();
  first.stop();
  const second = new TuiInputViews(
    fake,
    "session",
    "daemon",
    connection,
    () => true,
    () => true,
    () => false,
    (event) => secondEvents.push(event),
    true,
    budget,
    [],
  );
  await second.start();
  firstRead.resolve("old!");
  await Promise.resolve();
  expect(budget.records.get(metadata.recordId)?.reader).toBeDefined();
  secondRead.resolve("new!");
  await vi.waitFor(() =>
    expect(secondEvents).toContainEqual({
      kind: "user-input-content",
      recordId: metadata.recordId,
      text: "new!",
    }),
  );
  expect(firstEvents.some((event) => event.kind === "user-input-content")).toBe(false);
  expect(budget.records.get(metadata.recordId)?.delivered).toBe(true);
  second.stop();
});

it("activates a recovered snapshot only by the original observed turn and bounds automatic reads", async () => {
  const { fake, connection } = client();
  const events: TuiDaemonEvent[] = [];
  const read = vi.fn(async () => "text");
  mocked.observe.mockImplementation(
    async (_connection, _session, handlers: InputViewClient.SessionInputViewHandlers) => {
      handlers.input(metadata, "epoch", "snapshot");
      handlers.input(
        {
          ...metadata,
          recordId: "22222222-2222-4222-8222-222222222222",
          taskId: "large-task",
          turnId: "large-turn",
          units: 300000,
        },
        "epoch",
        "live",
      );
      return observer(read);
    },
  );
  const view = new TuiInputViews(
    fake,
    "session",
    "daemon",
    connection,
    () => true,
    () => true,
    () => false,
    (event) => events.push(event),
    false,
    { records: new Map(), units: 0 },
    ["turn"],
  );
  await view.start();
  await vi.waitFor(() =>
    expect(events).toContainEqual({
      kind: "user-input-content",
      recordId: metadata.recordId,
      text: "text",
    }),
  );
  expect(
    events.some(
      (event) =>
        event.kind === "user-input-start" &&
        event.recovered === true &&
        event.identity.turnId === "turn",
    ),
  ).toBe(true);
  expect(events).toContainEqual({
    kind: "user-input-content",
    recordId: "22222222-2222-4222-8222-222222222222",
    reason: "budget",
  });
  expect(read).toHaveBeenCalledOnce();
  view.stop();
});
