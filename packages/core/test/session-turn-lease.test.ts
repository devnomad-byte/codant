import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/ant/session.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import { SessionTurnSupervisor } from "../src/ant/session-turn-supervisor.js";
import type { SessionEntry } from "../src/ant/session-types.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import { AntRegistry } from "../src/ant/registry.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { ModelClient } from "../src/model/client.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";
import type { NeutralStreamEvent, WireAdapter } from "../src/model/types.js";
import type * as Context from "../src/ant/context.js";
import type * as History from "../src/ant/history-manager.js";
import type { WorkerMessageInput } from "../src/ant/worker-types.js";

const mocks = vi.hoisted(() => ({ append: vi.fn() }));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof Context>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));
vi.mock("../src/ant/history-manager.js", async (original) => ({
  ...(await original<typeof History>()),
  appendMessage: mocks.append,
}));
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/hooks.js", async (original) => {
  const actual = await original<typeof Hooks>();
  return { ...actual, hookEngine: () => new actual.HookEngine(undefined) };
});
const managers: SessionManager[] = [];
const stores: { manager: SessionManager; store: TaskStore }[] = [];
const pendingGates = new Set<{ reject(error: unknown): void }>();
const resourceTails: { manager: SessionManager; promise: Promise<unknown> }[] = [];
const finalOwners: {
  supervisor: SessionTurnSupervisor;
  physical: { closed: boolean };
  doneSettled: boolean;
  running?: Promise<string>;
  done?: Promise<unknown> | undefined;
  resource: {
    original: Promise<void>;
    closed: Promise<void>;
    confirm: (() => void) | undefined;
  };
  outcome?: unknown;
}[] = [];
const originalAppend = SessionHistoryWriter.prototype.append;
let blockedCleanup: AggregateError | undefined;
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    finalOwners.some(
      (owner) => owner.supervisor.hasActiveWork || !owner.physical.closed || !owner.doneSettled,
    )
  )
    throw new Error("Original final-failure component owner retained");
  if (
    managers.some((manager) => manager.hasActiveWork) ||
    stores.some(({ store }) => store.isOpen)
  ) {
    blockedCleanup = new AggregateError(
      [],
      "Previous fixture owner remains active; environment kept",
    );
    throw blockedCleanup;
  }
  vi.useFakeTimers();
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-session-turn-data-")));
  mocks.append.mockReset().mockResolvedValue(undefined);
  vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
    this: SessionHistoryWriter,
    payload: string,
  ) {
    await mocks.append(payload);
    await originalAppend.call(this, payload);
  });
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    finalOwners.some(
      (owner) => owner.supervisor.hasActiveWork || !owner.physical.closed || !owner.doneSettled,
    )
  ) {
    blockedCleanup = new AggregateError([], "Original final-failure graph retained", {
      cause: finalOwners,
    });
    throw blockedCleanup;
  }
  const owned = [...managers],
    storage = [...stores],
    failures: unknown[] = [];
  for (const manager of owned) {
    try {
      manager.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  if (pendingGates.size > 0) {
    const cancelled = new Error("Original fixture gate was still pending at teardown");
    failures.push(cancelled);
    for (const gate of [...pendingGates]) gate.reject(cancelled);
  }
  if (resourceTails.length > 0) {
    const resourceFailures: unknown[] = [];
    for (const result of await Promise.allSettled(resourceTails.map((tail) => tail.promise)))
      if (result.status === "rejected") resourceFailures.push(result.reason);
    for (const manager of new Set(resourceTails.map((tail) => tail.manager))) {
      try {
        resourceFailures.push(...manager.settleResources());
      } catch (error) {
        resourceFailures.push(error);
      }
    }
    if (resourceFailures.length > 0) {
      blockedCleanup = new AggregateError(
        [...failures, ...resourceFailures],
        "Original fixture resource tail unconfirmed; owners and environment kept",
        { cause: resourceFailures[0] },
      );
      throw blockedCleanup;
    }
  }
  const drained = await Promise.allSettled(owned.map((manager) => manager.drain()));
  for (const result of drained) {
    if (result.status === "fulfilled") continue;
    failures.push(result.reason);
  }
  for (const entry of storage) {
    const result = drained[owned.indexOf(entry.manager)];
    if (result?.status !== "fulfilled" || entry.manager.hasActiveWork) continue;
    try {
      entry.store.close();
    } catch (error) {
      failures.push(error);
    }
  }
  // A rejected drain can still have physically settled. Preserve its cause separately.
  for (const manager of owned) {
    if (manager.hasActiveWork) continue;
    const index = managers.indexOf(manager);
    if (index >= 0) managers.splice(index, 1);
  }
  for (const entry of storage) {
    if (entry.store.isOpen) continue;
    const index = stores.indexOf(entry);
    if (index >= 0) stores.splice(index, 1);
  }
  const active = managers.some((manager) => manager.hasActiveWork),
    open = stores.some(({ store }) => store.isOpen),
    timers = vi.getTimerCount();
  if (active || open || timers !== 0) {
    const unconfirmed = new Error("Original fixture owner is not physically settled");
    blockedCleanup = new AggregateError(
      [...failures, unconfirmed],
      "Original fixture drain unconfirmed; environment and clock kept",
      { cause: failures[0] ?? unconfirmed },
    );
    throw blockedCleanup;
  }
  vi.useRealTimers();
  resourceTails.splice(0);
  finalOwners.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (failures.length > 0) throw new AggregateError(failures, "Original fixture drain failed");
});
function deferred<T>() {
  let resolveOriginal!: (value: T) => void;
  let rejectOriginal!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolveOriginal = done;
    rejectOriginal = fail;
  });
  const gate = {
    promise,
    resolve(value: T): void {
      pendingGates.delete(gate);
      resolveOriginal(value);
    },
    reject(error: unknown): void {
      pendingGates.delete(gate);
      rejectOriginal(error);
    },
  };
  // Ownership is immediate; the original promise still carries its failure to its consumer.
  void promise.catch(() => undefined);
  pendingGates.add(gate);
  return gate;
}
async function awaitEntered(entered: Promise<undefined>, sending: Promise<unknown>): Promise<void> {
  await Promise.race([
    entered,
    sending.then((outcome) => {
      throw new Error("Original sending settled before its fixture gate", { cause: outcome });
    }),
  ]);
}
function hasOriginalCause(error: unknown, original: Error): boolean {
  const pending: unknown[] = [error],
    seen = new Set<unknown>();
  while (pending.length > 0 && seen.size < 16) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    if (current === original) return true;
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
    if (current instanceof AggregateError)
      for (const cause of current.errors) {
        if (pending.length + seen.size >= 16) return false;
        pending.push(cause);
      }
  }
  return false;
}
function fixture(
  withRegistry = true,
  store?: TaskStore,
  assertTaskResources?: (taskId: string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "codant-session-turn-workspace-")),
    clock = new FakeClock(),
    bus = new PheromoneBus(clock, store ? { store } : {}),
    registry = new AntRegistry();
  const stream = vi.fn<WireAdapter["stream"]>(
    async function* (): AsyncIterable<NeutralStreamEvent> {
      yield { kind: "text-delta", text: "answer" };
      yield { kind: "finish", reason: "stop" };
    },
  );
  const interests = new Map<object, string | undefined>();
  const modelClient = {
    bind: async () => ({ model: "fixture", contextWindow: 128_000 }),
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    adapterFor: () => ({ stream }),
    resolveWebSearch: async () => ({ mode: "none" }),
    beginForeground: () => {
      const ticket = {};
      interests.set(ticket, undefined);
      return {
        attach: (taskId: string) => interests.set(ticket, taskId),
        release: () => interests.delete(ticket),
      };
    },
  } as unknown as ModelClient;
  const onFatal = vi.fn();
  const onTaskCancel = vi.fn();
  const manager = new SessionManager({
    bus,
    ...(withRegistry ? { registry } : {}),
    modelClient,
    onFatal,
    onTaskCancel,
    ...(assertTaskResources === undefined ? {} : { assertTaskResources }),
  });
  managers.push(manager);
  if (store !== undefined) stores.push({ manager, store });
  return {
    root,
    clock,
    bus,
    registry,
    manager,
    stream,
    modelClient,
    onFatal,
    onTaskCancel,
    interests,
  };
}

