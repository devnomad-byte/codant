import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ExecutionControl } from "../src/bus/execution-state.js";
import { projectFacts } from "../src/bus/journal.js";
import type { ProjectionRow } from "../src/bus/journal.js";
import { planTaskRecovery } from "../src/bus/task-recovery.js";
import { TaskStore } from "../src/bus/task-store.js";
import type { TaskCard, TaskStatus } from "../src/bus/task.js";

const identity = {
  actionId: "issued",
  agentId: "worker",
  generation: 1,
  fingerprint: "b".repeat(64),
};
const execution = (): ExecutionControl => ({
  version: 1,
  activeAction: { ...identity, kind: "mcp", resources: [{ kind: "global" }], startedAt: 10 },
  approval: {
    ...identity,
    approvalId: "approval",
    ownerId: "old-connection",
    createdAt: 9,
    expiresAt: 129,
    state: "pending",
  },
  cancel: { requestedAt: 11, reason: "cancel requested before shutdown" },
});
const task = (status: TaskStatus, control = execution()): TaskCard => ({
  id: "original",
  rootTaskId: "original",
  title: "preserve identity",
  acceptance: "check result",
  status,
  dependencies: [],
  createdAt: 1,
  updatedAt: 12,
  nextGeneration: 2,
  acceptanceMet: true,
  acceptanceGeneration: 1,
  acceptanceEvidence: "old evidence",
  failure: "old cause",
  execution: control,
});

describe("execution restart recovery", () => {
  it.each(["pending", "claimed", "running", "completed", "failed", "cancelled"] as const)(
    "retains unresolved resources for %s and does not repeat the interruption",
    (status) => {
      const before: ProjectionRow = {
        kind: "task",
        value: task(status),
        ...(["completed", "failed", "cancelled"].includes(status)
          ? { terminalRecordedAt: 15 }
          : {}),
      };
      const preserved = structuredClone(before);
      const plan = planTaskRecovery([before], 100);
      expect(plan).toBeDefined();
      if (!plan) throw new Error("missing recovery");
      const [after] = projectFacts(plan.facts, () => before, plan.recordedAt);
      if (after?.kind !== "task") throw new Error("missing task");
      expect(after.value.execution).toEqual({
        version: 1,
        activeAction: execution().activeAction,
        cancel: execution().cancel,
        blocked: { reason: "unknown", at: 100, message: "进程中断，结果待核查" },
        receipt: {
          ...identity,
          settledAt: 100,
          outcome: "unknown",
          message: "进程中断，结果待核查",
        },
      });
      expect(after.value).toMatchObject({
        id: "original",
        nextGeneration: 2,
        acceptanceGeneration: 1,
        acceptanceEvidence: "old evidence",
      });
      if (["completed", "failed", "cancelled"].includes(status)) {
        expect(after.value).toMatchObject({ status, updatedAt: 12, failure: "old cause" });
        expect(after.terminalRecordedAt).toBe(15);
        expect(plan.events).toEqual([]);
      } else
        expect(after.value).toMatchObject({ status: "failed", failure: "进程中断，结果待核查" });
      expect(planTaskRecovery([after], 200)).toBeUndefined();
      expect(before).toEqual(preserved);
    },
  );

  it.each(["pending", "decided"] as const)(
    "invalidates %s approval without restoring authorization or inventing an action",
    (state) => {
      const approval =
        state === "pending"
          ? execution().approval
          : {
              ...identity,
              approvalId: "approval",
              ownerId: "old",
              createdAt: 9,
              state: "decided" as const,
              decidedAt: 10,
              decision: "approved" as const,
              source: "sessionGrant" as const,
              grantId: "not-restorable",
            };
      const before: ProjectionRow = {
        kind: "task",
        value: task("completed", { version: 1, ...(approval ? { approval } : {}) }),
        terminalRecordedAt: 12,
      };
      const plan = planTaskRecovery([before], 100);
      expect(plan).toBeDefined();
      if (!plan) throw new Error("missing recovery");
      const [after] = projectFacts(plan.facts, () => before, 100);
      expect(after).toEqual({ ...before, value: { ...before.value, execution: { version: 1 } } });
      expect(plan.events).toEqual([]);
    },
  );

  it("persists unknown actions across two real opens and cache eviction", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "codant-execution-recovery-")),
      "task-state.sqlite",
    );
    let store = new TaskStore(path);
    try {
      store.append({
        command: "fixture.issued",
        recordedAt: 12,
        events: [],
        facts: [{ kind: "task.create", task: task("running") }],
      });
      store.close();
      store = new TaskStore(path);
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock, { store });
      const recovered = store.getProjection("task", "original");
      expect(recovered).toHaveProperty("value.execution.receipt.outcome", "unknown");
      expect(recovered).not.toHaveProperty("value.execution.approval");
      const watermark = store.watermarks;
      clock.advance(601);
      bus.sweep();
      expect(bus.state().tasks).toEqual([]);
      expect(store.getProjection("task", "original")).toEqual(recovered);
      store.close();
      store = new TaskStore(path);
      const second = new PheromoneBus(new FakeClock(1000), { store });
      expect(second.taskGet("original").task.status).toBe("failed");
      expect(store.getProjection("task", "original")).toEqual(recovered);
      expect(store.watermarks).toEqual(watermark);
    } finally {
      store.close();
    }
  });
});
