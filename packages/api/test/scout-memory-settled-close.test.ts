import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Memory from "@codant/core/memory";
import type { JobQueue, MemoryStore } from "@codant/core/memory";
import type { PheromoneBus } from "@codant/core/bus";
import { BusStorageError } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutMemory } from "../src/scout-memory.js";
import type { MemoryDegradedNotice } from "../src/scout-memory.js";

const ram = vi.hoisted(() => {
  const denied: unknown[] = [],
    pipelineResources = new Set<Promise<void>>(),
    schedulerResources = new Set<Promise<void>>();
  const deny = (): never => {
    const error = new Error("Memory close fixture external IO forbidden");
    denied.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>): Record<string, unknown> => {
    const ports = Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
    if ("realpath" in ports) Object.assign(ports.realpath as object, { native: deny });
    if ("promises" in source) ports.promises = block(source.promises as Record<string, unknown>);
    return { ...ports, default: ports };
  };
  return {
    deny,
    denied,
    block,
    pipelineResources,
    schedulerResources,
    pipeline: {
      get hasActiveWork() {
        return pipelineResources.size > 0;
      },
      drain: vi.fn(),
    },
    scheduler: {
      get hasResources() {
        return schedulerResources.size > 0;
      },
      tick: vi.fn(),
      drain: vi.fn(),
    },
  };
});
vi.mock("node:fs", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) =>
  ram.block(await original<Record<string, unknown>>()),
);
vi.mock("node:child_process", async (original) =>
  ram.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryPipeline: function () {
    return ram.pipeline;
  },
  MemoryScheduler: function () {
    return ram.scheduler;
  },
}));

const jobs: {
    original: Promise<unknown>;
    done: boolean;
    failure?: { reason: unknown };
    expected?: true;
  }[] = [],
  fixtures: ScoutMemory[] = [];
let retained: unknown;
function own<T>(original: Promise<T>): Promise<T> {
  if (jobs.some((job) => job.original === original)) return original;
  const job: (typeof jobs)[number] = { original, done: false };
  jobs.push(job);
  void original.then(
    () => {
      job.done = true;
    },
    (reason: unknown) => {
      job.done = true;
      job.failure = { reason };
    },
  );
  return original;
}
function accepted(...originals: Promise<unknown>[]): void {
  for (const original of originals) {
    const job = jobs.find((row) => row.original === original);
    expect(job?.failure).toBeDefined();
    if (job) job.expected = true;
  }
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.resetAllMocks();
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  if (
    jobs.some((job) => !job.done || (job.failure !== undefined && !job.expected)) ||
    fixtures.some((f) => f.hasActiveWork) ||
    ram.denied.length
  ) {
    retained = { jobs: [...jobs], fixtures: [...fixtures], ram };
    throw new Error("Original memory close graph retained", { cause: retained });
  }
  jobs.length = 0;
  fixtures.length = 0;
  vi.unstubAllGlobals();
});
function fixture() {
  const storeDrain = vi.fn(() => own(Promise.resolve())),
    onFatal = vi.fn<(error: BusStorageError) => void>(),
    onDegraded = vi.fn<(notice: MemoryDegradedNotice) => void>();
  ram.pipeline.drain.mockImplementation(() => own(Promise.resolve()));
  ram.scheduler.tick.mockImplementation(() => own(Promise.resolve()));
  ram.scheduler.drain.mockImplementation(() =>
    own(
      (async () => {
        await ram.pipeline.drain();
        await storeDrain();
      })(),
    ),
  );
  const memory = new ScoutMemory({
    bus: {} as PheromoneBus,
    modelClient: {} as ModelClient,
    memory: {
      root: "/RAM/memory",
      writeEnabled: true,
      drain: storeDrain,
    } as unknown as MemoryStore,
    jobQueue: {} as JobQueue,
    onFatal,
    onDegraded,
  });
  fixtures.push(memory);
  return { memory, storeDrain, onFatal, onDegraded };
}
function resource(owners: Set<Promise<void>>) {
  let confirm: (() => void) | undefined;
  const original = own(
    new Promise<void>((done) => {
      confirm = done;
    }),
  );
  owners.add(original);
  const closed = own(
    original.then(() => {
      owners.delete(original);
    }),
  );
  return {
    closed,
    confirm: () => {
      if (!confirm) throw new Error("Original RAM resource missing");
      confirm();
    },
  };
}

