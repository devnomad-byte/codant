import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JobQueue } from "../src/memory/jobs.js";
import type * as PrivateDatabase from "../src/memory/private-database.js";
import { MemoryScheduler } from "../src/memory/scheduler.js";
import type { MemoryProcessor } from "../src/memory/scheduler.js";
import type { MemoryStore } from "../src/memory/store.js";
import type { MemoryUsageRun } from "../src/memory/index.js";
import { memoryUsageRunRequests } from "../src/memory/usage-ledger.js";
import { modelCapacitySchema, resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { ModelAttemptAccounting } from "../src/model/attempt-accounting.js";

// Keep real SQLite, path identities and transactions. Only platform-specific
// private ACL inspection is substituted inside an explicitly owned D fixture.
const hooks = vi.hoisted(() => ({ count: 0, second: undefined as (() => void) | undefined }));
vi.mock("../src/memory/private-database.js", async (original) => {
  const actual = await original<typeof PrivateDatabase>();
  return {
    ...actual,
    inspectPrivateMemoryDatabase: async (root: string) => {
      const result = {
        root: await lstat(root, { bigint: true }),
        database: await lstat(join(root, "memory.db"), { bigint: true }),
      };
      if (++hooks.count === 2) hooks.second?.();
      return result;
    },
  };
});

let directory: string | undefined, queue: JobQueue | undefined, root: string;
const samePath = (a: string, b: string): boolean =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

beforeEach(async () => {
  hooks.count = 0;
  hooks.second = undefined;
  const supplied = process.env.CODANT_ACCEPTANCE_FIXTURE;
  if (
    !supplied ||
    !isAbsolute(supplied) ||
    (process.platform === "win32" && parse(supplied).root.toLowerCase() !== "d:\\")
  )
    throw new Error("A dedicated absolute D fixture is required");
  root = resolve(supplied);
  if (!samePath(await realpath(root), root)) throw new Error("Fixture root identity changed");
  const created = resolve(await mkdtemp(join(root, "ddd19-queue-")));
  if (
    !created.toLowerCase().startsWith((root + sep).toLowerCase()) ||
    !samePath(await realpath(created), created)
  )
    throw new Error("Fixture directory escaped its root");
  directory = created;
  queue = JobQueue.open(created);
});

afterEach(async () => {
  queue?.close();
  queue = undefined;
  if (directory !== undefined) {
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      !directory.toLowerCase().startsWith((root + sep).toLowerCase()) ||
      !samePath(await realpath(directory), directory)
    )
      throw new Error("Original fixture identity changed; cleanup refused");
    await rm(directory, { recursive: true });
    directory = undefined;
  }
  vi.restoreAllMocks();
});

function claim() {
  if (!queue) throw new Error("queue unavailable");
  queue.enqueue("memory-phase1", "synthetic.jsonl");
  const job = queue.claim("memory-phase1");
  if (!job) throw new Error("claim unavailable");
  return job;
}
function currentQueue(): JobQueue {
  if (!queue) throw new Error("queue unavailable");
  return queue;
}
function request(job: ReturnType<typeof claim>): ReturnType<JobQueue["usageRun"]> {
  if (!queue) throw new Error("queue unavailable");
  const run = queue.usageRun(job, () => {});
  run.request("extract", {});
  return run;
}
function firstRequest(run: ReturnType<JobQueue["usageRun"]>): ModelAttemptAccounting {
  const accounting = memoryUsageRunRequests(run)?.[0];
  if (!accounting) throw new Error("missing accounting");
  return accounting;
}
const attempt = {
  attempt: 1,
  provider: "fixture",
  model: "fixture",
  wire: "openai-chat-completions" as const,
  inputEstimate: 1,
  outputLimit: 1,
};

