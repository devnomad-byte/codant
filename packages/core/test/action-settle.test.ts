import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

const request = (agentId: string, actionId = `action-${agentId}`) => ({
  actionId,
  agentId,
  generation: 1,
  fingerprint: "b".repeat(64),
  kind: "file" as const,
  resources: [{ kind: "path" as const, key: "/workspace/a", scope: "file" as const }],
});
const receipt = (
  agentId: string,
  outcome: "succeeded" | "failed" | "notDispatched" | "unknown",
  actionId = `action-${agentId}`,
) => ({ actionId, agentId, generation: 1, fingerprint: "b".repeat(64), outcome });

function fixture(
  persistent: boolean,
  run: (bus: PheromoneBus, clock: FakeClock, store?: TaskStore) => void,
): void {
  const store = persistent
    ? new TaskStore(join(mkdtempSync(join(tmpdir(), "codant-action-settle-")), "tasks.sqlite"))
    : undefined;
  const clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, store ? { store } : {}), clock, store);
  } finally {
    store?.close();
  } // Dedicated fixture files are retained.
}

describe.each([false, true])("DDD04 action settlement persistent=%s", (persistent) => {
  it.each(["succeeded", "failed", "notDispatched"] as const)(
    "releases resources only after a definitive %s receipt",
    (outcome) =>
      fixture(persistent, (bus, _clock, store) => {
        const first = bus.submit({ title: "first" });
        bus.claim(first.id, "a");
        bus.beginAction(first.id, request("a"), { kind: "policy" });
        bus.settleAction(first.id, receipt("a", outcome));
        const before = store?.watermarks;
        bus.settleAction(first.id, receipt("a", outcome));
        if (store) expect(store.watermarks).toEqual(before);
        expect(() => bus.assertAction(first.id, request("a"))).toThrow(BusError);
        const next = bus.submit({ title: "next" });
        bus.claim(next.id, "b");
        expect(() => bus.beginAction(next.id, request("b"), { kind: "policy" })).not.toThrow();
        expect(bus.taskGet(first.id).task.status).toBe("claimed");
        if (store)
          expect(store.getProjection("task", first.id)).toHaveProperty(
            "value.execution.receipt.outcome",
            outcome,
          );
      }),
  );

  it("keeps unknown resources blocked and accepts a matching late definitive receipt without restoring authority", () =>
    fixture(persistent, (bus, clock, store) => {
      const first = bus.submit({ title: "unknown" });
      bus.claim(first.id, "a");
      bus.beginAction(first.id, request("a"), { kind: "policy" });
      bus.settleAction(first.id, receipt("a", "unknown"));
      const before = store?.watermarks;
      bus.settleAction(first.id, receipt("a", "unknown"));
      if (store) expect(store.watermarks).toEqual(before);
      const next = bus.submit({ title: "next" });
      bus.claim(next.id, "b");
      expect(() => bus.beginAction(next.id, request("b"), { kind: "policy" })).toThrow(BusError);
      bus.cancel(first.id, "cancel request");
      clock.advance(601);
      bus.sweep();
      bus.settleAction(first.id, receipt("a", "succeeded"));
      expect(bus.taskGet(first.id).task.status).toBe("cancelled");
      expect(() => bus.assertExecution(first.id, "a", 1)).toThrow(BusError);
      if (store)
        expect(store.getProjection("task", first.id)).toMatchObject({
          terminalRecordedAt: 100,
          value: { updatedAt: 100, execution: { blocked: { reason: "unknown" } } },
        });
      const lease = bus.claim(next.id, "b");
      expect(() =>
        bus.beginAction(
          next.id,
          { ...request("b"), generation: lease.generation },
          { kind: "policy" },
        ),
      ).not.toThrow();
    }));

  it("does not let an old receipt overwrite or release a newer action", () =>
    fixture(persistent, (bus) => {
      const task = bus.submit({ title: "new action" });
      bus.claim(task.id, "a");
      bus.beginAction(task.id, request("a", "old"), { kind: "policy" });
      bus.settleAction(task.id, receipt("a", "succeeded", "old"));
      bus.beginAction(task.id, request("a", "new"), { kind: "policy" });
      expect(() => bus.settleAction(task.id, receipt("a", "succeeded", "old"))).toThrow(BusError);
      expect(() =>
        bus.settleAction(task.id, {
          ...receipt("a", "succeeded", "new"),
          fingerprint: "c".repeat(64),
        }),
      ).toThrow(BusError);
      bus.assertAction(task.id, request("a", "new"));
    }));

  it("records a late receipt after lease expiry while keeping the task unaccepted", () =>
    fixture(persistent, (bus, clock) => {
      const task = bus.submit({ title: "late result" });
      bus.claim(task.id, "a");
      bus.beginAction(task.id, request("a"), { kind: "policy" });
      clock.advance(120);
      bus.sweep();
      expect(() => bus.assertAction(task.id, request("a"))).toThrow(BusError);
      bus.settleAction(task.id, receipt("a", "failed"));
      expect(bus.taskGet(task.id).task).toMatchObject({ status: "pending", acceptanceMet: false });
      expect(() => bus.assertExecution(task.id, "a", 1)).toThrow(BusError);
    }));
});
