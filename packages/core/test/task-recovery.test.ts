import { describe, expect, it } from "vitest";

import { parseAuditEnvelope } from "../src/bus/audit-event.js";
import { parseFactBatch, projectFacts } from "../src/bus/journal.js";
import type { ProjectionRow } from "../src/bus/journal.js";
import { planTaskRecovery } from "../src/bus/task-recovery.js";
import type { TaskStatus } from "../src/bus/task.js";
import type { AppendInput } from "../src/bus/task-store.js";

const interrupted = "进程中断，结果待核查";
function task(status: TaskStatus, id = "root"): ProjectionRow {
  return {
    kind: "task",
    value: {
      id,
      rootTaskId: "root",
      title: "保持完整",
      acceptance: "已有标准",
      status,
      dependencies: id === "root" ? ["child"] : [],
      acceptanceMet: true,
      acceptanceEvidence: "证据\n".repeat(200),
      failure: "原始原因",
      createdAt: 1,
      updatedAt: 20,
      nextGeneration: 9,
      lease: { agentId: "ant", generation: 8, expiresAt: 999 },
      ...(id === "root" ? {} : { parentTaskId: "root" }),
    },
    ...(["completed", "failed", "cancelled"].includes(status) ? { terminalRecordedAt: 30 } : {}),
  };
}
const signal = (): ProjectionRow => ({
  kind: "signal",
  value: {
    id: "alarm",
    taskId: "root",
    type: "alarm",
    depositor: "ant",
    amount: 2,
    depositedAt: 10,
    expiresAt: 500,
    note: "需复核",
    resolved: { by: "reviewer", at: 15 },
  },
});
function applyPlan(rows: ProjectionRow[], plan: AppendInput): ProjectionRow[] {
  const changed = projectFacts(
    plan.facts,
    (kind, id) => rows.find((row) => row.kind === kind && row.value.id === id),
    plan.recordedAt,
  );
  return rows.map(
    (row) =>
      changed.find((next) => next.kind === row.kind && next.value.id === row.value.id) ?? row,
  );
}

