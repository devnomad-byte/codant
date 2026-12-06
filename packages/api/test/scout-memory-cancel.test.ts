import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type * as Fs from "node:fs";
import type * as Files from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntRegistry, LogicalHistorySource } from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import { JobQueue, MemoryPipeline, MemoryStore, runMigrations } from "@codant/core/memory";
import { ModelClient } from "@codant/core/model";
import type { NeutralResult, WireAdapter } from "@codant/core/model";

import { ScoutMemory } from "../src/scout-memory.js";

const io = vi.hoisted(() => ({
  read: vi.fn(),
  lstat: vi.fn(),
  failures: [] as Error[],
  deny: (): never => {
    const error = new Error("Unexpected native IO in ScoutMemory cancellation fixture");
    io.failures.push(error);
    throw error;
  },
}));
vi.mock("node:fs", async (original) => {
  Object.assign(io.deny, { native: io.deny });
  const denied = Object.fromEntries(
    Object.entries(await original<typeof Fs>())
      .filter(([name]) => name !== "default" && name !== "promises")
      .map(([name, value]) => [name, typeof value === "function" ? io.deny : value]),
  );
  return { ...denied, default: denied, promises: io.deny };
});
vi.mock("node:fs/promises", async (original) => {
  const denied = Object.fromEntries(
    Object.entries(await original<typeof Files>())
      .filter(([name]) => name !== "default")
      .map(([name, value]) => [name, typeof value === "function" ? io.deny : value]),
  );
  const ports = { ...denied, readFile: io.read, lstat: io.lstat };
  return { ...ports, default: ports };
});
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));

