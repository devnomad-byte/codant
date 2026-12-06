import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkerAnt } from "../src/ant/worker.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { ModelClient } from "../src/model/client.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";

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
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const clock = new FakeClock(100);
  const bus = new PheromoneBus(clock);
  const task = bus.submit({ title: "pure preparation lease fixture" });
  const entered = deferred<undefined>();
  const bound = deferred<never>();
  const bind = vi.fn(async () => {
    entered.resolve(undefined);
    return bound.promise;
  });
  const model = { bind, adapterFor: vi.fn() } as unknown as ModelClient;
  const onFatal = vi.fn();
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: "unused",
    id: "worker",
    onFatal,
  });
  return { clock, bus, task, entered, bound, bind, model, worker, onFatal };
}

describe("Worker execution lease starts before asynchronous preparation", () => {
  it("keeps rejected patch facts inside the original bounded unclassified activity set", () => {
    const f = fixture();
    const { generation } = f.bus.claim(f.task.id, "worker");
    const lease = new ExecutionLease({
      bus: f.bus,
      taskId: f.task.id,
      agentId: "worker",
      generation,
    });
    try {
      const token = lease.beginToolActivity();
      lease.recordRejectedPatch(token);
      lease.recordRejectedPatch(token);
      lease.recordRejectedPatch(token + 1);
      expect(lease.activity).toMatchObject({ rejectedPatchCalls: 1, unclassifiedCalls: 1 });
      lease.recordSafeActivity(token, "read-only");
      expect(lease.activity.rejectedPatchCalls).toBeUndefined();

      const recorded = lease.beginToolActivity();
      lease.recordRejectedPatch(recorded);
      lease.recordEffect("file", "in-memory-receipt", recorded);
      expect(lease.activity).toMatchObject({ unclassifiedCalls: 0, unknownEffects: 1 });
      expect(lease.activity.rejectedPatchCalls).toBeUndefined();

      for (let index = 0; index < 128; index++) lease.beginToolActivity();
      const overflow = lease.beginToolActivity();
      lease.recordRejectedPatch(overflow);
      expect(lease.activity.unclassifiedCalls).toBe(129);
      expect(lease.activity.rejectedPatchCalls).toBeUndefined();
    } finally {
      lease.close();
    }
    expect(() => lease.recordRejectedPatch(1)).toThrow("owner is closed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("claims before model binding and keeps a preparation heartbeat until actual completion", async () => {
    const f = fixture();
    const stopped = new Error("fixture binding stopped");
    const outcome = f.worker.runTask(f.task.id).catch((error: unknown) => error);
    await f.entered.promise;
    try {
      expect(f.bus.taskGet(f.task.id).lease).toMatchObject({ agentId: "worker", generation: 1 });
      const renew = vi.spyOn(f.bus, "renew");
      for (let i = 0; i < 5; i++) {
        f.clock.advance(30);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(renew).toHaveBeenCalledWith(f.task.id, "worker", 1);
      expect(renew).toHaveBeenCalledTimes(5);
      expect(f.bus.taskGet(f.task.id).lease).toMatchObject({ generation: 1, expiresAt: 370 });
    } finally {
      f.bound.reject(stopped);
      await outcome;
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
  });

  it("rejects another owner's lease before binding a model", async () => {
    const f = fixture();
    f.bus.claim(f.task.id, "other");
    // Never let a mistakenly called model hang this regression.
    f.bind.mockRejectedValue(new Error("unexpected model binding"));
    await expect(f.worker.runTask(f.task.id, true)).rejects.toBeInstanceOf(Error);
    expect(f.bind).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a storage failure during preparation and preserves that cause when binding settles late", async () => {
    const f = fixture();
    const failure = new BusStorageError(new Error("fixture storage failure"));
    const outcome = f.worker.runTask(f.task.id).catch((error: unknown) => error);
    await f.entered.promise;
    vi.spyOn(f.bus, "renew").mockImplementation(() => {
      throw failure;
    });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.onFatal).toHaveBeenCalledExactlyOnceWith(failure);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.bound.reject(new Error("late model binding error"));
    }
    expect(await outcome).toBe(failure);
    expect(f.model.adapterFor).not.toHaveBeenCalled();
  });

  it.each(["parentAbort", "leaseLost"])(
    "stops renewal after %s without completing or releasing the task",
    async (reason) => {
      const f = fixture();
      f.bus.claim(f.task.id, "worker");
      const controller = new AbortController();
      const owner = new ExecutionLease({
        bus: f.bus,
        taskId: f.task.id,
        agentId: "worker",
        generation: 1,
        signal: controller.signal,
      });
      if (reason === "parentAbort") controller.abort(new Error("parent stopped"));
      else {
        f.clock.advance(120);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(owner.signal.aborted).toBe(true);
      expect(() => owner.assertCurrent()).toThrow();
      owner.close();
      owner.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
      expect(f.onFatal).not.toHaveBeenCalled();
    },
  );
});