describe("SessionManager owns each real Worker's execution through persistence", () => {
  it.each(["dependency", "alarm"])(
    "publishes a complete turn before a reentrant %s attempt",
    async (kind) => {
      const f = fixture(),
        session = await f.manager.start(f.root);
      const observed: string[] = [];
      let rejected = false;
      f.bus.subscribe(undefined, (event) => {
        if (
          event.kind !== "task/accepted" ||
          event.taskId === undefined ||
          event.agentId === undefined ||
          event.generation === undefined
        )
          return;
        observed.push(f.bus.taskGet(event.taskId).task.status);
        try {
          if (kind === "dependency")
            f.bus.decompose(event.taskId, event.agentId, event.generation, [
              { title: "late child" },
            ]);
          else f.bus.deposit(event.taskId, event.agentId, event.generation, "alarm", 1);
        } catch {
          rejected = true;
        }
      });
      expect(await f.manager.send(session.id, "finish")).toBe("answer");
      expect(observed).toEqual(["completed"]);
      expect(rejected).toBe(true);
      expect(f.bus.state().tasks).toHaveLength(1);
      expect(f.bus.state().tasks[0]?.status).toBe("completed");
    },
  );

  it("keeps idle identity out of the bus and uses distinct cards with the same worker", async () => {
    // Use the RAM save port for this turn-identity case.
    vi.mocked(SessionHistoryWriter.prototype.append).mockImplementation(mocks.append);
    const f = fixture(),
      session = await f.manager.start(f.root);
    const worker = f.manager.get(session.id)?.scout;
    expect(f.bus.state().tasks).toEqual([]);
    expect(session.taskId).toBeUndefined();
    expect(worker?.id).toBe(f.registry.list()[0]?.id);
    for (let turn = 0; turn < 501; turn++) await f.manager.send(session.id, "next");
    expect(mocks.append).toHaveBeenCalledTimes(501);
    expect(session.history.filter((message) => message.role === "user")).toHaveLength(501);
    expect(session.history.filter((message) => message.role === "assistant")).toHaveLength(501);
    const tasks = f.bus.state().tasks;
    expect(tasks).toHaveLength(501);
    expect(new Set(tasks.map((task) => task.id)).size).toBe(501);
    expect(tasks.every((task) => task.status === "completed")).toBe(true);
    expect(tasks.every((task) => f.bus.taskGet(task.id).lease === undefined)).toBe(true);
    expect(f.manager.get(session.id)?.scout).toBe(worker);
    expect(session.taskId).toBeUndefined();
    expect(session.generation).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("renews throughout 150 seconds of preparation and while the completed Worker waits for append", async () => {
    const f = fixture(),
      session = await f.manager.start(f.root);
    const prep = deferred<string | undefined>(),
      append = deferred<undefined>();
    vi.spyOn(f.manager, "autoManageBeforeTurn").mockReturnValueOnce(prep.promise);
    mocks.append.mockReturnValueOnce(append.promise);
    const worker = f.manager.get(session.id)?.scout;
    if (worker === undefined) throw new Error("Missing fixture worker");
    const run = vi.spyOn(worker, "runMessage"),
      renew = vi.spyOn(f.bus, "renew");
    const sending = f.manager.send(session.id, "slow").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const taskId = session.taskId;
    if (taskId === undefined) throw new Error("Missing fixture task");
    expect([...f.interests.values()]).toContain(taskId);
    for (let i = 0; i < 5; i++) {
      f.clock.advance(30);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const renewsDuringPreparation = renew.mock.calls.length;
    prep.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    const execution = (run.mock.calls[0]?.[0] as WorkerMessageInput | undefined)?.execution;
    const statusBeforeAppend = f.bus.taskGet(taskId).task.status;
    expect([...f.interests.values()]).toContain(taskId);
    f.clock.advance(30);
    await vi.advanceTimersByTimeAsync(30_000);
    const ownerIsCurrent =
      execution !== undefined &&
      (() => {
        execution.assertCurrent();
        return true;
      })();
    append.resolve(undefined);
    expect(await sending).toBe("answer");
    expect(f.interests.size).toBe(0);
    expect(renewsDuringPreparation).toBe(5);
    expect(statusBeforeAppend).toBe("claimed");
    expect(ownerIsCurrent).toBe(true);
    expect(renew).toHaveBeenCalledTimes(6);
    expect(f.bus.taskGet(taskId).task.status).toBe("completed");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("does not accept an answer when an ordinary history append fails", async () => {
    const f = fixture(),
      session = await f.manager.start(f.root);
    const failure = new Error("append unavailable");
    mocks.append.mockRejectedValueOnce(failure);
    const accepted = vi.spyOn(f.bus, "complete");
    const outcome = await f.manager.send(session.id, "first").catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AggregateError);
    expect(hasOriginalCause(outcome, failure)).toBe(true);
    expect(accepted).not.toHaveBeenCalled();
    const taskId = session.taskId,
      original = taskId === undefined ? undefined : f.manager.captureTask(taskId),
      entry = f.manager.get(session.id);
    if (taskId === undefined || original === undefined) throw new Error("Missing original owner");
    expect(f.manager.activity(session.id)?.phase).toBe("settling");
    expect(f.bus.executionSnapshot(taskId)).toMatchObject({
      status: "claimed",
      lease: original.identity,
    });
    mocks.append.mockRejectedValueOnce(failure);
    await expect(f.manager.exit(session.id)).rejects.toBe(failure);
    expect(f.manager.get(session.id)).toBe(entry);
    expect(f.manager.captureTask(taskId)?.done).toBe(original.done);
    expect(f.bus.taskGet(taskId).lease).toMatchObject(original.identity);
    await expect(f.manager.send(session.id, "second")).rejects.toThrow("已封口");
    expect(f.bus.state().tasks).toHaveLength(1);
    expect(f.stream).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    await f.manager.exit(session.id);
    expect(f.manager.get(session.id)).toBeUndefined();
    expect(f.manager.captureTask(taskId)).toBeUndefined();
    expect(f.bus.taskGet(taskId).task.status).toBe("failed");
    expect(f.bus.taskGet(taskId).lease).toBeUndefined();
    const next = await f.manager.start(f.root);
    expect(next.id).not.toBe(session.id);
    await expect(f.manager.send(next.id, "second")).resolves.toBe("answer");
    expect(accepted).toHaveBeenCalledOnce();
  });

  it.each([undefined, new BusStorageError(new Error("late storage failure"))])(
    "does not replace a late storage cause or compensate another generation: %s",
    async (failure) => {
      const f = fixture(),
        session = await f.manager.start(f.root),
        prep = deferred<Awaited<ReturnType<SessionCompaction["manageBeforeModelStep"]>>>(),
        entered = deferred<undefined>();
      vi.spyOn(SessionCompaction.prototype, "manageBeforeModelStep").mockImplementationOnce(
        async () => {
          entered.resolve(undefined);
          return prep.promise;
        },
      );
      const sending = f.manager.send(session.id, "stale").catch((error: unknown) => error);
      await awaitEntered(entered.promise, sending);
      const taskId = session.taskId,
        worker = f.manager.get(session.id)?.scout,
        generation = session.generation;
      if (taskId === undefined || worker === undefined || generation === undefined)
        throw new Error("Missing fixture execution");
      f.bus.release(taskId, worker.id, generation);
      const next = f.bus.claim(taskId, "another-worker");
      await vi.advanceTimersByTimeAsync(30_000);
      if (failure === undefined) prep.resolve({ compactAttempted: false });
      else prep.reject(failure);
      const error = await sending;
      if (failure === undefined) expect(error).toBeInstanceOf(Error);
      else {
        expect(error).toBeInstanceOf(BusStorageError);
        expect(hasOriginalCause(error, failure)).toBe(true);
      }
      expect(f.stream).not.toHaveBeenCalled();
      expect(f.bus.taskGet(taskId).lease?.generation).toBe(next.generation);
      expect(f.bus.taskGet(taskId).lease?.agentId).toBe("another-worker");
      expect(session.taskId).toBeUndefined();
    },
  );

  it.each(["task/created", "lease/claimed"] as const)(
    "stops before preparation when %s synchronously interrupts",
    async (kind) => {
      const f = fixture(),
        session = await f.manager.start(f.root);
      const manage = vi.spyOn(f.manager, "autoManageBeforeTurn");
      f.bus.subscribe(undefined, (event) => {
        if (event.kind === kind) void f.manager.interrupt(session.id);
      });
      await expect(f.manager.send(session.id, "interrupted")).rejects.toBeInstanceOf(Error);
      expect(manage).not.toHaveBeenCalled();
      expect(f.stream).not.toHaveBeenCalled();
      expect(f.bus.state().tasks[0]?.status).toBe("cancelled");
      expect(session.taskId).toBeUndefined();
    },
  );

  it("does not let an old interrupt escalate against the next round", async () => {
    const f = fixture(),
      session = await f.manager.start(f.root);
    const firstModel = deferred<undefined>(),
      secondModel = deferred<undefined>();
    for (const gate of [firstModel, secondModel]) {
      f.stream.mockImplementationOnce(async function* () {
        await gate.promise;
        yield { kind: "text-delta", text: "answer" };
        yield { kind: "finish", reason: "stop" };
      });
    }
    const first = f.manager.send(session.id, "first").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const interrupting = f.manager.interrupt(session.id).catch((error: unknown) => error);
    firstModel.resolve(undefined);
    await first;
    const second = f.manager.send(session.id, "second");
    await vi.advanceTimersByTimeAsync(100);
    const status = f.registry.list()[0]?.status;
    const interruption = await interrupting;
    secondModel.resolve(undefined);
    await second;
    expect(interruption).toEqual({ ok: true, status: "interrupted" });
    expect(status).toBe("running");
  });

  it.each([true, false])(
    "owns precise cancellation without relying on registry presence: %s",
    async (withRegistry) => {
      const f = fixture(withRegistry),
        session = await f.manager.start(f.root);
      const firstGate = deferred<undefined>(),
        nextGate = deferred<undefined>();
      for (const gate of [firstGate, nextGate])
        f.stream.mockImplementationOnce(async function* () {
          await gate.promise;
          yield { kind: "finish", reason: "stop" };
        });
      const worker = f.manager.get(session.id)?.scout;
      if (!worker) throw new Error("Missing fixture worker");
      const run = vi.spyOn(worker, "runMessage");
      const first = f.manager.send(session.id, "first").catch((error: unknown) => error);
      const next = f.manager.send(session.id, "next").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      const generation = session.generation;
      const id = session.taskId,
        signal = run.mock.calls[0]?.[0].signal;
      if (!id || !signal) throw new Error("Missing fixture turn");
      if (withRegistry) f.registry.unregister(worker.id, "manual");
      let durableAtAbort = false,
        finished = false;
      signal.addEventListener(
        "abort",
        () => {
          durableAtAbort = f.bus.executionControl(id)?.cancel?.reason === "exact";
        },
        { once: true },
      );
      const request = vi.spyOn(f.bus, "requestCancel");
      expect(f.manager.interruptTask("not-owned", "no mutation")).toBeUndefined();
      expect(request).not.toHaveBeenCalled();
      const done = f.manager.interruptTask(id, "exact");
      if (!done) throw new Error("Missing owned completion");
      void done.then(() => {
        finished = true;
      });
      expect(durableAtAbort).toBe(true);
      expect(await f.manager.interrupt(session.id)).toEqual({ ok: true, status: "interrupted" });
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(false);
      firstGate.resolve(undefined);
      expect(await done).toEqual({ agentId: worker.id, generation });
      await first;
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(true);
      expect(session.taskId).not.toBe(id);
      expect(run.mock.calls[1]?.[0].signal?.aborted).toBe(false);
      nextGate.resolve(undefined);
      await next;
      expect(f.bus.taskGet(id).task.status).toBe("cancelled");
    },
  );

  it.each(["ordinary", "storage"])(
    "preserves %s request failure before any cancellation acceptance",
    async (kind) => {
      const f = fixture(),
        session = await f.manager.start(f.root),
        gate = deferred<undefined>(),
        entered = kind === "storage" ? deferred<undefined>() : undefined;
      f.stream.mockImplementationOnce(async function* () {
        entered?.resolve(undefined);
        await gate.promise;
        yield { kind: "finish", reason: "stop" };
      });
      const worker = f.manager.get(session.id)?.scout;
      if (!worker) throw new Error("Missing fixture worker");
      const run = vi.spyOn(worker, "runMessage");
      const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
      if (entered === undefined) await vi.advanceTimersByTimeAsync(0);
      else await awaitEntered(entered.promise, sending);
      const failure =
        kind === "storage"
          ? new BusStorageError(new Error("cancel commit unavailable"))
          : new BusError("invalidTaskState", "rejected");
      vi.spyOn(f.bus, "requestCancel").mockImplementationOnce(() => {
        throw failure;
      });
      const id = session.taskId;
      if (!id) throw new Error("Missing fixture task");
      expect(() => f.manager.interruptTask(id, "cancel")).toThrow(failure);
      expect(run.mock.calls[0]?.[0].signal?.aborted).toBe(kind === "storage");
      if (kind === "storage") expect(f.bus.executionControl(id)?.cancel).toBeUndefined();
      gate.resolve(undefined);
      if (kind === "storage") {
        const outcome = await sending;
        expect(outcome).toBeInstanceOf(BusStorageError);
        expect(hasOriginalCause(outcome, failure)).toBe(true);
        expect(f.onFatal).toHaveBeenCalledExactlyOnceWith(failure);
      } else expect(await sending).toBe("");
    },
  );

  it.each([false, true])(
    "does not terminalize a still-owned child, including unknown actions: %s",
    async (unknown) => {
      // This component case saves history in RAM; it does not verify physical history IO.
      vi.mocked(SessionHistoryWriter.prototype.append).mockImplementation(mocks.append);
      const childState: {
        worker?: WorkerAnt;
        settled: boolean;
        returned: boolean;
        drained: boolean;
      } = { settled: false, returned: false, drained: false };
      const f: ReturnType<typeof fixture> = fixture(true, undefined, () => {
          const child = childState.worker;
          if (child === undefined) return;
          if (!childState.settled || !childState.returned || !childState.drained)
            throw new Error("Original child message/generator/resources remain active");
          child.assertSandboxSettled();
          if (childId && f.bus.executionControl(childId)?.activeAction !== undefined)
            throw new Error("Original child action remains unknown");
        }),
        session = await f.manager.start(f.root);
      const parentGate = deferred<undefined>(),
        childGate = deferred<undefined>(),
        parentEntered = deferred<undefined>(),
        childEntered = deferred<undefined>();
      let parentReturned = false;
      f.stream.mockImplementationOnce(async function* () {
        parentEntered.resolve(undefined);
        try {
          await parentGate.promise;
          yield { kind: "finish", reason: "stop" };
        } finally {
          parentReturned = true;
        }
      });
      f.stream.mockImplementationOnce(async function* () {
        childEntered.resolve(undefined);
        try {
          await childGate.promise;
          yield { kind: "finish", reason: "stop" };
        } finally {
          childState.returned = true;
        }
      });
      const sending = f.manager.send(session.id, "parent").catch((error: unknown) => error);
      await awaitEntered(parentEntered.promise, sending);
      const parentId = session.taskId,
        worker = f.manager.get(session.id)?.scout,
        generation = session.generation;
      if (!parentId || !worker || generation === undefined)
        throw new Error("Missing fixture parent");
      const childId = f.bus.decompose(parentId, worker.id, generation, [{ title: "child" }])[0]?.id;
      if (!childId) throw new Error("Missing fixture child");
      const child = new WorkerAnt({
        bus: f.bus,
        modelClient: f.modelClient,
        workspaceRoot: f.root,
      });
      childState.worker = child;
      const lease = f.bus.claim(childId, child.id);
      const originalChild = child.runMessage({
        sessionId: "child",
        taskId: childId,
        generation: lease.generation,
        text: "child",
        history: [],
        projectDoc: session.projectDoc,
      });
      const childSending = originalChild.then(
        (value) => {
          childState.settled = true;
          return value;
        },
        (error: unknown) => {
          childState.settled = true;
          return error;
        },
      );
      const originalWorker = child;
      const childTail = childSending.then(async (outcome) => {
        await originalWorker.drainSandbox();
        originalWorker.assertSandboxSettled();
        childState.drained = true;
        return outcome;
      });
      resourceTails.push({ manager: f.manager, promise: childTail });
      await awaitEntered(childEntered.promise, childSending);
      let actionGate: ReturnType<typeof deferred<undefined>> | undefined,
        actionTail: Promise<unknown> | undefined;
      const actionFailure = new Error("Original RAM child action failed");
      if (unknown) {
        const identity = {
          actionId: "unknown-child",
          agentId: child.id,
          generation: lease.generation,
          fingerprint: "a".repeat(64),
        };
        f.bus.beginAction(
          childId,
          { ...identity, kind: "mcp", resources: [{ kind: "global" }] },
          { kind: "policy" },
        );
        f.bus.settleAction(childId, { ...identity, outcome: "unknown" });
        actionGate = deferred<undefined>();
        actionTail = actionGate.promise.then(
          () => {
            throw new Error("Original RAM child action unexpectedly succeeded");
          },
          (failure: unknown) => {
            f.bus.settleAction(childId, {
              ...identity,
              outcome: "failed",
              message: failure instanceof Error ? failure.message : String(failure),
            });
            return failure;
          },
        );
        resourceTails.push({ manager: f.manager, promise: actionTail });
      }
      const terminal = vi.spyOn(f.bus, "cancel"),
        done = f.manager.interruptTask(parentId, "parent cancelled");
      if (!done) throw new Error("Missing original parent physical completion");
      let doneSettled = false;
      void done.then(() => {
        doneSettled = true;
      });
      parentGate.resolve(undefined);
      expect(await sending).toBeInstanceOf(Error);
      expect(parentReturned).toBe(true);
      expect(doneSettled).toBe(false);
      expect(terminal).not.toHaveBeenCalled();
      expect(f.bus.taskGet(parentId).lease).toBeDefined();
      expect(f.bus.taskGet(childId).lease?.generation).toBe(lease.generation);
      expect(f.bus.taskGet(childId).task.status).toBe("claimed");
      expect(f.bus.executionControl(childId)?.blocked?.reason).toBe(
        unknown ? "unknown" : undefined,
      );
      childGate.resolve(undefined);
      await childTail;
      expect(childState.settled && childState.returned && childState.drained).toBe(true);
      expect(doneSettled).toBe(false);
      if (unknown) {
        if (!actionGate || !actionTail) throw new Error("Missing original child action owner");
        actionGate.reject(actionFailure);
        expect(await actionTail).toBe(actionFailure);
        expect(f.bus.executionControl(childId)?.activeAction).toBeUndefined();
        expect(f.bus.executionControl(childId)?.receipt).toMatchObject({
          actionId: "unknown-child",
          agentId: child.id,
          generation: lease.generation,
          outcome: "failed",
          message: actionFailure.message,
        });
        expect(f.bus.executionControl(childId)?.blocked?.reason).toBe("unknown");
      }
      expect(f.manager.settleResources()).toEqual([]);
      expect(await done).toEqual({ agentId: worker.id, generation });
      expect(terminal).not.toHaveBeenCalled();
    },
  );

  it("preserves an unknown leaf action after its actual model has returned", async () => {
    // Only the historical save port is RAM; Manager/Worker/Bus and physical gate stay real.
    vi.mocked(SessionHistoryWriter.prototype.append).mockImplementation(mocks.append);
    const f = fixture(),
      session = await f.manager.start(f.root),
      gate = deferred<undefined>(),
      entered = deferred<undefined>();
    let modelReturned = false;
    f.stream.mockImplementationOnce(async function* () {
      entered.resolve(undefined);
      try {
        await gate.promise;
        yield { kind: "finish", reason: "stop" };
      } finally {
        modelReturned = true;
      }
    });
    const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
    await awaitEntered(entered.promise, sending);
    const id = session.taskId,
      worker = f.manager.get(session.id)?.scout,
      generation = session.generation;
    if (!id || !worker || generation === undefined) throw new Error("Missing fixture turn");
    const identity = {
      actionId: "unknown-leaf",
      agentId: worker.id,
      generation,
      fingerprint: "a".repeat(64),
    };
    f.bus.beginAction(
      id,
      { ...identity, kind: "mcp", resources: [{ kind: "global" }] },
      { kind: "policy" },
    );
    f.bus.settleAction(id, { ...identity, outcome: "unknown" });
    const actionGate = deferred<undefined>(),
      actionFailure = new Error("Original RAM leaf action failed");
    const actionTail = actionGate.promise.then(
      () => {
        throw new Error("Original RAM leaf action unexpectedly succeeded");
      },
      (failure: unknown) => {
        f.bus.settleAction(id, {
          ...identity,
          outcome: "failed",
          message: failure instanceof Error ? failure.message : String(failure),
        });
        return failure;
      },
    );
    resourceTails.push({ manager: f.manager, promise: actionTail });
    const terminal = vi.spyOn(f.bus, "cancel");
    const done = f.manager.interruptTask(id, "cancel");
    if (!done) throw new Error("Missing original leaf physical completion");
    let doneSettled = false;
    void done.then(() => {
      doneSettled = true;
    });
    gate.resolve(undefined);
    expect(await sending).toBeInstanceOf(Error);
    expect(modelReturned).toBe(true);
    expect(doneSettled).toBe(false);
    expect(terminal).not.toHaveBeenCalled();
    expect(f.bus.taskGet(id).lease?.generation).toBe(generation);
    expect(f.bus.executionControl(id)?.activeAction?.actionId).toBe(identity.actionId);
    expect(f.bus.executionControl(id)?.blocked?.reason).toBe("unknown");
    actionGate.reject(actionFailure);
    expect(await actionTail).toBe(actionFailure);
    expect(f.bus.executionControl(id)?.activeAction).toBeUndefined();
    expect(f.bus.executionControl(id)?.receipt).toMatchObject({
      ...identity,
      outcome: "failed",
      message: actionFailure.message,
    });
    expect(f.bus.executionControl(id)?.blocked?.reason).toBe("unknown");
    expect(f.manager.settleResources()).toEqual([]);
    expect(await done).toEqual({ agentId: worker.id, generation });
    expect(terminal).not.toHaveBeenCalled();
  });

  it("does not compensate a generation replaced by a synchronous state observer", async () => {
    const f = fixture(),
      session = await f.manager.start(f.root),
      prep = deferred<Awaited<ReturnType<SessionCompaction["manageBeforeModelStep"]>>>(),
      entered = deferred<undefined>();
    const worker = f.manager.get(session.id)?.scout;
    if (!worker) throw new Error("Missing fixture worker");
    vi.spyOn(SessionCompaction.prototype, "manageBeforeModelStep").mockImplementationOnce(
      async () => {
        entered.resolve(undefined);
        return prep.promise;
      },
    );
    const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
    await awaitEntered(entered.promise, sending);
    const generation = session.generation;
    f.manager.stop();
    const state = f.bus.state.bind(f.bus);
    let replaced: string | undefined;
    vi.spyOn(f.bus, "state").mockImplementation((taskId) => {
      const view = state(taskId);
      if (taskId && generation !== undefined && !replaced) {
        f.bus.release(taskId, worker.id, generation);
        f.bus.claim(taskId, "new-owner");
        replaced = taskId;
      }
      return view;
    });
    prep.resolve({ compactAttempted: false });
    expect(await sending).toBeInstanceOf(Error);
    if (!replaced) throw new Error("Missing synchronous replacement");
    expect(f.bus.taskGet(replaced).lease?.agentId).toBe("new-owner");
    expect(f.bus.taskGet(replaced).lease?.generation).not.toBe(generation);
    expect(f.stream).not.toHaveBeenCalled();
  });

  it("returns the actual claim receipt even when cancellation captures it inside the claim observer", async () => {
    const f = fixture(),
      session = await f.manager.start(f.root);
    let done: ReturnType<SessionManager["interruptTask"]>,
      expected: { agentId: string; generation: number } | undefined;
    f.bus.subscribe(undefined, (event) => {
      if (
        event.kind === "lease/claimed" &&
        event.taskId &&
        event.agentId &&
        event.generation !== undefined
      ) {
        done = f.manager.interruptTask(event.taskId, "claim observer");
        expected = { agentId: event.agentId, generation: event.generation };
      }
    });
    await expect(f.manager.send(session.id, "first")).rejects.toBeInstanceOf(Error);
    expect(done).toBeDefined();
    expect(await done).toEqual(expected);
  });

  it("does not terminalize a durable peer lease hidden by an old warm turn card", async () => {
    const store = new TaskStore(
      join(mkdtempSync(join(tmpdir(), "codant-session-peer-")), "tasks.sqlite"),
    );
    try {
      const f = fixture(true, store),
        session = await f.manager.start(f.root),
        prep = deferred<Awaited<ReturnType<SessionCompaction["manageBeforeModelStep"]>>>(),
        entered = deferred<undefined>();
      vi.spyOn(SessionCompaction.prototype, "manageBeforeModelStep").mockImplementationOnce(
        async () => {
          entered.resolve(undefined);
          return prep.promise;
        },
      );
      const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
      await awaitEntered(entered.promise, sending);
      const id = session.taskId;
      if (!id) throw new Error("Missing fixture turn");
      const old = f.bus.taskGet(id).lease;
      if (!old) throw new Error("Missing captured lease");
      const peer = { agentId: "peer", generation: old.generation + 1, expiresAt: old.expiresAt };
      store.append({
        command: "peer takeover",
        recordedAt: 0,
        facts: [{ kind: "task.patch", id, set: { lease: peer, nextGeneration: peer.generation } }],
        events: [],
      });
      expect(f.bus.taskGet(id).lease).toEqual(old);
      f.manager.stop();
      prep.resolve({ compactAttempted: false });
      expect(await sending).toBeInstanceOf(Error);
      expect(store.getProjection("task", id)).toMatchObject({
        value: { status: "claimed", lease: peer },
      });
      await f.manager.drain();
    } finally {
      if (!stores.some((entry) => entry.store === store)) store.close();
    } // Registered stores close only after their original manager drains; retain the fixture.
  });

  it("captures actual Session completion without cancelling a card already marked terminal", async () => {
    const f = fixture(false),
      session = await f.manager.start(f.root),
      gate = deferred<undefined>(),
      entered = deferred<undefined>();
    f.stream.mockImplementationOnce(async function* (): AsyncIterable<NeutralStreamEvent> {
      entered.resolve(undefined);
      await gate.promise;
      yield { kind: "text-delta", text: "late" };
      yield { kind: "finish", reason: "stop" };
    });
    const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
    await awaitEntered(entered.promise, sending);
    const id = session.taskId,
      generation = session.generation,
      worker = f.manager.get(session.id)?.scout;
    if (!id || generation === undefined || !worker) throw new Error("Missing active fixture turn");
    const originalOwner = f.manager.captureTask(id);
    if (!originalOwner) throw new Error("Missing original Session owner");
    originalOwner.assertSourceCurrent();
    f.bus.complete(id, worker.id, generation, "external winner");
    const watermark = f.bus.lastSeq(),
      captured = f.manager.captureTask(id);
    if (!captured) throw new Error("Missing captured Session owner");
    const done = captured.done;
    const signal = f.stream.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);
    expect(Object.keys(captured)).toEqual([
      "controller",
      "done",
      "identity",
      "execution",
      "returned",
      "workspaceRoot",
      "sourceExecutionRoot",
      "sourceKind",
      "assertSourceCurrent",
    ]);
    expect(captured.controller).toBe(originalOwner.controller);
    expect(captured.done).toBe(originalOwner.done);
    expect(captured.execution).toBe(originalOwner.execution);
    expect(captured.identity).toEqual({ agentId: worker.id, generation });
    expect(captured.workspaceRoot).toBe(session.workspaceRoot);
    expect(captured.sourceExecutionRoot).toBe(session.workspaceRoot);
    expect(captured.sourceKind).toBe("session");
    expect(captured.returned).toBe(false);
    let settled = false;
    void done?.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(f.bus.lastSeq()).toBe(watermark);
    expect(f.bus.executionControl(id)?.cancel).toBeUndefined();
    captured.controller.abort(new Error("stop revoked owner"));
    expect(captured.controller.signal.aborted).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(f.manager.captureTask(id)?.done).toBe(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    gate.resolve(undefined);
    expect(await done).toEqual({ agentId: worker.id, generation });
    await sending;
    expect(f.manager.captureTask(id)).toBeUndefined();
    expect(f.bus.taskGet(id).task.status).toBe("completed");
    const nextGate = deferred<undefined>(),
      nextEntered = deferred<undefined>();
    f.stream.mockImplementationOnce(async function* (): AsyncIterable<NeutralStreamEvent> {
      nextEntered.resolve(undefined);
      await nextGate.promise;
      yield { kind: "text-delta", text: "next" };
      yield { kind: "finish", reason: "stop" };
    });
    const next = f.manager.send(session.id, "second");
    await awaitEntered(nextEntered.promise, next);
    const nextId = session.taskId;
    if (!nextId) throw new Error("Missing next turn");
    const nextOwner = f.manager.captureTask(nextId);
    expect(nextOwner?.controller).not.toBe(captured.controller);
    captured.controller.abort(new Error("late old cancellation"));
    expect(nextOwner?.controller.signal.aborted).toBe(false);
    nextGate.resolve(undefined);
    expect(await next).toBe("next");
    f.manager.stop();
    await f.manager.drain();
  });

  it.each(["peer", "storage"] as const)(
    "keeps the original final-failure cause and physical done gate when bus.fail meets %s",
    async (kind) => {
      // Actual Supervisor/Bus/ExecutionLease; operation, history and resource close are RAM ports.
      // This component is not registered with the old Manager teardown or its gate cancellation.
      const root = mkdtempSync(
          join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "turn-final-"),
        ),
        bus = new PheromoneBus(new FakeClock()),
        primary = new Error("Original Worker operation failed"),
        storage = new BusStorageError(new Error("Original final fail storage rejected")),
        resourceOpen = new Error("Original Worker resource has not confirmed close"),
        physical = { closed: false },
        onFatal = vi.fn<(error: BusStorageError) => void>(),
        settleHistory = vi.fn(async () => undefined);
      let release: (() => void) | undefined;
      const resource = new Promise<void>((done) => {
        release = done;
      });
      const resourceClosed = resource.then(() => {
        physical.closed = true;
      });
      const entry = {
        session: { id: "final-failure-session", workspaceRoot: root, history: [], ephemeral: true },
        scout: { id: "original-worker" },
        rootTaskIds: new Set<string>(),
      } as unknown as SessionEntry;
      const supervisor = new SessionTurnSupervisor(
        {
          bus,
          modelClient: {
            beginForeground: () => ({ attach() {}, release() {} }),
          } as unknown as ModelClient,
        },
        new AbortController().signal,
        onFatal,
        settleHistory,
        () => {
          if (!physical.closed) throw resourceOpen;
        },
        () => undefined,
        {} as SessionCompaction,
        () => undefined,
      );
      const owner: (typeof finalOwners)[number] = {
        supervisor,
        physical,
        doneSettled: false,
        resource: { original: resource, closed: resourceClosed, confirm: release },
      };
      finalOwners.push(owner);
      let taskId: string | undefined, generation: number | undefined;
      const originalFail = bus.fail.bind(bus);
      let peerGeneration: number | undefined;
      const failing = vi.spyOn(bus, "fail").mockImplementation((...args) => {
        if (kind === "storage") throw storage;
        bus.release(args[0], args[1], args[2]);
        peerGeneration = bus.claim(args[0], "synchronous-peer").generation;
        return originalFail(...args); // Actual old-generation refusal, without changing the new peer.
      });
      const running = supervisor.run(entry, async (execution) => {
        taskId = execution.taskId;
        generation = execution.generation;
        owner.done = supervisor.completionFor(entry.session.id);
        void owner.done?.then(() => {
          owner.doneSettled = true;
        });
        throw primary;
      });
      owner.running = running;
      const outcome: unknown = await running.then(
        () => undefined,
        (error: unknown) => error,
      );
      owner.outcome = outcome;
      expect(hasOriginalCause(outcome, primary)).toBe(true);
      expect(hasOriginalCause(outcome, resourceOpen)).toBe(true);
      expect(failing).not.toHaveBeenCalled();
      expect(supervisor.hasActiveWork).toBe(true);
      expect(owner.doneSettled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      expect(settleHistory).toHaveBeenCalledOnce();
      if (!release || taskId === undefined || generation === undefined || owner.done === undefined)
        throw new Error("Original component identities are missing");
      release();
      await resourceClosed;
      const terminalErrors = supervisor.settleReturned(entry);
      expect(failing).toHaveBeenCalledTimes(1);
      expect(failing.mock.calls[0]).toEqual([
        taskId,
        "original-worker",
        generation,
        String(primary),
      ]);
      if (kind === "storage") {
        expect(terminalErrors).toHaveLength(1);
        expect(hasOriginalCause(terminalErrors[0], primary)).toBe(true);
        expect(hasOriginalCause(terminalErrors[0], storage)).toBe(true);
        expect(onFatal).toHaveBeenCalledExactlyOnceWith(storage);
        expect(owner.doneSettled).toBe(false);
        expect(supervisor.hasActiveWork).toBe(true);
        // Same original physical tail only: finalize was already consumed. The throwing spy stays.
        expect(supervisor.settleReturned(entry)).toEqual([]);
        expect(bus.taskGet(taskId).lease).toMatchObject({ agentId: "original-worker", generation });
      } else {
        expect(terminalErrors).toEqual([]);
        expect(onFatal).not.toHaveBeenCalled();
        expect(peerGeneration).toBeGreaterThan(generation);
        expect(bus.taskGet(taskId)).toMatchObject({
          task: { status: "claimed" },
          lease: { agentId: "synchronous-peer", generation: peerGeneration },
        });
      }
      expect(await owner.done).toEqual({ agentId: "original-worker", generation });
      expect(owner.doneSettled).toBe(true);
      expect(supervisor.hasActiveWork).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(failing).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, "ordinary", "storage"])(
    "requests the tree owner only after durable interactive acceptance: %s",
    async (kind) => {
      const f = fixture(),
        session = await f.manager.start(f.root),
        gate = deferred<Awaited<ReturnType<SessionCompaction["manageBeforeModelStep"]>>>(),
        entered = deferred<undefined>();
      vi.spyOn(SessionCompaction.prototype, "manageBeforeModelStep").mockImplementationOnce(
        async () => {
          entered.resolve(undefined);
          return gate.promise;
        },
      );
      const sending = f.manager.send(session.id, "first").catch((error: unknown) => error);
      await awaitEntered(entered.promise, sending);
      const taskId = session.taskId;
      if (!taskId) throw new Error("Missing fixture task");
      if (kind) {
        const failure =
          kind === "storage"
            ? new BusStorageError(new Error("cancel failed"))
            : new BusError("invalidTaskState", "denied");
        vi.spyOn(f.bus, "requestCancel").mockImplementationOnce(() => {
          throw failure;
        });
        await expect(f.manager.interrupt(session.id)).rejects.toBe(failure);
        expect(f.onTaskCancel).not.toHaveBeenCalled();
        expect(f.bus.executionControl(taskId)?.cancel).toBeUndefined();
        if (kind === "storage") {
          expect(f.onFatal).toHaveBeenCalledExactlyOnceWith(failure);
          gate.resolve({ compactAttempted: false });
          const outcome = await sending;
          expect(outcome).toBeInstanceOf(BusStorageError);
          expect(hasOriginalCause(outcome, failure)).toBe(true);
          return;
        }
      } else {
        expect(await f.manager.interrupt(session.id)).toEqual({ ok: true, status: "interrupted" });
        expect(f.onTaskCancel).toHaveBeenCalledExactlyOnceWith(taskId, "用户中断会话轮次");
      }
      gate.resolve({ compactAttempted: false });
      await sending;
    },
  );
});
