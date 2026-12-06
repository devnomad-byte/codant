import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";

import { ScoutRuntime } from "../src/scout.js";

const workers = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  WorkerAnt: class {
    id = `worker-${workers.calls.length}`;
    runTask(taskId: string): Promise<void> {
      workers.calls.push(taskId);
      return new Promise(() => {});
    }
  },
}));
beforeEach(() => {
  vi.useFakeTimers();
  workers.calls = [];
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
function fixture(enabled = true): { bus: PheromoneBus; runtime: ScoutRuntime; root: string } {
  const bus = new PheromoneBus(new FakeClock());
  const root = bus.submit({ title: "parent" }).id;
  bus.claim(root, "parent-agent");
  const runtime = new ScoutRuntime({
    bus,
    modelClient: new ModelClient(),
    schedulerConfig: {
      enabled,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
    },
  });
  return { bus, runtime, root };
}
function input(parentTaskId: string, file = "a.ts"): Parameters<ScoutRuntime["spawnSubtask"]>[0] {
  return {
    task: "child",
    caste: "worker",
    kind: "code",
    files: [file],
    turns: 10,
    parentTaskId,
    parentSignal: undefined,
    workspaceRoot: "unused",
  };
}

describe("ScoutRuntime subtask scheduling baseline", () => {
  it("creates same-root children and reserves files before dispatching the next child", async () => {
    const { bus, runtime, root } = fixture();
    const first = await runtime.spawnSubtask(input(root));
    const second = await runtime.spawnSubtask(input(root));
    const third = await runtime.spawnSubtask(input(root, "b.ts"));
    expect([first.decision, second.decision, third.decision]).toEqual([
      "dispatch",
      "queue",
      "queue",
    ]);
    expect(workers.calls).toEqual([first.taskId]);
    for (const handle of [first, second, third])
      expect(bus.taskGet(handle.taskId).task).toMatchObject({
        rootTaskId: root,
        parentTaskId: root,
        title: "child",
      });
    expect(bus.taskGet(second.taskId).task.acceptanceEvidence).toContain("互斥");
  });

  it("preserves disabled scheduling and budget rejection without creating an independent root", async () => {
    const disabled = fixture(false);
    expect(disabled.runtime.delegateBridge()).toBeUndefined();
    expect(await disabled.runtime.spawnSubtask(input(disabled.root))).toMatchObject({
      taskId: "",
      decision: "reject",
    });
    expect(disabled.bus.state().tasks).toHaveLength(1);
    const { bus, runtime, root } = fixture();
    const rejected = await runtime.spawnSubtask({ ...input(root), turns: 21 });
    expect(rejected.decision).toBe("reject");
    expect(bus.taskGet(rejected.taskId).task).toMatchObject({
      parentTaskId: root,
      rootTaskId: root,
    });
    expect(bus.taskGet(rejected.taskId).task.acceptanceEvidence).toContain("预算");
    const pendingParent = bus.submit({ title: "no lease" });
    const before = bus.state();
    await expect(runtime.spawnSubtask(input(pendingParent.id))).rejects.toThrow("无租约");
    expect(bus.state()).toEqual(before);
    expect(workers.calls).toEqual([]);
  });
});
