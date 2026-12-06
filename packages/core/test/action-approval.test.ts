import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

const identity = {
  actionId: "action",
  agentId: "worker",
  generation: 1,
  fingerprint: "a".repeat(64),
};
const pending = () => ({ ...identity, approvalId: "approval", ownerId: "connection" });
const action = () => ({
  ...identity,
  kind: "file" as const,
  resources: [{ kind: "global" as const }],
});
const permit = { kind: "approval" as const, approvalId: "approval" };
function fixture(
  run: (bus: PheromoneBus, taskId: string, clock: FakeClock, store: TaskStore) => void,
): void {
  const store = new TaskStore(
    join(mkdtempSync(join(tmpdir(), "codant-action-approval-")), "tasks.sqlite"),
  );
  const clock = new FakeClock(100);
  try {
    const bus = new PheromoneBus(clock, { store });
    const task = bus.submit({ title: "approval" });
    bus.claim(task.id, "worker");
    run(bus, task.id, clock, store);
  } finally {
    store.close();
  } // No fixture removal.
}

describe("DDD04 durable approval binding", () => {
  it.each(["approved", "approved_for_session"] as const)(
    "records %s before dispatch and clears only its own approval on settlement",
    (decision) =>
      fixture((bus, id, _clock, store) => {
        bus.requestApproval(id, pending());
        expect(store.getProjection("task", id)).toHaveProperty(
          "value.execution.approval.state",
          "pending",
        );
        expect(() => bus.beginAction(id, action(), permit)).toThrow(BusError);
        bus.decideApproval(id, { ...pending(), decision });
        expect(store.getProjection("task", id)).toHaveProperty(
          "value.execution.approval.state",
          "decided",
        );
        bus.beginAction(id, action(), permit);
        bus.settleAction(id, { ...identity, outcome: "succeeded" });
        expect(store.getProjection("task", id)?.value).not.toHaveProperty("execution.approval");
      }),
  );

  it.each(["denied", "abort"] as const)(
    "cannot dispatch or replace a %s decision using a policy permit",
    (decision) =>
      fixture((bus, id) => {
        bus.requestApproval(id, pending());
        bus.decideApproval(id, { ...pending(), decision });
        expect(() => bus.beginAction(id, action(), permit)).toThrow(BusError);
        expect(() => bus.beginAction(id, action(), { kind: "policy" })).toThrow(BusError);
        expect(() => bus.decideApproval(id, { ...pending(), decision: "approved" })).toThrow(
          BusError,
        );
        expect(() =>
          bus.beginAction(id, { ...action(), fingerprint: "b".repeat(64) }, { kind: "policy" }),
        ).toThrow(BusError);
      }),
  );

  it.each([
    { ownerId: "other" },
    { approvalId: "other" },
    { actionId: "other" },
    { generation: 2 },
    { fingerprint: "b".repeat(64) },
  ])("rejects mismatched approval identity %j without changing pending state", (mismatch) =>
    fixture((bus, id, _clock, store) => {
      bus.requestApproval(id, pending());
      const before = store.watermarks;
      expect(() =>
        bus.decideApproval(id, { ...pending(), ...mismatch, decision: "approved" }),
      ).toThrow(BusError);
      expect(store.watermarks).toEqual(before);
      expect(store.getProjection("task", id)).toHaveProperty(
        "value.execution.approval.state",
        "pending",
      );
    }),
  );

  it("requires an explicit permit and cannot bypass or replace pending approval", () =>
    fixture((bus, id) => {
      expect(() => bus.beginAction(id, action(), undefined as unknown as typeof permit)).toThrow(
        BusError,
      );
      bus.requestApproval(id, pending());
      expect(() => bus.beginAction(id, action(), { kind: "policy" })).toThrow(BusError);
      expect(() => bus.requestApproval(id, { ...pending(), approvalId: "new" })).toThrow(BusError);
      expect(() => bus.recordSessionGrant(id, { ...pending(), grantId: "grant" })).toThrow(
        BusError,
      );
    }));

  it("rejects expired approval even when the execution lease was renewed", () =>
    fixture((bus, id, clock) => {
      bus.requestApproval(id, pending());
      clock.advance(119);
      bus.renew(id, "worker", 1);
      clock.advance(1);
      expect(() => bus.decideApproval(id, { ...pending(), decision: "approved" })).toThrow(
        BusError,
      );
    }));

  it("rejects approval after cancellation", () =>
    fixture((bus, id) => {
      bus.requestApproval(id, pending());
      bus.cancel(id, "cancelled");
      expect(() => bus.decideApproval(id, { ...pending(), decision: "approved" })).toThrow(
        BusError,
      );
      expect(() => bus.beginAction(id, action(), permit)).toThrow(BusError);
    }));

  it.each(["expired", "cancelled", "leaseLost"])(
    "can revoke a %s pending approval without restoring execution",
    (reason) =>
      fixture((bus, id, clock, store) => {
        bus.requestApproval(id, pending());
        if (reason === "cancelled") bus.cancel(id, "stop");
        else if (reason === "expired") {
          clock.advance(119);
          bus.renew(id, "worker", 1);
          clock.advance(1);
        } else {
          clock.advance(120);
          bus.sweep();
        }
        const before = store.getProjection("task", id);
        expect(() =>
          bus.decideApproval(id, { ...pending(), ownerId: "other", decision: "abort" }),
        ).toThrow(BusError);
        bus.decideApproval(id, { ...pending(), decision: "abort" });
        const after = store.getProjection("task", id);
        if (before?.kind !== "task" || after?.kind !== "task")
          throw new Error("Missing task projection");
        expect(after).toHaveProperty("value.execution.approval.decision", "abort");
        expect(after?.value.status).toBe(before?.value.status);
        expect(after?.terminalRecordedAt).toBe(before?.terminalRecordedAt);
        if (reason === "cancelled") expect(after?.value.updatedAt).toBe(before?.value.updatedAt);
        expect(after?.value).not.toHaveProperty("execution.activeAction");
        expect(() => bus.beginAction(id, action(), permit)).toThrow(BusError);
      }),
  );

  it("audits an in-memory session grant for the current generation without borrowing an old decision", () =>
    fixture((bus, id, clock, store) => {
      bus.recordSessionGrant(id, { ...pending(), grantId: "original-grant" });
      bus.beginAction(id, action(), permit);
      bus.settleAction(id, { ...identity, outcome: "succeeded" });
      clock.advance(120);
      const lease = bus.claim(id, "worker");
      const next = {
        ...pending(),
        actionId: "next-action",
        approvalId: "next-approval",
        generation: lease.generation,
      };
      expect(() =>
        bus.beginAction(
          id,
          { ...action(), actionId: next.actionId, generation: next.generation },
          permit,
        ),
      ).toThrow(BusError);
      bus.recordSessionGrant(id, { ...next, grantId: "original-grant" });
      bus.beginAction(
        id,
        { ...action(), actionId: next.actionId, generation: next.generation },
        { kind: "approval", approvalId: next.approvalId },
      );
      expect(store.getProjection("task", id)).toHaveProperty(
        "value.execution.approval.source",
        "sessionGrant",
      );
      expect(store.getProjection("task", id)).toHaveProperty(
        "value.execution.approval.generation",
        2,
      );
    }));
});
