import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { AntRegistry } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";

import { ScoutRuntime } from "../src/scout.js";

const workers = vi.hoisted(() => ({
  runs: [] as { taskId: string; resolve: () => void; reject: (error: Error) => void }[],
  diff: vi.fn(),
  review: vi.fn(),
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  buildChangeDiff: workers.diff,
  reviewDiff: workers.review,
  WorkerAnt: class {
    id = `worker-${workers.runs.length}`;
    runTask(taskId: string): Promise<void> {
      return new Promise((resolve, reject) => workers.runs.push({ taskId, resolve, reject }));
    }
    takeChanged(): Map<string, { backupPath?: string }> {
      return new Map();
    }
  },
}));
beforeEach(() => {
  vi.useFakeTimers();
  workers.runs = [];
  vi.clearAllMocks();
  workers.diff.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
function fixture(): {
  bus: PheromoneBus;
  runtime: ScoutRuntime;
  registry: AntRegistry;
  root: string;
} {
  const bus = new PheromoneBus(new FakeClock());
  const registry = new AntRegistry();
  const root = bus.submit({ title: "parent" }).id;
  bus.claim(root, "parent-agent");
  const runtime = new ScoutRuntime({
    bus,
    registry,
    modelClient: new ModelClient(),
    schedulerConfig: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
    },
  });
  return { bus, registry, runtime, root };
}
function input(parentTaskId: string): Parameters<ScoutRuntime["spawnSubtask"]>[0] {
  return {
    task: "child",
    caste: "worker",
    kind: "code",
    files: ["a.ts"],
    turns: 10,
    parentTaskId,
    parentSignal: undefined,
    workspaceRoot: "unused",
  };
}

describe("ScoutRuntime task finalization baseline", () => {
  it("fails a rejected worker and retains the child for an explicit retry decision", async () => {
    const { bus, runtime, root } = fixture();
    const original = await runtime.spawnSubtask(input(root));
    bus.release(root, "parent-agent", 1);
    workers.runs[0]?.reject(new Error("mock worker failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.taskGet(original.taskId).task.status).toBe("failed");
    expect(workers.runs).toHaveLength(1);
    expect(bus.state().tasks).toHaveLength(2);
    expect(bus.taskGet(original.taskId).task.parentTaskId).toBe(root);
    expect(bus.taskGet(original.taskId).task.acceptanceEvidence).toContain("等待明确重试决定");
  });

  it("releases reserved files and dispatches the queued child after completion, skipping empty review", async () => {
    const { bus, runtime, root } = fixture();
    const first = await runtime.spawnSubtask(input(root));
    const second = await runtime.spawnSubtask(input(root));
    expect(second.decision).toBe("queue");
    const lease = bus.taskGet(first.taskId).lease;
    if (!lease) throw new Error("expected lease");
    bus.setAcceptance(first.taskId, lease.agentId, lease.generation, "verified");
    bus.release(first.taskId, lease.agentId, lease.generation);
    workers.runs[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(workers.runs.map((run) => run.taskId)).toEqual([first.taskId, second.taskId]);
    expect(workers.diff).toHaveBeenCalledOnce();
    expect(workers.review).not.toHaveBeenCalled();
    expect(await runtime.waitSubtasks([first.taskId], 0)).toEqual([
      { taskId: first.taskId, status: "completed", summary: "verified" },
    ]);
  });

  it("keeps the bounded timeout and reports the current task state after aborting the registered child", async () => {
    const { bus, runtime, registry, root } = fixture();
    const child = await runtime.spawnSubtask(input(root));
    const wait = runtime.waitSubtasks([child.taskId], 0);
    await vi.advanceTimersByTimeAsync(300);
    expect(await wait).toEqual([
      {
        taskId: child.taskId,
        status: bus.taskGet(child.taskId).task.status,
        summary: bus.taskGet(child.taskId).task.acceptanceEvidence,
      },
    ]);
    expect(registry.list().some((handle) => handle.abortController.signal.aborted)).toBe(true);
  });

  it.each(["pass", "fail"] as const)(
    "records %s review signals and releases the soldier registration",
    async (verdict) => {
      const { bus, runtime, registry, root } = fixture();
      const child = await runtime.spawnSubtask(input(root));
      const lease = bus.taskGet(child.taskId).lease;
      if (!lease) throw new Error("expected lease");
      bus.setAcceptance(child.taskId, lease.agentId, lease.generation, "verified");
      bus.release(child.taskId, lease.agentId, lease.generation);
      workers.diff.mockResolvedValue("mock diff");
      workers.review.mockResolvedValue({
        verdict,
        findings:
          verdict === "fail"
            ? [{ severity: "critical", file: "a.ts", description: "mock finding" }]
            : [],
      });
      workers.runs[0]?.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(workers.review).toHaveBeenCalledOnce();
      expect(bus.depositedTotals(child.taskId)[verdict === "pass" ? "success" : "alarm"]).toBe(
        verdict === "pass" ? 3 : 8,
      );
      if (verdict === "fail")
        expect(bus.taskGet(child.taskId).task.acceptanceEvidence).toContain("mock finding");
      expect(registry.list().some((handle) => handle.caste === "soldier")).toBe(false);
    },
  );
});
