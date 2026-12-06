import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

type Operation = "claim" | "decompose";
function tree(bus: PheromoneBus, operation: Operation) {
  const parent = bus.submit({ title: "parent" });
  bus.claim(parent.id, "parent-worker");
  const child = bus.decompose(parent.id, "parent-worker", 1, [{ title: "child" }])[0];
  if (!child) throw new Error("Missing child");
  if (operation === "decompose") bus.claim(child.id, "worker");
  const run = () =>
    operation === "claim"
      ? bus.claim(child.id, "worker")
      : bus.decompose(child.id, "worker", 1, [{ title: "grandchild" }]);
  return { parent, child, run };
}

it.each(["claim", "decompose"] as const)("blocks %s below a real unknown action", (operation) => {
  const bus = new PheromoneBus(new FakeClock(100));
  const { parent, run } = tree(bus, operation);
  const action = {
    actionId: "unknown",
    agentId: "parent-worker",
    generation: 1,
    fingerprint: "a".repeat(64),
  };
  bus.beginAction(
    parent.id,
    { ...action, kind: "file", resources: [{ kind: "global" }] },
    { kind: "policy" },
  );
  bus.settleAction(parent.id, { ...action, outcome: "unknown" });
  const before = bus.state();
  expect(run).toThrow(BusError);
  expect(bus.state()).toEqual(before);
  expect(bus.submit({ title: "ordinary rejection does not freeze" }).status).toBe("pending");
});

it.each([
  ["claim", "cancel", false],
  ["claim", "blocked", false],
  ["claim", "terminal", false],
  ["decompose", "cancel", false],
  ["decompose", "blocked", false],
  ["decompose", "terminal", false],
  ["claim", "cancel", true],
  ["claim", "blocked", true],
  ["decompose", "cancel", true],
  ["decompose", "blocked", true],
] as const)("checks %s %s at BEGIN, self=%s", (operation, gate, self) => {
  const store = new TaskStore(join(mkdtempSync(join(tmpdir(), "codant-revoke-")), "tasks.sqlite"));
  try {
    const bus = new PheromoneBus(new FakeClock(100), { store });
    const { parent, child, run } = tree(bus, operation);
    const before = store.scanProjections("task", 0, 10),
      watermark = store.watermarks;
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    const native = DatabaseSync.prototype.exec;
    const lock = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      native.call(this, sql);
      if (sql !== "BEGIN IMMEDIATE") return;
      const id = self ? child.id : parent.id;
      if (gate === "terminal") {
        this.prepare(
          "UPDATE tasks SET payload=json_set(payload,'$.status','failed') WHERE id=?",
        ).run(id);
      } else {
        const control =
          gate === "cancel"
            ? { version: 1, cancel: { requestedAt: 100, reason: "stop" } }
            : { version: 1, blocked: { at: 100, reason: "unknown", message: "unknown" } };
        this.prepare(
          "UPDATE tasks SET payload=json_set(payload,'$.execution',json(?)) WHERE id=?",
        ).run(JSON.stringify(control), id);
      }
    });
    try {
      expect(run).toThrow(BusError);
    } finally {
      lock.mockRestore();
    }
    expect(store.scanProjections("task", 0, 10)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(bus.submit({ title: "rollback left bus usable" }).status).toBe("pending");
  } finally {
    store.close();
  } // Keep this dedicated native fixture; no deletion or process execution.
});