describe("DDD19 shutdown unsent queue transaction", () => {
  it("preserves a legacy-shaped or empty run without original proof", async () => {
    const job = claim(),
      q = currentQueue(),
      run = request(job),
      accounting = firstRequest(run);
    const legacy: MemoryUsageRun = {
      jobId: run.jobId,
      runId: run.runId,
      request: run.request,
    };
    expect(await q.deferShutdownUnsent(job, legacy, () => true)).toBe(false);
    const forged = Object.assign({}, legacy, { requests: () => [accounting] });
    expect(await q.deferShutdownUnsent(job, forged, () => true)).toBe(false);
    const empty = q.usageRun(job, () => {});
    expect(await q.deferShutdownUnsent(job, empty, () => true)).toBe(false);
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("settles the original queued job only after scheduler and capacity resources drain", async () => {
    const q = currentQueue(),
      controller = new AbortController();
    const capacity = new ModelCapacityOwner({ now: () => 0, schedule: () => () => {} });
    capacity.apply(
      1,
      resolveCapacityConfig(
        modelCapacitySchema.parse({
          groups: {
            g: {
              scope: "account",
              max_concurrency: 1,
              source_kind: "user",
              source: "fixture",
              observed_at: "2026-10-29",
            },
          },
        }),
        { fixture: { base_url: "https://fixture.invalid", capacity_groups: ["g"] } },
        { fixture: { provider: "fixture" } },
      ),
    );
    const binding = capacity.bind({ kind: "model", name: "fixture" });
    await capacity.acquire(
      capacity.createRequest(binding, {
        purpose: "conversation",
        demand: { kind: "tokens", input: 1, output: 1 },
      }),
    );
    let entered!: () => void;
    const waiting = new Promise<void>((done) => {
      entered = done;
    });
    const processor: MemoryProcessor = {
      listPending: async () => ["synthetic.jsonl"],
      processOne: async (_name, _directory, _owner, job) => {
        if (!job?.usage) throw new Error("missing original usage owner");
        const accounting = job.usage.request("extract", {});
        const original = capacity.acquire(
          capacity.createRequest(binding, {
            purpose: "memory",
            demand: { kind: "tokens", input: 1, output: 1 },
            signal: job.signal,
            accounting,
          }),
        );
        entered();
        await original;
        throw new Error("fixture must never send");
      },
      drain: async () => {},
    };
    const store = { drain: async () => {}, pruneByUsage: async () => 0 } as unknown as MemoryStore;
    const registry = {
      register: () => ({ id: "nurse" }),
      setStatus: () => {},
      setDetail: () => {},
      unregister: () => {},
    };
    const scheduler = new MemoryScheduler({
      queue: q,
      processor,
      store,
      registry,
      signal: controller.signal,
    });
    const tick = scheduler.tick(root, false).catch((error: unknown) => error);
    let drained = false;
    try {
      await waiting;
      controller.abort(new Error("original shutdown"));
      await tick;
      await scheduler.drain();
      expect(q.status("memory-phase1", "synthetic.jsonl")).toBe("running");
      const confirms = (accounting: ModelAttemptAccounting, signal: AbortSignal) =>
        drained && capacity.confirmsShutdownUnsent(accounting, signal);
      expect(await scheduler.settleShutdownUnsent(confirms, () => true)).toBe(false);
      capacity.close();
      await capacity.drain();
      drained = true;
      expect(await scheduler.settleShutdownUnsent(confirms, () => true)).toBe(true);
      expect(q.status("memory-phase1", "synthetic.jsonl")).toBe("pending");
    } finally {
      controller.abort();
      await tick;
      await scheduler.drain();
      capacity.close();
      await capacity.drain();
    }
  });

  it("returns the original claim without changing retry count or watermark", async () => {
    const job = claim(),
      run = request(job),
      q = currentQueue();
    expect(q.setWatermark(job.kind, job.job_key, "original-watermark", job.ownership_token)).toBe(
      true,
    );
    expect(await q.deferShutdownUnsent(job, run, () => true)).toBe(true);
    const reclaimed = q.claim(job.kind);
    expect(reclaimed).toMatchObject({
      retry_remaining: job.retry_remaining,
      input_watermark: "original-watermark",
    });
  });

  it("preserves a claim with any started request in this run", async () => {
    const job = claim(),
      run = request(job),
      q = currentQueue();
    const accounting = firstRequest(run);
    accounting.begin(attempt).unknown("cancelled");
    expect(await q.deferShutdownUnsent(job, run, () => true)).toBe(false);
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("preserves a claim with a prior unsettled usage record", async () => {
    const original = claim(),
      q = currentQueue(),
      old = request(original);
    firstRequest(old).begin(attempt);
    expect(q.defer(original.kind, original.job_key, original.ownership_token)).toBe(true);
    const job = q.claim(original.kind);
    if (!job) throw new Error("claim unavailable");
    const run = request(job);
    expect(await q.deferShutdownUnsent(job, run, () => true)).toBe(false);
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("rolls back if the normal shutdown guard changes before commit", async () => {
    const job = claim(),
      run = request(job),
      q = currentQueue();
    let checks = 0;
    await expect(q.deferShutdownUnsent(job, run, () => ++checks < 3)).rejects.toThrow(
      "正常关闭状态变化",
    );
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("does not return a claim after its original lease expires", async () => {
    const now = Date.now(),
      clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const job = claim(),
      run = request(job),
      q = currentQueue();
    clock.mockReturnValue(now + 600_001);
    expect(await q.deferShutdownUnsent(job, run, () => true)).toBe(false);
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("rolls back when the original lease expires during the private identity check", async () => {
    const now = Date.now(),
      clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const job = claim(),
      run = request(job),
      q = currentQueue();
    hooks.second = () => {
      clock.mockReturnValue(now + 600_001);
    };
    await expect(q.deferShutdownUnsent(job, run, () => true)).rejects.toThrow("租约已过期");
    expect(q.status(job.kind, job.job_key)).toBe("running");
  });

  it("seals the original queue if commit acknowledgement is lost", async () => {
    const job = claim(),
      run = request(job),
      q = currentQueue(),
      original = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      original.call(this, sql);
      if (sql === "COMMIT") throw new Error("synthetic acknowledgement loss");
    });
    await expect(q.deferShutdownUnsent(job, run, () => true)).rejects.toMatchObject({
      name: "MemoryPhase1StorageError",
    });
    expect(() => q.status(job.kind, job.job_key)).toThrow("结果未确认");
  });
});