describe("restart recovery plan", () => {
  it.each(["pending", "claimed", "running"] as const)(
    "fails original %s task without replacing its identity",
    (status) => {
      const original = task(status, "child");
      const plan = planTaskRecovery([original], 100);
      expect(plan).toEqual({
        command: "daemon.recoverInterrupted",
        recordedAt: 100,
        facts: [
          {
            kind: "task.patch",
            id: "child",
            set: {
              status: "failed",
              failure: interrupted,
              updatedAt: 100,
            },
            clear: ["lease"],
          },
        ],
        events: [
          {
            kind: "task/statusChanged",
            emittedAt: 100,
            taskId: "child",
            rootTaskId: "root",
            status: "failed",
            message: interrupted,
          },
        ],
      });
      expect(plan).toBeDefined();
      if (!plan) throw new Error("Missing recovery plan");
      const [recovered] = applyPlan([original], plan);
      const expected = structuredClone(original);
      if (expected.kind === "task") delete expected.value.lease;
      expect(recovered).toEqual({
        ...expected,
        terminalRecordedAt: 100,
        value: {
          ...expected.value,
          status: "failed",
          failure: interrupted,
          updatedAt: 100,
        },
      });
      expect(recovered?.value).not.toHaveProperty("lease");
    },
  );

  it.each(["completed", "failed", "cancelled"] as const)(
    "only clears stale lease on terminal %s",
    (status) => {
      const original = task(status);
      const plan = planTaskRecovery([original], 100);
      expect(plan).toEqual({
        command: "daemon.recoverInterrupted",
        recordedAt: 100,
        facts: [{ kind: "task.patch", id: "root", set: {}, clear: ["lease"] }],
        events: [],
      });
      if (!plan) throw new Error("Missing stale lease plan");
      const expected = structuredClone(original);
      if (expected.kind === "task") delete expected.value.lease;
      expect(applyPlan([original], plan)).toEqual([expected]);
      expect(planTaskRecovery([expected], 101)).toBeUndefined();
    },
  );

  it("recovers pending tasks without a lease and does not invent an old terminal time", () => {
    const pending = task("pending");
    const terminal = task("failed", "child");
    if (pending.kind === "task") delete pending.value.lease;
    if (terminal.kind === "task") delete terminal.terminalRecordedAt;
    const rows = [pending, terminal];
    const plan = planTaskRecovery(rows, 100);
    if (!plan) throw new Error("Missing recovery plan");
    const recovered = applyPlan(rows, plan);
    expect(recovered[0]).toHaveProperty("value.status", "failed");
    expect(recovered[0]).toHaveProperty("terminalRecordedAt", 100);
    expect(recovered[1]).not.toHaveProperty("terminalRecordedAt");
    expect(recovered[1]?.value).not.toHaveProperty("lease");
    expect(plan.events).toHaveLength(1);
  });

  it.each(["idle", "busy", "stopped"] as const)(
    "stops %s agent with current task and preserves its identity",
    (status) => {
      const original: ProjectionRow = {
        kind: "agent",
        value: {
          id: "ant",
          caste: "worker",
          status,
          currentTaskId: "root",
          heartbeatAt: 5,
        },
      };
      const plan = planTaskRecovery([original], 100);
      expect(plan).toEqual({
        command: "daemon.recoverInterrupted",
        recordedAt: 100,
        facts: [
          {
            kind: "agent.patch",
            id: "ant",
            set: { status: "stopped", heartbeatAt: 100 },
            clear: ["currentTaskId"],
          },
        ],
        events: [{ kind: "agent/statusChanged", emittedAt: 100, agentId: "ant", note: "stopped" }],
      });
      if (!plan) throw new Error("Missing agent recovery plan");
      expect(applyPlan([original], plan)).toEqual([
        {
          kind: "agent",
          value: {
            id: "ant",
            caste: "worker",
            status: "stopped",
            heartbeatAt: 100,
          },
        },
      ]);
    },
  );

  it.each(["idle", "busy"] as const)("stops %s agent even without current task", (status) => {
    const plan = planTaskRecovery(
      [
        {
          kind: "agent",
          value: {
            id: "ant",
            caste: "queen",
            status,
            heartbeatAt: 5,
          },
        },
      ],
      100,
    );
    expect(plan?.facts).toEqual([
      {
        kind: "agent.patch",
        id: "ant",
        set: { status: "stopped", heartbeatAt: 100 },
        clear: ["currentTaskId"],
      },
    ]);
  });

  it("returns one complete detached batch and is a no-op after applying it", () => {
    const rows: ProjectionRow[] = [
      task("running"),
      task("pending", "child"),
      signal(),
      {
        kind: "agent",
        value: {
          id: "ant",
          caste: "worker",
          status: "busy",
          currentTaskId: "child",
          heartbeatAt: 5,
        },
      },
    ];
    const before = structuredClone(rows);
    const plan = planTaskRecovery(rows, 100);
    expect(rows).toEqual(before);
    expect(plan?.facts).toHaveLength(3);
    expect(plan?.events).toHaveLength(3);
    if (!plan) throw new Error("Missing combined recovery plan");
    expect(parseFactBatch({ schemaVersion: 1, facts: plan.facts }).facts).toEqual(plan.facts);
    expect(plan.events.map(parseAuditEnvelope)).toEqual(plan.events);
    const recovered = applyPlan(rows, plan);
    expect(recovered[2]).toEqual(before[2]);
    expect(planTaskRecovery(recovered, 200)).toBeUndefined();
    expect(rows).toEqual(before);
    const first = plan.facts[0];
    if (first?.kind !== "task.patch") throw new Error("Expected a task patch");
    first.set.failure = "changed receipt";
    first.clear?.push("failure");
    expect(rows).toEqual(before);
  });

  it("does not refresh an already stopped idle agent, terminal task or signal", () => {
    const terminal = task("completed");
    if (terminal.kind === "task") delete terminal.value.lease;
    const rows: ProjectionRow[] = [
      terminal,
      signal(),
      {
        kind: "agent",
        value: {
          id: "ant",
          caste: "worker",
          status: "stopped",
          heartbeatAt: 5,
        },
      },
    ];
    expect(planTaskRecovery(rows, 100)).toBeUndefined();
    expect(planTaskRecovery([], 100)).toBeUndefined();
    expect(rows[2]?.value).toHaveProperty("heartbeatAt", 5);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])("accepts safe recovery timestamp %s", (now) => {
    const plan = planTaskRecovery([task("pending")], now);
    expect(plan?.recordedAt).toBe(now);
    expect(plan?.events[0]?.emittedAt).toBe(now);
  });

  it.each([-1, 0.1, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects timestamp %s even for empty input",
    (now) => {
      expect(() => planTaskRecovery([], now)).toThrow();
    },
  );

  it.each([
    { kind: "task", value: { id: "broken" } },
    { ...signal(), extra: 1 },
    {
      kind: "agent",
      value: {
        id: "ant",
        caste: "worker",
        status: "stopped",
        heartbeatAt: 0,
        currentTaskId: undefined,
      },
    },
  ])("rejects malformed late projection %# without changing earlier rows", (bad) => {
    const rows = [task("running"), bad] as ProjectionRow[];
    const before = structuredClone(rows);
    expect(() => planTaskRecovery(rows, 100)).toThrow();
    expect(rows).toEqual(before);
  });
});