const empty: NeutralResult = {
  text: "[]",
  toolCalls: [],
  usage: {},
  finishReason: "stop",
  model: "fixture",
};
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const fixtures: {
  memory: ScoutMemory;
  model: ModelClient;
  store: MemoryStore;
  queue: JobQueue;
  db: DatabaseSync;
  registry: AntRegistry;
  operations: Promise<unknown>[];
  sources: { closes: number }[];
  release(): void;
  signal(): AbortSignal | undefined;
  drain(): Promise<void>;
  failure?: Error;
  outcome?: unknown;
  firstDrain?: Promise<void>;
}[] = [];
// Expected fatal failures retain their original owner, first drain and same cause.
const retainedFaults = new Set<(typeof fixtures)[number]>();
let blocked: AggregateError | undefined;
let sequence = 0;

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  expect(fixtures).toHaveLength(0);
  expect(io.failures).toHaveLength(0);
  vi.stubGlobal("fetch", io.deny);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const f of fixtures) {
    f.release();
    f.memory.stop();
    const draining = f.drain();
    for (const result of await Promise.allSettled(f.operations))
      if (
        result.status === "rejected" &&
        result.reason !== f.signal()?.reason &&
        result.reason !== f.failure
      )
        failures.push(result.reason);
    try {
      await draining;
      if (f.failure instanceof BusStorageError)
        failures.push(new Error("Expected fatal late failure was lost"));
    } catch (error) {
      f.outcome = error;
      if (
        f.failure instanceof BusStorageError &&
        error instanceof AggregateError &&
        error.errors.length === 1 &&
        error.errors[0] === f.failure
      )
        retainedFaults.add(f);
      else failures.push(error);
    }
    if (f.memory.hasActiveWork || f.registry.list().length !== 0)
      failures.push(new Error("Original memory/nurse owner is not drained"));
    if (f.sources.some((source) => source.closes !== 1))
      failures.push(new Error("Original RAM history source was not closed exactly once"));
    try {
      f.model.close();
      await f.model.drain();
      if (f.model.hasActiveWork || f.model.capacitySnapshot().status !== "closed")
        throw new Error("Original ModelClient is not closed");
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 0) {
      try {
        // Scheduler's original first drain already joined the real Store.
        f.store.close();
        f.queue.close();
        f.db.close();
        expect(f.db.isOpen).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  failures.push(...io.failures);
  if (vi.getTimerCount() !== 0) failures.push(new Error("Original nurse heartbeat is still live"));
  if (failures.length > 0) {
    blocked = new AggregateError(failures, "ScoutMemory fixture retains original owners");
    throw blocked;
  }
  fixtures.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// The orchestrators and SQLite queue are real. Only source/config/storage and the
// adapter's original deferred completion are RAM ports, not HTTP or disk evidence.
function fixture(holdBind = false) {
  const root = resolve(
    process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(),
    `scout-memory-ram-${++sequence}`,
  );
  const workspace = resolve(root, "workspace");
  const sessions = resolve(root, "sessions");
  const name = "fixture.arc-1.jsonl";
  const sourcePath = resolve(sessions, name);
  const configPath = resolve(root, "config.toml");
  const config =
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="https://memory.fixture.invalid/v1"\nauth="none"\nrequest_max_retries=0\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n';
  const entered = deferred<undefined>(),
    gate = deferred<NeutralResult>(),
    bindEntered = deferred<undefined>(),
    bindGate = deferred<undefined>();
  const operations: Promise<unknown>[] = [];
  const sources: { closes: number }[] = [];
  const releases = [() => gate.resolve(empty), () => bindGate.resolve(undefined)];
  const own = <T>(original: Promise<T>): Promise<T> => {
    operations.push(original);
    void original.catch(() => undefined);
    return original;
  };
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", configPath);
  vi.stubEnv("CODANT_AUTH_FILE", resolve(root, "auth.toml"));
  vi.stubEnv("CODANT_MEMORY", "on");
  io.read.mockImplementation((path: unknown) =>
    own(
      (async () => {
        if (path !== configPath) return io.deny();
        bindEntered.resolve(undefined);
        if (holdBind) await bindGate.promise;
        return config;
      })(),
    ),
  );
  io.lstat.mockImplementation(async (path: unknown) => {
    if (path !== sourcePath) return io.deny();
    return { isFile: () => true };
  });
  const model = new ModelClient({ configFile: configPath, authFile: resolve(root, "auth.toml") });
  const store = new MemoryStore(root);
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  const queue = new JobQueue(db);
  const registry = new AntRegistry();
  const onFatal = vi.fn();
  const memory = new ScoutMemory({
    bus: new PheromoneBus(new FakeClock()),
    modelClient: model,
    memory: store,
    jobQueue: queue,
    registry,
    onFatal,
  });
  let signal: AbortSignal | undefined;
  const owner: (typeof fixtures)[number] = {
    memory,
    model,
    store,
    queue,
    db,
    registry,
    operations,
    sources,
    release: () => releases.forEach((release) => release()),
    signal: () => signal,
    drain: () => {
      owner.firstDrain ??= memory.drain();
      void owner.firstDrain.catch(() => undefined);
      return owner.firstDrain;
    },
  };
  fixtures.push(owner);
  runMigrations(db);
  const raw = [
    { role: "system", name: "codant_session_context", version: 1, workspaceRoot: workspace },
    { role: "user", content: "remember this stable project convention for future work" },
    { role: "assistant", content: "the stable project convention remains applicable" },
  ].map((record) => JSON.stringify(record) + "\n");
  const open = vi
    .spyOn(LogicalHistorySource, "open")
    .mockImplementation((path, _files, current) => {
      if (path !== sourcePath) return io.deny();
      signal ??= current;
      const state = { closes: 0 };
      sources.push(state);
      const source = {
        async *lines(readSignal?: AbortSignal) {
          for (const line of raw) {
            readSignal?.throwIfAborted();
            yield { raw: line };
          }
        },
        close: () => {
          state.closes += 1;
          return own(Promise.resolve());
        },
      };
      current?.throwIfAborted();
      return own(Promise.resolve(source as unknown as LogicalHistorySource));
    });
  const pending = vi.spyOn(store, "listUnprocessed").mockResolvedValue([]);
  vi.spyOn(store, "pendingAutomatic").mockResolvedValue([]);
  vi.spyOn(store, "knownAutomatic").mockResolvedValue(undefined);
  vi.spyOn(store, "hasProcessed").mockReturnValue(false);
  const prepare = vi.spyOn(store, "prepareAutomatic").mockImplementation(io.deny);
  const commit = vi.spyOn(store, "commitAutomatic").mockImplementation(io.deny);
  const processed = vi.spyOn(store, "markProcessed").mockImplementation(io.deny);
  const prune = vi.spyOn(store, "pruneByUsage").mockImplementation(io.deny);
  const claim = vi.spyOn(queue, "claim");
  const completeJob = vi.spyOn(queue, "complete");
  const failJob = vi.spyOn(queue, "fail");
  const originalBind = model.bind.bind(model);
  const bind = vi.spyOn(model, "bind").mockImplementation((...args) => own(originalBind(...args)));
  const complete = vi.fn<WireAdapter["complete"]>().mockImplementation((_bound, request) => {
    signal = request.signal;
    entered.resolve(undefined);
    return own(gate.promise);
  });
  const adapterFor = model.adapterFor.bind(model);
  vi.spyOn(model, "adapterFor").mockImplementation((bound) => {
    const adapter = adapterFor(bound);
    vi.spyOn(adapter, "complete").mockImplementation(complete);
    return adapter;
  });
  const originalSweep = memory.sweepMemories.bind(memory);
  const sweep = vi
    .spyOn(memory, "sweepMemories")
    .mockImplementation((...args) => own(originalSweep(...args)));
  const start = () =>
    own(memory.onCompacted("original source, not this summary", workspace, sourcePath));
  const wait = (entry: Promise<unknown>, original: Promise<unknown>) =>
    Promise.race([
      entry,
      original.then(
        () => {
          throw new Error("Original work settled before expected RAM entry");
        },
        (error: unknown) => {
          throw error;
        },
      ),
    ]);
  return {
    owner,
    memory,
    model,
    store,
    queue,
    db,
    registry,
    own,
    releases,
    signal: owner.signal,
    captureSignal: (current?: AbortSignal) => {
      signal = current;
    },
    entered,
    gate,
    bindEntered,
    bindGate,
    bind,
    complete,
    onFatal,
    pending,
    open,
    prepare,
    commit,
    processed,
    prune,
    claim,
    completeJob,
    failJob,
    sweep,
    sessions,
    name,
    workspace,
    sourcePath,
    start,
    wait,
    work: () => {
      const original = sweep.mock.results[0];
      if (original?.type !== "return") throw new Error("Original sweep was not dispatched");
      return original.value;
    },
    drain: owner.drain,
  };
}

describe("DDD19 original compaction archive admission", () => {
  function expectNoAdmission(f: ReturnType<typeof fixture>) {
    expect(f.db.prepare("SELECT kind FROM jobs").all()).toEqual([]);
    expect(f.sweep).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  }

  function holdArchiveStat(f: ReturnType<typeof fixture>) {
    const entered = deferred<undefined>(),
      release = deferred<undefined>();
    f.releases.push(() => release.resolve(undefined));
    io.lstat.mockImplementationOnce(async (source: unknown) => {
      expect(source).toBe(f.sourcePath);
      entered.resolve(undefined);
      await release.promise;
      return { isFile: () => true };
    });
    return { entered: entered.promise, release: () => release.resolve(undefined) };
  }

  it("rejects invalid, missing or nonregular archives before starting a memory job", async () => {
    const f = fixture();
    io.lstat.mockClear();
    const accept = (source?: string) => f.memory.onCompacted("auxiliary", f.workspace, source);
    for (const source of [undefined, f.name, resolve(f.workspace, f.name)]) {
      await expect(accept(source)).rejects.toThrow(/来源无效/u);
    }
    expect(io.lstat).not.toHaveBeenCalled();

    const missing = resolve(f.sessions, "missing.arc-2.jsonl"),
      cause = Object.assign(new Error("Original archive missing"), { code: "ENOENT" });
    io.lstat.mockRejectedValueOnce(cause);
    await expect(accept(missing)).rejects.toBe(cause);
    expect(io.lstat).toHaveBeenLastCalledWith(missing);
    for (const kind of ["directory", "link"] as const) {
      io.lstat.mockResolvedValueOnce({
        isFile: () => false,
        isDirectory: () => kind === "directory",
        isSymbolicLink: () => kind === "link",
      });
      await expect(accept(f.sourcePath)).rejects.toThrow(/必须为普通文件/u);
      expect(io.lstat).toHaveBeenLastCalledWith(f.sourcePath);
    }
    expectNoAdmission(f);
  });

  it("checks the write gate both before metadata IO and after the original archive stat", async () => {
    const f = fixture(),
      writing = vi.spyOn(f.store, "writeEnabled", "get").mockReturnValue(false);
    io.lstat.mockClear();
    await expect(
      f.memory.onCompacted("auxiliary", f.workspace, f.sourcePath),
    ).resolves.toBeUndefined();
    expect(io.lstat).not.toHaveBeenCalled();

    writing.mockReturnValue(true);
    const stat = holdArchiveStat(f);
    const acceptance = f.memory.onCompacted("auxiliary", f.workspace, f.sourcePath);
    const failure = f.own(acceptance.catch((error: unknown) => error));
    await f.wait(stat.entered, acceptance);
    expectNoAdmission(f);
    // The already accepted operation rechecks the backing store's current policy after lstat.
    writing.mockReturnValue(false);
    stat.release();
    expect(await failure).toMatchObject({ message: expect.stringMatching(/写入已关闭/u) });
    expectNoAdmission(f);
  });

  it("drains the original archive stat on stop without admitting it or later calls", async () => {
    const f = fixture(),
      stat = holdArchiveStat(f);
    io.lstat.mockClear();
    const acceptance = f.memory.onCompacted("auxiliary", f.workspace, f.sourcePath);
    const failure = f.own(acceptance.catch((error: unknown) => error));
    await f.wait(stat.entered, acceptance);
    const draining = f.drain(),
      settled = vi.fn();
    void draining.then(settled, settled);
    const stopped = await f.memory
      .onCompacted("auxiliary", f.workspace, f.sourcePath)
      .catch((cause: unknown) => cause);
    expect(stopped).toBeInstanceOf(Error);
    expect(f.memory.hasActiveWork).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(io.lstat).toHaveBeenCalledTimes(1);
    expectNoAdmission(f);

    stat.release();
    expect(await failure).toBe(stopped);
    await draining;
    expect(f.memory.hasActiveWork).toBe(false);
    expectNoAdmission(f);
  });
});

describe("ScoutMemory actually consumes the core pipeline cancellation contract", () => {
  it("actually stops the job scheduler from acknowledging a late processor result", async () => {
    const f = fixture(),
      gate = deferred<number>(),
      entered = deferred<undefined>();
    f.releases.push(() => gate.resolve(1));
    f.pending.mockResolvedValue([f.name]);
    const process = vi
      .spyOn(MemoryPipeline.prototype, "processOne")
      .mockImplementation((name, directory, owner, job) => {
        expect([name, directory, owner]).toEqual([f.name, f.sessions, undefined]);
        expect(job?.usage).toBeDefined();
        job?.assertCurrent();
        f.captureSignal(job?.signal);
        entered.resolve(undefined);
        return f.own(gate.promise);
      });
    const outgoing = f.sweep(f.sessions);
    await f.wait(entered.promise, outgoing);
    expect(process).toHaveBeenCalledOnce();
    expect(
      f.claim.mock.results.filter((result) => result.type === "return" && result.value !== null),
    ).toHaveLength(1);
    const claimed = f.db.prepare("SELECT * FROM jobs").get();
    expect(claimed).toMatchObject({ kind: "memory-phase1", job_key: f.name, status: "running" });
    const claimCalls = f.claim.mock.calls.length;
    const draining = f.drain();
    let done = false;
    void draining.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    await Promise.resolve();
    expect(f.signal()?.aborted).toBe(true);
    expect(done).toBe(false);
    expect(f.memory.hasActiveWork).toBe(true);
    expect(f.registry.listByCaste("nurse")).toHaveLength(1);
    gate.resolve(1);
    await draining;
    await expect(outgoing).rejects.toBe(f.signal()?.reason);
    expect(f.completeJob).not.toHaveBeenCalled();
    expect(f.failJob).not.toHaveBeenCalled();
    expect(f.claim).toHaveBeenCalledTimes(claimCalls);
    expect(f.db.prepare("SELECT * FROM jobs").get()).toEqual(claimed);
    expect(f.prune).not.toHaveBeenCalled();
    expect(f.memory.hasActiveWork).toBe(false);
  });

  it("aborts its actual pipeline signal but waits for an ignoring model before a quiet normal drain", async () => {
    const f = fixture();
    await f.start(); // The ACK confirms queue acceptance, not the model's completion.
    await f.wait(f.entered.promise, f.work());
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(f.bind).toHaveBeenCalledOnce();
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.signal()).toBeInstanceOf(AbortSignal);
    const draining = f.drain();
    let done = false;
    void draining.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    await Promise.resolve();
    expect(f.signal()?.aborted).toBe(true);
    expect(done).toBe(false);
    expect(f.memory.hasActiveWork).toBe(true);
    f.gate.resolve(empty);
    await draining;
    await expect(f.work()).rejects.toBe(f.signal()?.reason);
    expect(f.onFatal).not.toHaveBeenCalled();
    expect(f.memory.hasActiveWork).toBe(false);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.processed).not.toHaveBeenCalled();
    expect(f.completeJob).not.toHaveBeenCalled();
    expect(f.failJob).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "preserves a genuine late failure, including typed fatal: %s",
    async (typed) => {
      const f = fixture(),
        failure = typed
          ? new BusStorageError(new Error("commit failed"))
          : new Error("late model failure");
      f.owner.failure = failure;
      await f.start();
      await f.wait(f.entered.promise, f.work());
      const draining = f.drain();
      f.gate.reject(failure);
      const outcome: unknown = await draining.catch((error: unknown) => error);
      if (typed) {
        expect(outcome).toBeInstanceOf(AggregateError);
        if (!(outcome instanceof AggregateError))
          throw new Error("Expected original drain failure");
        expect(outcome.errors).toHaveLength(1);
        expect(outcome.errors[0]).toBe(failure);
        expect(outcome.cause).toBe(failure);
      } else expect(outcome).toBeUndefined();
      expect(f.owner.firstDrain).toBe(draining);
      await expect(f.work()).rejects.toBe(failure);
      expect(f.onFatal).toHaveBeenCalledTimes(typed ? 1 : 0);
      if (typed) expect(f.onFatal.mock.calls[0]?.[0]).toBe(failure);
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.processed).not.toHaveBeenCalled();
      expect(f.completeJob).not.toHaveBeenCalled();
      expect(f.failJob).not.toHaveBeenCalled();
      expect(f.memory.hasActiveWork).toBe(false);
    },
  );

  it("waits for a dispatched bind but starts no model request after it returns late", async () => {
    const f = fixture(true);
    await f.start();
    await f.wait(f.bindEntered.promise, f.work());
    expect(f.bind).toHaveBeenCalledOnce();
    const binding = f.bind.mock.results[0];
    if (binding?.type !== "return") throw new Error("Original ModelClient.bind was not dispatched");
    let done = false;
    const draining = f.drain();
    void draining.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    await Promise.resolve();
    expect(f.signal()?.aborted).toBe(true);
    expect(done).toBe(false);
    expect(f.memory.hasActiveWork).toBe(true);
    f.bindGate.resolve(undefined);
    expect(await binding.value).toMatchObject({
      alias: "fixture",
      provider: "fixture",
      model: "fixture",
    });
    await draining;
    await expect(f.work()).rejects.toBe(f.signal()?.reason);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.processed).not.toHaveBeenCalled();
    expect(f.completeJob).not.toHaveBeenCalled();
    expect(f.failJob).not.toHaveBeenCalled();
    expect(f.memory.hasActiveWork).toBe(false);
    expect(f.onFatal).not.toHaveBeenCalled();
  });
});
