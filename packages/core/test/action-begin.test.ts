import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ExecutionControl } from "../src/bus/execution-state.js";
import type { InternalFact } from "../src/bus/journal.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

type Resource = NonNullable<ExecutionControl["activeAction"]>["resources"][number];
const file = (key: string): Resource => ({ kind: "path", key, scope: "file" });
const tree = (key: string): Resource => ({ kind: "path", key, scope: "tree" });
const action = (agentId: string, resources: Resource[]) => ({
  actionId: `action-${agentId}`,
  agentId,
  generation: 1,
  fingerprint: "a".repeat(64),
  kind: "file" as const,
  resources,
});

function fixture(
  persistent: boolean,
  run: (
    bus: PheromoneBus,
    clock: FakeClock,
    store: TaskStore | undefined,
    path: string | undefined,
  ) => void,
): void {
  const path = persistent
    ? join(mkdtempSync(join(tmpdir(), "codant-action-begin-")), "tasks.sqlite")
    : undefined;
  const store = path ? new TaskStore(path) : undefined;
  const clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, store ? { store } : {}), clock, store, path);
  } finally {
    store?.close();
  } // Retain dedicated fixtures.
}

describe.each([false, true])("DDD04 action dispatch boundary persistent=%s", (persistent) => {
  it.each(["", 12 as unknown as string])("rejects invalid task ID %s without freezing", (id) =>
    fixture(persistent, (bus) => {
      for (const reject of [
        () => bus.setAcceptance(id, "a", 1),
        () => bus.beginAction(id, action("a", [file("/workspace/a")]), { kind: "policy" }),
        () => bus.assertAction(id, action("a", [file("/workspace/a")])),
        () => bus.assertExecution(id, "a", 1),
      ])
        expect(reject).toThrow(BusError);
      const task = bus.submit({ title: "still usable" });
      bus.claim(task.id, "a");
      bus.setAcceptance(task.id, "a", 1);
      expect(bus.taskGet(task.id).task.acceptanceMet).toBe(true);
    }),
  );
  it("records ownership before returning, detaches arguments and rejects duplicate dispatch", () =>
    fixture(persistent, (bus, clock, store) => {
      const task = bus.submit({ title: "write" });
      bus.claim(task.id, "a");
      const request = action("a", [file("/workspace/a")]);
      bus.beginAction(task.id, request, { kind: "policy" });
      request.resources.splice(0);
      bus.assertAction(task.id, request);
      expect(() =>
        bus.beginAction(task.id, action("a", [file("/workspace/b")]), { kind: "policy" }),
      ).toThrow(BusError);
      expect(() => bus.assertAction(task.id, { ...request, fingerprint: "b".repeat(64) })).toThrow(
        BusError,
      );
      clock.advance(119);
      bus.assertAction(task.id, request);
      clock.advance(1);
      expect(() => bus.assertAction(task.id, request)).toThrow(BusError);
      if (store)
        expect(store.getProjection("task", task.id)).toHaveProperty(
          "value.execution.activeAction.resources",
          [file("/workspace/a")],
        );
    }));

  it.each([
    [tree("/workspace/a"), file("/workspace/a/b"), true],
    [file("/workspace/a/b"), tree("/workspace/a"), true],
    [file("/workspace/a"), file("/workspace/a"), true],
    [tree("/workspace/a"), file("/workspace/ab"), false],
    [file("/workspace/a"), file("/workspace/b"), false],
    [{ kind: "global" }, file("/other/file"), true],
    [file("/workspace/a"), { kind: "global" }, true],
    [tree("/"), file("/workspace/file"), true],
  ] satisfies [Resource, Resource, boolean][])(
    "checks resource overlap %j/%j",
    (left, right, conflict) =>
      fixture(persistent, (bus) => {
        const first = bus.submit({ title: "first" });
        bus.claim(first.id, "a");
        const second = bus.submit({ title: "second" });
        bus.claim(second.id, "b");
        bus.beginAction(first.id, action("a", [left]), { kind: "policy" });
        const begin = () => bus.beginAction(second.id, action("b", [right]), { kind: "policy" });
        if (conflict) expect(begin).toThrow(BusError);
        else expect(begin).not.toThrow();
        expect(bus.taskList().data).toHaveLength(2);
      }),
  );

  it("cannot dispatch after cancellation", () =>
    fixture(persistent, (bus) => {
      const task = bus.submit({ title: "cancel" });
      bus.claim(task.id, "a");
      bus.cancel(task.id, "cancel requested");
      expect(() =>
        bus.beginAction(task.id, action("a", [file("/workspace/a")]), { kind: "policy" }),
      ).toThrow(BusError);
      expect(() => bus.assertExecution(task.id, "a", 1)).toThrow(BusError);
    }));

  it("keeps unsettled resources isolated after TTL and terminal cache eviction", () =>
    fixture(persistent, (bus, clock) => {
      const task = bus.submit({ title: "interrupted" });
      bus.claim(task.id, "a");
      bus.beginAction(task.id, action("a", [file("/workspace/a")]), { kind: "policy" });
      bus.fail(task.id, "a", 1, "result unknown");
      clock.advance(601);
      bus.sweep();
      const next = bus.submit({ title: "following" });
      bus.claim(next.id, "b");
      expect(() =>
        bus.beginAction(next.id, action("b", [file("/workspace/a")]), { kind: "policy" }),
      ).toThrow(BusError);
    }));
});

it("retains unknown resource exclusion across real SQLite restart", () =>
  fixture(true, (bus, _clock, store, path) => {
    if (!store || !path) throw new Error("Missing persistent fixture");
    const task = bus.submit({ title: "interrupted" });
    bus.claim(task.id, "a");
    bus.beginAction(task.id, action("a", [{ kind: "global" }]), { kind: "policy" });
    store.close();
    const nextStore = new TaskStore(path);
    try {
      const clock = new FakeClock(1000);
      const restored = new PheromoneBus(clock, { store: nextStore });
      clock.advance(601);
      restored.sweep();
      expect(restored.state().tasks).toEqual([]);
      const next = restored.submit({ title: "new work" });
      restored.claim(next.id, "b");
      expect(() =>
        restored.beginAction(next.id, action("b", [file("/other/workspace")]), { kind: "policy" }),
      ).toThrow(BusError);
      expect(nextStore.getProjection("task", task.id)).toHaveProperty(
        "value.execution.receipt.outcome",
        "unknown",
      );
    } finally {
      nextStore.close();
    }
  }));

it("checks occupied resources beyond the first persisted page without warming historical cards", () =>
  fixture(true, (bus, _clock, store) => {
    if (!store) throw new Error("Missing persistent fixture");
    const facts: InternalFact[] = Array.from({ length: 130 }, (_, index) => ({
      kind: "task.create",
      task: {
        id: `cold-${index}`,
        rootTaskId: `cold-${index}`,
        title: "cold history",
        acceptance: "",
        status: "failed",
        dependencies: [],
        acceptanceMet: false,
        createdAt: 1,
        updatedAt: 1,
        nextGeneration: 1,
        ...(index === 129
          ? {
              execution: {
                version: 1,
                activeAction: { ...action("old", [{ kind: "global" }]), startedAt: 1 },
              },
            }
          : {}),
      },
    }));
    store.append({ command: "historical tasks", recordedAt: 1, facts, events: [] });
    const task = bus.submit({ title: "fresh" });
    bus.claim(task.id, "new");
    expect(() =>
      bus.beginAction(task.id, action("new", [file("/workspace/a")]), { kind: "policy" }),
    ).toThrow(BusError);
    expect(bus.state().tasks.map((card) => card.id)).toEqual([task.id]);
  }));
