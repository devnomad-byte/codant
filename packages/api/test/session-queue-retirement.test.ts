import { expect, it } from "vitest";
import { ExecutionLease, SessionUnavailableError } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ConfigError } from "@codant/core/model";

// Use the actual compiled core instances also consumed by the API facade; build core first.
import { SessionPermissionModes } from "../../core/dist/ant/session-permission-modes.js";
import { SessionOperations } from "../../core/dist/ant/session-operations.js";
import type { SessionEntry } from "../../core/dist/ant/session-types.js";
import { SessionQueueObservation } from "../src/session-queue-observation.js";
import { SessionQueueFrameBudget } from "../src/session-queue-frame-budget.js";
import { SessionQueueQuery } from "../src/session-queue-query.js";
import type { SessionQueueRuntime } from "../src/session-queue-runtime.js";

type Host = ConstructorParameters<typeof SessionQueueObservation>[0];
type CoreSource = ConstructorParameters<typeof SessionPermissionModes>[0];
type Change = { sessionId: string; reason: "input" };
type Completion = (error?: Error | null) => void;

it("reports an expired original lease as unconfirmed without aborting it", () => {
  const clock = new FakeClock(100),
    bus = new PheromoneBus(clock);
  const task = bus.submit({ title: "fixture", permissionCeiling: "confirm" });
  const generation = bus.claim(task.id, "worker").generation;
  const execution = new ExecutionLease({ bus, taskId: task.id, agentId: "worker", generation });
  const controller = new AbortController();
  const entry = {
    permissionMode: "full",
    permissionModeRevision: {},
    rootTaskIds: new Set([task.id]),
  } as unknown as SessionEntry;
  const identity = { sessionId: "session", taskId: task.id, agentId: "worker", generation };
  const owner = { execution, controller, returned: false, done: Promise.resolve() };
  const modes = new SessionPermissionModes({
    signal: controller.signal,
    entries: new Map([["session", entry]]),
    exits: new Map(),
    bus,
    operations: new SessionOperations(controller.signal, () => undefined),
    turns: {
      activity: () => ({
        sessionId: "session",
        kind: "message",
        origin: "session",
        phase: "running",
        identity,
      }),
      captureTask: () => owner,
      executionMode: () => "confirm",
    } as unknown as CoreSource["turns"],
  });
  try {
    expect(modes.snapshot("session")).toMatchObject({ state: "active", effective: "confirm" });
    clock.advance(1_000_000);
    expect(modes.snapshot("session")).toMatchObject({ state: "unconfirmed" });
    expect(execution.signal.aborted).toBe(false);
  } finally {
    execution.close();
  }
});

function fixture() {
  const abort = new AbortController();
  const operations = new SessionOperations(abort.signal, (error) => {
    throw error;
  });
  const entries = new Map<string, SessionEntry>();
  const exits = new Map<string, Promise<void>>();
  // Only the permission-mode field is read. Scout/Bus/turn execution is not exercised here.
  const add = (id: string) => entries.set(id, { permissionMode: "confirm" } as SessionEntry);
  const modes = new SessionPermissionModes({
    signal: abort.signal,
    entries,
    exits,
    operations,
    bus: {} as CoreSource["bus"],
    turns: { hasEntry: () => false } as unknown as CoreSource["turns"],
  });
  const changes = new Set<(change: Change) => void>();
  const unavailable = new Set<() => void>();
  const frames = new SessionQueueFrameBudget();
  // Storage observation/journal are finite RAM ports; no SQLite, model, IO or process cleanup.
  const queue = {
    frames,
    database: {
      observeQueueChanges(callback: (change: Change) => void) {
        changes.add(callback);
        return () => changes.delete(callback);
      },
      observeUnavailable(callback: () => void) {
        unavailable.add(callback);
        return () => unavailable.delete(callback);
      },
    },
    admission: { journal: { version: () => 0, list: () => ({ queueVersion: 0, data: [] }) } },
  } as unknown as SessionQueueRuntime;
  let accessError: Error | undefined;
  let sendError: Error | undefined;
  let closed = 0;
  const writes: { value: unknown; complete: Completion }[] = [];
  const assertAccess = (id: string) => {
    if (accessError) throw accessError;
    modes.status(id);
  };
  const host: Host = {
    queue,
    sessions: {
      observe: (id: string, changed: () => void) => modes.observe(id, changed),
      activity: () => undefined,
    } as unknown as Host["sessions"],
    assertAccess,
    send(value, complete) {
      if (sendError) throw sendError;
      writes.push({ value, complete });
      return true;
    },
    close: () => closed++,
  };
  const query = new SessionQueueQuery(queue, assertAccess);
  const observer = new SessionQueueObservation(host);
  const observe = (id: string, target = observer) => {
    const response = target.observe({ sessionId: id }, query, (result) => result);
    response.complete();
    return (response.result as { subscriptionId: string }).subscriptionId;
  };
  return {
    add,
    exits,
    modes,
    operations,
    observer,
    peer: () => new SessionQueueObservation(host),
    observe,
    frames,
    writes,
    changes,
    unavailable,
    get closed() {
      return closed;
    },
    failAccess(error: Error) {
      accessError = error;
    },
    failSend(error: Error) {
      sendError = error;
    },
  };
}

