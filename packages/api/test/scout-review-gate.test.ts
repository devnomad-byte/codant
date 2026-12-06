import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AntRegistry } from "@codant/core/ant";
import type * as Ant from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutRuntime } from "../src/scout.js";
import { ScoutReview } from "../src/scout-review.js";

const mocks = vi.hoisted(() => ({
  work: Promise.withResolvers<undefined>(),
  review: vi.fn(),
  diff: vi.fn(),
  prepare: vi.fn(),
  merge: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  reviewDiff: mocks.review,
  buildChangeDiff: mocks.diff,
  prepareWorktree: mocks.prepare,
  mergeBack: mocks.merge,
  cleanupWorktree: mocks.cleanup,
  WorkerAnt: class {
    id = "fixture-worker";
    runTask(): Promise<void> {
      return mocks.work.promise;
    }
    takeChanged(): Map<string, { backupPath?: string }> {
      return new Map();
    }
  },
}));
let runtime: ScoutRuntime | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.work = Promise.withResolvers<undefined>();
  mocks.diff.mockResolvedValue("+ changed");
  mocks.review.mockResolvedValue({ verdict: "pass", findings: [] });
  mocks.prepare.mockImplementation(async (taskId: string) => ({
    taskId,
    dir: "mock-worktree",
    baseSha: "base",
    rootWorkspace: "unused",
  }));
  mocks.merge.mockResolvedValue({ ok: true, conflicts: [], diffBytes: 10 });
  mocks.cleanup.mockResolvedValue(undefined);
});
afterEach(() => {
  runtime?.stop();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});
function completed(bus: PheromoneBus, id: string): void {
  const lease = bus.taskGet(id).lease;
  if (!lease) throw new Error("Missing fixture lease");
  bus.setAcceptance(id, lease.agentId, lease.generation, "old worker completion");
  bus.release(id, lease.agentId, lease.generation);
}

it.each(["pass", "warn", "fail", "critical", "unavailable", "diff-unavailable"])(
  "actual Scout %s review gates worktree merge",
  async (kind) => {
    const bus = new PheromoneBus(new FakeClock());
    const registry = new AntRegistry();
    const parent = bus.submit({ title: "parent" });
    bus.claim(parent.id, "parent-worker");
    runtime = new ScoutRuntime({
      bus,
      registry,
      modelClient: {} as ModelClient,
      dataDir: "unused-data",
      schedulerConfig: {
        enabled: true,
        thresholdPersist: false,
        maxParallelAnts: 3,
        maxTurnsPerSubtask: 20,
      },
    });
    const child = await runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: ["a.ts"],
      turns: 10,
      parentTaskId: parent.id,
      parentSignal: undefined,
      workspaceRoot: "unused",
    });
    await vi.advanceTimersByTimeAsync(0);
    bus.release(parent.id, "parent-worker", 1);
    completed(bus, child.taskId);
    const blocked = ["fail", "critical", "unavailable", "diff-unavailable"].includes(kind);
    if (kind === "diff-unavailable")
      mocks.diff.mockRejectedValueOnce(new Error("diff unavailable"));
    else if (kind === "unavailable")
      mocks.review.mockRejectedValueOnce(new Error("review unavailable"));
    else
      mocks.review.mockResolvedValueOnce({
        verdict: kind === "critical" ? "warn" : kind,
        findings:
          kind === "critical"
            ? [{ severity: "critical", file: "a.ts", description: "unsafe" }]
            : [],
      });
    mocks.work.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.review).toHaveBeenCalledTimes(kind === "diff-unavailable" ? 0 : 1);
    expect(mocks.merge).toHaveBeenCalledTimes(blocked ? 0 : 1);
    expect(mocks.cleanup).not.toHaveBeenCalled();
    if (kind === "unavailable")
      expect(bus.taskGet(child.taskId).task.acceptanceEvidence).toContain("审查不可用");
    if (kind === "diff-unavailable")
      expect(bus.taskGet(child.taskId).task.acceptanceEvidence).toContain("审查 diff 不可用");
    if (kind === "warn")
      expect(
        bus.taskGet(child.taskId).signals.find((signal) => signal.depositor === "soldier")?.note,
      ).not.toContain("通过");
    expect(registry.list().some((ant) => ant.caste === "soldier")).toBe(false);
  },
);

it.each(["review", "diff"] as const)(
  "preserves typed %s failures without compensating evidence",
  async (stage) => {
    const bus = new PheromoneBus(new FakeClock());
    const task = bus.submit({ title: "review" });
    bus.claim(task.id, "worker");
    completed(bus, task.id);
    const append = vi.spyOn(bus, "appendEvidence");
    const error = new BusStorageError(new Error("store failed"));
    mocks[stage].mockRejectedValueOnce(error);
    const review = new ScoutReview(bus, {} as ModelClient, undefined);
    await expect(
      review.review(task.id, "unused", { takeChanged: () => new Map() } as Ant.WorkerAnt),
    ).rejects.toBe(error);
    expect(append).not.toHaveBeenCalled();
  },
);

it("does not retry evidence when persisting a valid report fails", async () => {
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "review" });
  bus.claim(task.id, "worker");
  completed(bus, task.id);
  const error = new BusStorageError(new Error("append failed"));
  const append = vi.spyOn(bus, "appendEvidence").mockImplementation(() => {
    throw error;
  });
  mocks.review.mockResolvedValueOnce({
    verdict: "warn",
    findings: [{ severity: "minor", file: "a.ts", description: "clarity" }],
  });
  const review = new ScoutReview(bus, {} as ModelClient, undefined);
  await expect(
    review.review(task.id, "unused", { takeChanged: () => new Map() } as Ant.WorkerAnt),
  ).rejects.toBe(error);
  expect(append).toHaveBeenCalledOnce();
});

it.each(["review", "diff"] as const)(
  "does not append late %s evidence after review stop",
  async (stage) => {
    const bus = new PheromoneBus(new FakeClock());
    const task = bus.submit({ title: "review" });
    bus.claim(task.id, "worker");
    completed(bus, task.id);
    const pending = Promise.withResolvers<never>();
    const error = new Error("late review failure");
    mocks[stage].mockReturnValueOnce(pending.promise);
    const append = vi.spyOn(bus, "appendEvidence");
    const review = new ScoutReview(bus, {} as ModelClient, undefined);
    const outcome = review
      .review(task.id, "unused", { takeChanged: () => new Map() } as Ant.WorkerAnt)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    review.stop();
    pending.reject(error);
    expect(await outcome).toBe(error);
    expect(append).not.toHaveBeenCalled();
  },
);
