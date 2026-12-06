import type * as Fs from "node:fs";
import type * as Files from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusStorageError } from "../src/bus/command-draft.js";
import { MemoryScheduler } from "../src/memory/scheduler.js";
import type { JobQueue } from "../src/memory/jobs.js";
import type { MemoryStore } from "../src/memory/store.js";
import { MemoryUsageLedger } from "../src/memory/usage-ledger.js";

const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Native IO forbidden in scheduler unit fixture");
  }),
}));
vi.mock("node:fs", async (original) => {
  const denied = Object.fromEntries(
    Object.entries(await original<typeof Fs>())
      .filter(([name]) => name !== "default" && name !== "promises")
      .map(([name, value]) => [name, typeof value === "function" ? io.denied : value]),
  );
  return { ...denied, default: denied, promises: io.denied };
});
vi.mock("node:fs/promises", async (original) => {
  const denied = Object.fromEntries(
    Object.entries(await original<typeof Files>())
      .filter(([name]) => name !== "default")
      .map(([name, value]) => [name, typeof value === "function" ? io.denied : value]),
  );
  return { ...denied, default: denied };
});
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));

const fixtures = new Set<ReturnType<typeof fixture>>();
const releases = new Set<() => void>();
// Expected RAM cleanup failures retain the original nurse, first tick and causes.
const retainedFaults = new Set<ReturnType<typeof fixture>>();
let blocked: AggregateError | undefined;

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  expect(fixtures.size + releases.size).toBe(0);
  io.denied.mockClear();
  vi.stubGlobal("fetch", io.denied);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  void promise.then(
    () => undefined,
    () => undefined,
  );
  releases.add(() => reject(new Error("Original RAM gate stopped during fixture cleanup")));
  return { promise, resolve, reject };
}
async function enteredBeforeSettlement(
  entered: Promise<unknown>,
  tick: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    entered,
    tick.then((result) => {
      if (result instanceof Error) throw result;
      throw new Error("Original tick settled before the expected RAM entry", { cause: result });
    }),
  ]);
}
function fixture() {
  const controller = new AbortController(),
    reason = new Error("memory stopped");
  const processor = {
    listPending: vi.fn().mockResolvedValue(["one.jsonl", "two.jsonl"]),
    processOne: vi.fn().mockResolvedValue(1),
  };
  const ownership = {
    kind: "memory-phase1",
    status: "running" as const,
    ownership_token: "fixture-owner",
    updated_at: Date.now(),
    lease_until: Date.now() + 600_000,
  };
  const jobs = ["one.jsonl", "two.jsonl"].map((job_key) => ({ ...ownership, job_key }));
  const ledger = new MemoryUsageLedger(io.denied);
  const queue = {
    enqueue: vi.fn(),
    claim: vi.fn((kind: string, excluded: readonly string[] = []) => {
      if (kind !== "memory-phase1") return null;
      const index = jobs.findIndex((job) => !excluded.includes(job.job_key));
      return index < 0 ? null : (jobs.splice(index, 1)[0] ?? null);
    }),
    assertUsageAvailable: vi.fn(() => ledger.assertAvailable()),
    usageRun: vi.fn((job: (typeof jobs)[number], assertCurrent: () => void) => {
      assertCurrent();
      if (job.status !== "running" || !job.ownership_token)
        throw new Error("Original claim missing");
      return ledger.run(job.kind, job.job_key, assertCurrent);
    }),
    extractionCheckpoint: vi.fn(() => undefined),
    isCurrent: vi.fn().mockReturnValue(true),
    heartbeat: vi.fn().mockReturnValue(true),
    complete: vi.fn().mockReturnValue(true),
    fail: vi.fn().mockReturnValue(true),
    defer: io.denied,
    setWatermark: io.denied,
    antibodyWorkspace: io.denied,
  };
  let firstStorageDrain: Promise<void> | undefined;
  const store = {
    pruneByUsage: vi.fn().mockResolvedValue(0),
    drain: vi.fn(
      (): Promise<void> =>
        (firstStorageDrain ??= (async () => {
          const originalUnits: Promise<unknown>[] = [];
          for (const mock of [processor.listPending, processor.processOne, store.pruneByUsage])
            for (const result of mock.mock.results) {
              const value: unknown = result.value;
              if (result.type === "return" && value instanceof Promise) originalUnits.push(value);
            }
          // Business failures belong to the tick; RAM storage owns only their physical settlement.
          await Promise.allSettled(originalUnits);
        })()),
    ),
  };
  const registry = {
    register: vi.fn().mockReturnValue({ id: "nurse" }),
    setStatus: vi.fn(),
    setDetail: vi.fn(),
    unregister: vi.fn(),
  };
  const scheduler = new MemoryScheduler({
    processor,
    queue: queue as unknown as JobQueue,
    store: store as unknown as MemoryStore,
    registry,
    signal: controller.signal,
  });
  const ticks = new Map<Promise<unknown>, PromiseSettledResult<unknown> | undefined>();
  const tick = scheduler.tick.bind(scheduler);
  vi.spyOn(scheduler, "tick").mockImplementation((...args) => {
    const original = tick(...args);
    ticks.set(original, undefined);
    void original.then(
      (value) => {
        ticks.set(original, { status: "fulfilled", value });
      },
      (reason: unknown) => {
        ticks.set(original, { status: "rejected", reason });
      },
    );
    return original;
  });
  const owned = {
    controller,
    reason,
    processor,
    queue,
    store,
    registry,
    scheduler,
    ownership,
    ticks,
    expectedCleanup: undefined as unknown,
    storageDrain: () => firstStorageDrain,
  };
  fixtures.add(owned);
  return owned;
}