it("session exit invalidates both original observers while retaining bounded ownership", () => {
  const f = fixture();
  f.add("closing");
  f.add("other");
  const peer = f.peer();
  const ownId = f.observe("closing");
  const peerId = f.observe("closing", peer);
  const otherId = f.observe("other");
  expect(f.changes.size).toBe(3);
  f.exits.set("closing", Promise.resolve());
  f.operations.notify("closing");
  expect(f.closed).toBe(0);
  expect(f.changes.size).toBe(3);
  expect(f.unavailable.size).toBe(3);
  expect(f.writes).toHaveLength(2);
  for (const write of f.writes) {
    expect(write.value).toMatchObject({
      method: "session/inputChanged",
      params: { reason: "resync" },
    });
    write.complete();
  }
  expect(f.frames.reservedBytes).toBe(0);
  expect(() => f.modes.status("closing")).toThrow(SessionUnavailableError);
  expect(() => f.observer.unobserve({ sessionId: "closing", subscriptionId: peerId })).toThrow();
  expect(() => f.observer.unobserve({ sessionId: "other", subscriptionId: ownId })).toThrow();
  f.exits.delete("closing");
  expect(f.observe("closing")).toBe(ownId);
  expect(f.observer.unobserve({ sessionId: "closing", subscriptionId: ownId })).toEqual({
    ok: true,
  });
  peer.unobserve({ sessionId: "closing", subscriptionId: peerId });
  expect(() => f.observer.unobserve({ sessionId: "closing", subscriptionId: ownId })).toThrow();
  f.operations.notify("other");
  expect(f.writes).toHaveLength(3);
  const otherWrite = f.writes[2];
  if (!otherWrite) throw new Error("missing original other-session write");
  otherWrite.complete();
  f.observer.unobserve({ sessionId: "other", subscriptionId: otherId });
  f.observer.dispose();
  peer.dispose();
  expect(f.changes.size + f.unavailable.size + f.frames.reservedBytes).toBe(0);

  const bounded = fixture();
  for (let i = 0; i < 32; i++) {
    const id = `closing-${i}`;
    bounded.add(id);
    bounded.observe(id);
    bounded.exits.set(id, Promise.resolve());
    bounded.operations.notify(id);
    bounded.writes.at(-1)?.complete();
  }
  bounded.add("overflow");
  expect(() => bounded.observe("overflow")).toThrow("32");
  expect(bounded.closed).toBe(0);
  bounded.observer.dispose();
  expect(bounded.changes.size + bounded.unavailable.size).toBe(0);
});

it("an original pending write keeps its frame until its own callback, and late failure still closes", () => {
  const f = fixture();
  f.add("closing");
  const id = f.observe("closing");
  f.operations.notify("closing");
  expect(f.frames.reservedBytes).toBeGreaterThan(0);
  f.exits.set("closing", Promise.resolve());
  f.operations.notify("closing");
  expect(f.frames.reservedBytes).toBeGreaterThan(0);
  expect(f.closed).toBe(0);
  const originalWrite = f.writes[0];
  if (!originalWrite) throw new Error("missing original pending write");
  originalWrite.complete();
  originalWrite.complete();
  expect(f.writes).toHaveLength(2);
  expect(f.writes[1]?.value).toMatchObject({
    method: "session/inputChanged",
    params: { reason: "resync" },
  });
  f.writes[1]?.complete();
  expect(f.frames.reservedBytes).toBe(0);
  expect(f.changes.size + f.unavailable.size).toBe(2);
  expect(f.closed).toBe(0);
  f.observer.unobserve({ sessionId: "closing", subscriptionId: id });
  f.observer.dispose();

  const failed = fixture();
  failed.add("late");
  const lateId = failed.observe("late");
  failed.operations.notify("late");
  failed.observer.unobserve({ sessionId: "late", subscriptionId: lateId });
  expect(failed.frames.reservedBytes).toBeGreaterThan(0);
  const lateWrite = failed.writes[0];
  if (!lateWrite) throw new Error("missing original late write");
  lateWrite.complete(new Error("original write failed"));
  expect(failed.closed).toBe(1);
  expect(failed.frames.reservedBytes).toBe(0);
});

it("unrelated configuration, mismatched session, unavailable storage and write faults remain fail-closed", () => {
  const errors = [new ConfigError("not session retirement"), new SessionUnavailableError("other")];
  for (const error of errors) {
    const f = fixture();
    f.add("live");
    f.observe("live");
    f.failAccess(error);
    f.operations.notify("live");
    expect(f.closed).toBe(1);
    expect(f.frames.reservedBytes + f.changes.size + f.unavailable.size).toBe(0);
  }
  const unavailable = fixture();
  unavailable.add("live");
  unavailable.observe("live");
  for (const callback of [...unavailable.unavailable]) callback();
  expect(unavailable.closed).toBe(1);
  const write = fixture();
  write.add("live");
  write.observe("live");
  write.failSend(new Error("write failed synchronously"));
  write.operations.notify("live");
  expect(write.closed).toBe(1);
  expect(write.frames.reservedBytes + write.changes.size + write.unavailable.size).toBe(0);
});