it("reports a settled ordinary sweep failure with its exact cause and static notice, then closes normally", async () => {
  const f = fixture(),
    reason = new Error("private source text must not enter the notice"),
    tick = own(Promise.reject(reason));
  ram.scheduler.tick.mockReturnValueOnce(tick);
  const caller = own(f.memory.sweepMemories("/RAM/sessions"));
  await expect(caller).rejects.toBe(reason);
  expect(f.onDegraded).toHaveBeenCalledExactlyOnceWith({
    reason: "sweep_failed",
    message: "本次记忆整理未完成；保留原来源与作业记录，请检查记忆状态。",
    cause: reason,
  });
  expect(f.onFatal).not.toHaveBeenCalled();
  accepted(tick, caller);
  await own(f.memory.drain());
  expect(f.storeDrain).toHaveBeenCalledOnce();
  expect(f.memory.hasActiveWork).toBe(false);
});

it("keeps the current physical-close cause after 32 historical failures and closes only after that original resource confirms", async () => {
  const f = fixture();
  for (let index = 0; index < 32; index++) {
    const reason = new Error("settled sweep " + index),
      tick = own(Promise.reject(reason));
    ram.scheduler.tick.mockReturnValueOnce(tick);
    const caller = own(f.memory.sweepMemories("/RAM/sessions"));
    await expect(caller).rejects.toBe(reason);
    expect(f.onDegraded.mock.calls.at(-1)?.[0].cause).toBe(reason);
    accepted(tick, caller);
  }
  const held = resource(ram.pipelineResources),
    reason = new Error("Original capacity resource close failed"),
    physical = own(Promise.reject(reason));
  let schedulerClose: Promise<void> | undefined;
  ram.pipeline.drain.mockReturnValueOnce(physical);
  ram.scheduler.drain.mockImplementationOnce(
    () => (schedulerClose = own(ram.pipeline.drain() as Promise<void>)),
  );
  const closing = own(f.memory.drain());
  const outcome: unknown = await closing.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof AggregateError)) throw new Error("Original physical-close failure lost");
  expect(outcome.errors).toContain(reason);
  expect(f.memory.hasActiveWork).toBe(true);
  expect(f.storeDrain).not.toHaveBeenCalled();
  if (!schedulerClose) throw new Error("Original scheduler close missing");
  accepted(physical, closing);
  held.confirm();
  await held.closed;
  await own(f.memory.drain());
  expect(ram.scheduler.tick).toHaveBeenCalledTimes(32);
  expect(f.storeDrain).toHaveBeenCalledOnce();
  expect(f.memory.hasActiveWork).toBe(false);
});

it("refuses a scheduler's resolved drain while its original resource remains live", async () => {
  const f = fixture();
  await own(f.memory.sweepMemories("/RAM/sessions"));
  const held = resource(ram.schedulerResources),
    closing = own(f.memory.drain());
  await expect(closing).rejects.toThrow("Memory drain failed");
  expect(f.memory.hasActiveWork).toBe(true);
  accepted(closing);
  held.confirm();
  await held.closed;
  await own(f.memory.drain());
  expect(ram.scheduler.tick).toHaveBeenCalledOnce();
  expect(f.memory.hasActiveWork).toBe(false);
});

it("preserves a typed storage fatal and stops new admission even after all RAM resources settle", async () => {
  const f = fixture(),
    reason = new BusStorageError(new Error("Original durable storage failure")),
    tick = own(Promise.reject(reason));
  ram.scheduler.tick.mockReturnValueOnce(tick);
  const caller = own(f.memory.sweepMemories("/RAM/sessions"));
  await expect(caller).rejects.toBe(reason);
  expect(f.onFatal).toHaveBeenCalledExactlyOnceWith(reason);
  expect(f.onDegraded).not.toHaveBeenCalled();
  accepted(tick, caller);
  await own(f.memory.sweepMemories("/RAM/late"));
  expect(ram.scheduler.tick).toHaveBeenCalledOnce();
  const closing = own(f.memory.drain());
  await expect(closing).rejects.toMatchObject({ cause: reason, errors: [reason] });
  expect(f.storeDrain).toHaveBeenCalledOnce();
  expect(f.memory.hasActiveWork).toBe(false);
  accepted(closing);
});
