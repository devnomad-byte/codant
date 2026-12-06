import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ScoutSubtasks } from "../src/scout-subtasks.js";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const context = new AsyncLocalStorage<string>();
  const bus = new PheromoneBus(new FakeClock());
  const parentTaskId = bus.submit({ title: "parent" }).id;
  bus.claim(parentTaskId, "parent-agent");
  const dispatch = vi.fn(async () => {
    owners.push(context.getStore());
  });
  const owners: (string | undefined)[] = [];
  const subtasks = new ScoutSubtasks({
    bus,
    registry: undefined,
    dispatch,
    cancel: async () => undefined,
    config: { enabled: true, thresholdPersist: false, maxParallelAnts: 10, maxTurnsPerSubtask: 20 },
  });
  const spawn = () =>
    subtasks.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: ["same.ts"],
      turns: 1,
      parentTaskId,
      parentSignal: undefined,
      workspaceRoot: "unused-context-fixture",
    });
  return { context, bus, subtasks, spawn, owners, dispatch };
}

describe("subtask submission context", () => {
  it.each(["B", undefined])("retains %s when another caller drains pending work", async (owner) => {
    const f = fixture();
    try {
      const first = await f.context.run("A", f.spawn);
      const second = owner === undefined ? await f.spawn() : await f.context.run(owner, f.spawn);
      expect(second.decision).toBe("queue");
      f.bus.cancel(first.taskId, "fixture completes occupying work");
      f.subtasks.reservedFiles.delete(first.taskId);
      f.context.run("A", () => f.subtasks.drainPending());
      await flush();
      expect(f.owners).toEqual(["A", owner]);
    } finally {
      f.subtasks.stop();
    }
  });

  it("retains the failed child without replaying its submission context as a new root", async () => {
    const f = fixture();
    try {
      const task = await f.context.run("B", f.spawn);
      const meta = f.subtasks.meta.get(task.taskId);
      expect(meta).toBeDefined();
      if (meta === undefined) throw new Error("Missing fixture metadata");
      f.bus.claim(task.taskId, "child-worker");
      f.bus.fail(task.taskId, "child-worker", 1, "fixture failed work");
      const submit = vi.spyOn(f.bus, "submit");
      await f.context.run("A", () => f.subtasks.handleSubtaskFailure(task.taskId, meta));
      expect(f.owners).toEqual(["B"]);
      expect(submit).not.toHaveBeenCalled();
      expect([...f.subtasks.meta.keys()]).toEqual([task.taskId]);
      expect(f.bus.taskGet(task.taskId).task).toMatchObject({
        status: "failed",
        failure: "fixture failed work",
      });
      expect(f.bus.taskGet(task.taskId).task.acceptanceEvidence).toContain("等待明确重试决定");
      f.subtasks.reservedFiles.clear();
      f.context.run("A", () => f.subtasks.drainPending());
      await flush();
      expect(f.owners).toEqual(["B"]);
    } finally {
      f.subtasks.stop();
    }
  });
});