afterEach(async () => {
  const failures: unknown[] = [];
  // This is the finally path even when an assertion fails before a held gate is released.
  for (const f of fixtures) f.controller.abort(f.reason);
  for (const release of releases) release();
  for (const f of fixtures) {
    await Promise.allSettled(f.ticks.keys());
    try {
      await f.storageDrain();
      if (f.expectedCleanup !== undefined) {
        expect(f.scheduler.cleanupFailure).toBe(f.expectedCleanup);
        expect(f.scheduler.hasResources).toBe(true);
        expect(f.registry.unregister).toHaveBeenCalledOnce();
        expect([...f.ticks.values()].every((result) => result?.status === "rejected")).toBe(true);
        retainedFaults.add(f);
      } else {
        expect(f.scheduler.cleanupFailure).toBeUndefined();
        expect(f.scheduler.hasResources).toBe(false);
      }
      if (f.registry.unregister.mock.calls.length) {
        expect(f.store.drain).toHaveBeenCalledOnce();
        expect(f.store.drain.mock.invocationCallOrder[0]).toBeLessThan(
          f.registry.unregister.mock.invocationCallOrder[0] ?? -1,
        );
      }
    } catch (cause) {
      failures.push(cause);
    }
  }
  try {
    expect(vi.getTimerCount()).toBe(0);
    expect(io.denied).not.toHaveBeenCalled();
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length) {
    blocked = new AggregateError(failures, "Original memory scheduler fixture retained", {
      cause: failures[0],
    });
    throw blocked;
  }
  // Do not call scheduler.drain: it would retry failed original unregister operations.
  fixtures.clear();
  releases.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MemoryScheduler retains real in-flight jobs and never acknowledges cancelled processing", () => {
  it("rejects pre-aborted ticks before registering or discovering work", async () => {
    const f = fixture();
    f.controller.abort(f.reason);
    await expect(f.scheduler.tick("sessions")).rejects.toBe(f.reason);
    expect(f.registry.register).not.toHaveBeenCalled();
    expect(f.processor.listPending).not.toHaveBeenCalled();
    expect(f.store.pruneByUsage).not.toHaveBeenCalled();
  });

  it("waits for discovery that ignores abort without enqueueing its late result", async () => {
    const f = fixture(),
      gate = deferred<string[]>(),
      entered = deferred<undefined>();
    f.processor.listPending.mockImplementationOnce(() => {
      entered.resolve(undefined);
      return gate.promise;
    });
    const outgoing = f.scheduler.tick("sessions").catch((error: unknown) => error);
    await enteredBeforeSettlement(entered.promise, outgoing);
    f.controller.abort(f.reason);
    let done = false;
    void outgoing.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(f.registry.unregister).not.toHaveBeenCalled();
    gate.resolve(["late"]);
    expect(await outgoing).toBe(f.reason);
    expect(f.queue.enqueue).not.toHaveBeenCalled();
    expect(f.queue.claim).not.toHaveBeenCalled();
    expect(f.store.pruneByUsage).not.toHaveBeenCalled();
    expect(f.registry.unregister).toHaveBeenCalledOnce();
  });

  it.each(["result", "ordinary", "storage"])(
    "waits for an ignored-abort job's real %s without marking it complete, failed or starting a peer",
    async (kind) => {
      const f = fixture(),
        gate = deferred<number>(),
        entered = deferred<undefined>();
      const failure =
        kind === "storage"
          ? new BusStorageError(new Error("commit failed"))
          : new Error("late processing failure");
      f.processor.processOne.mockImplementationOnce(async () => {
        entered.resolve(undefined);
        return gate.promise;
      });
      const outgoing = f.scheduler.tick("sessions").catch((error: unknown) => error);
      await enteredBeforeSettlement(entered.promise, outgoing);
      f.controller.abort(f.reason);
      let done = false;
      void outgoing.then(() => {
        done = true;
      });
      await Promise.resolve();
      expect(done).toBe(false);
      expect(f.registry.unregister).not.toHaveBeenCalled();
      if (kind === "result") gate.resolve(1);
      else gate.reject(failure);
      expect(await outgoing).toBe(kind === "result" ? f.reason : failure);
      expect(f.queue.complete).not.toHaveBeenCalled();
      expect(f.queue.fail).not.toHaveBeenCalled();
      expect(f.queue.claim.mock.calls.map(([kind]) => kind)).toEqual([
        "memory-session-exit",
        "memory-phase1",
      ]);
      expect(f.store.pruneByUsage).not.toHaveBeenCalled();
      expect(f.registry.unregister).toHaveBeenCalledOnce();
    },
  );

  it("does not mark typed processing failure as an ordinary failed job", async () => {
    const f = fixture(),
      failure = new BusStorageError(new Error("commit failed"));
    f.processor.processOne.mockRejectedValueOnce(failure);
    await expect(f.scheduler.tick("sessions")).rejects.toBe(failure);
    expect(f.queue.fail).not.toHaveBeenCalled();
    expect(f.queue.claim.mock.calls.map(([kind]) => kind)).toEqual([
      "memory-session-exit",
      "memory-phase1",
    ]);
    expect(f.store.pruneByUsage).not.toHaveBeenCalled();
  });

  it("does not swallow a typed prune failure as a successful zero", async () => {
    const f = fixture(),
      failure = new BusStorageError(new Error("prune storage failed"));
    f.store.pruneByUsage.mockRejectedValueOnce(failure);
    await expect(f.scheduler.tick("sessions")).rejects.toBe(failure);
  });

  it("unregisters a synchronously admitted nurse when its registration observer stops the scheduler", async () => {
    const f = fixture();
    f.registry.register.mockImplementationOnce(() => {
      f.controller.abort(f.reason);
      return { id: "nurse" };
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(f.reason);
    expect(f.registry.unregister).toHaveBeenCalledOnce();
    expect(f.processor.listPending).not.toHaveBeenCalled();
    expect(f.registry.setStatus).not.toHaveBeenCalled();
    expect(f.registry.setDetail).not.toHaveBeenCalled();
  });

  it("does not leak a partial nurse registration when an ordinary status observer fails", async () => {
    const f = fixture(),
      failure = new Error("observer failed");
    f.registry.setStatus.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(failure);
    expect(f.registry.unregister).toHaveBeenCalledOnce();
    expect(f.processor.listPending).not.toHaveBeenCalled();
    expect(f.processor.processOne).not.toHaveBeenCalled();
    expect(f.queue.claim).not.toHaveBeenCalled();
  });

  it("keeps the existing ordinary per-job failure behavior while not closing", async () => {
    const f = fixture();
    f.processor.processOne.mockRejectedValueOnce(new Error("ordinary job failed"));
    await expect(f.scheduler.tick("sessions")).resolves.toMatchObject({ done: 1, failed: 1 });
    expect(f.queue.fail).toHaveBeenCalledExactlyOnceWith(
      "memory-phase1",
      "one.jsonl",
      "fixture-owner",
      true,
      0,
    );
    expect(f.queue.complete).toHaveBeenCalledExactlyOnceWith(
      "memory-phase1",
      "two.jsonl",
      "fixture-owner",
      true,
    );
    expect(f.registry.unregister).toHaveBeenCalledOnce();
  });

  it("preserves the original typed processing cause when unregister also fails", async () => {
    const f = fixture(),
      failure = new BusStorageError(new Error("first commit failure")),
      cleanup = new Error("cleanup observer failed");
    f.expectedCleanup = cleanup;
    f.processor.processOne.mockRejectedValueOnce(failure);
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(failure);
  });

  it("retains both a genuine late processing failure and an ordinary unregister failure", async () => {
    const f = fixture(),
      failure = new Error("late processing failure"),
      cleanup = new Error("cleanup observer failed");
    f.expectedCleanup = cleanup;
    f.processor.processOne.mockImplementationOnce(async () => {
      f.controller.abort(f.reason);
      throw failure;
    });
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toMatchObject({
      cause: failure,
      errors: [failure, cleanup],
    });
  });

  it("preserves the typed partial-registration cause even if unregister fails", async () => {
    const f = fixture(),
      failure = new BusStorageError(new Error("registration commit failed")),
      cleanup = new Error("cleanup observer failed");
    f.expectedCleanup = cleanup;
    f.registry.setStatus.mockImplementationOnce(() => {
      throw failure;
    });
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(failure);
    expect(f.processor.listPending).not.toHaveBeenCalled();
    expect(f.registry.unregister).toHaveBeenCalledOnce();
    expect(f.scheduler.cleanupFailure).toBe(cleanup);
  });

  it("preserves a typed unregister failure after a genuine ordinary processing failure", async () => {
    const f = fixture(),
      failure = new Error("late processing failed"),
      cleanup = new BusStorageError(new Error("unregister commit failed"));
    f.expectedCleanup = cleanup;
    f.processor.processOne.mockImplementationOnce(async () => {
      f.controller.abort(f.reason);
      throw failure;
    });
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(cleanup);
    expect(f.queue.fail).not.toHaveBeenCalled();
  });

  it("does not hide the sole unregister failure after normal processing", async () => {
    const f = fixture(),
      cleanup = new Error("cleanup observer failed");
    f.expectedCleanup = cleanup;
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(cleanup);
    expect(f.queue.complete).toHaveBeenCalledTimes(2);
  });

  it("does not fall back to unregistered processing when partial-registration cleanup fails", async () => {
    const f = fixture(),
      failure = new Error("status observer failed"),
      cleanup = new Error("cleanup failed");
    f.expectedCleanup = cleanup;
    f.registry.setStatus.mockImplementationOnce(() => {
      throw failure;
    });
    f.registry.unregister.mockImplementationOnce(() => {
      throw cleanup;
    });
    await expect(f.scheduler.tick("sessions")).rejects.toMatchObject({
      cause: failure,
      errors: [failure, cleanup],
    });
    expect(f.processor.listPending).not.toHaveBeenCalled();
  });

  it("stops after a status observer abort without publishing detail or discovering jobs", async () => {
    const f = fixture();
    f.registry.setStatus.mockImplementationOnce(() => {
      f.controller.abort(f.reason);
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(f.reason);
    expect(f.registry.setDetail).not.toHaveBeenCalled();
    expect(f.registry.unregister).toHaveBeenCalledOnce();
    expect(f.processor.listPending).not.toHaveBeenCalled();
  });

  it("does not start a processor after a synchronous claim observer aborts", async () => {
    const f = fixture();
    f.queue.claim.mockReset().mockImplementationOnce(() => {
      f.controller.abort(f.reason);
      return { ...f.ownership, job_key: "one.jsonl" };
    });
    await expect(f.scheduler.tick("sessions")).rejects.toBe(f.reason);
    expect(f.processor.processOne).not.toHaveBeenCalled();
    expect(f.queue.complete).not.toHaveBeenCalled();
    expect(f.queue.fail).not.toHaveBeenCalled();
    expect(f.store.pruneByUsage).not.toHaveBeenCalled();
  });

  it.each(["result", "failure"])(
    "waits for already dispatched pruning's %s without reporting late success",
    async (kind) => {
      const f = fixture(),
        gate = deferred<number>(),
        entered = deferred<undefined>(),
        failure = new Error("late prune failed");
      f.store.pruneByUsage.mockImplementationOnce(async () => {
        entered.resolve(undefined);
        return gate.promise;
      });
      const outgoing = f.scheduler.tick("sessions").catch((error: unknown) => error);
      await enteredBeforeSettlement(entered.promise, outgoing);
      f.controller.abort(f.reason);
      let done = false;
      void outgoing.then(() => {
        done = true;
      });
      await Promise.resolve();
      expect(done).toBe(false);
      expect(f.registry.unregister).not.toHaveBeenCalled();
      if (kind === "result") gate.resolve(0);
      else gate.reject(failure);
      expect(await outgoing).toBe(kind === "result" ? f.reason : failure);
      expect(f.queue.complete).toHaveBeenCalledTimes(2);
      expect(f.registry.setDetail).toHaveBeenCalledExactlyOnceWith("nurse", "整理记忆");
      expect(f.registry.unregister).toHaveBeenCalledOnce();
    },
  );
});
