import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { TaskStore } from "../src/bus/task-store.js";

function stored(run: (bus: PheromoneBus, store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-cancel-authority-")), "tasks.sqlite"),
    store = new TaskStore(path);
  try {
    run(new PheromoneBus(new FakeClock(100), { store }), store, path);
  } finally {
    store.close();
  } // Retain fixtures; no deletion or process execution.
}

it("preserves a durable completed child instead of cancelling its stale claimed cache entry", () =>
  stored((bus, store) => {
    const root = bus.submit({ title: "root" });
    bus.claim(root.id, "root-worker");
    const [child] = bus.decompose(root.id, "root-worker", 1, [{ title: "child" }]);
    if (!child) throw new Error("Missing child");
    bus.claim(child.id, "child-worker");
    store.append({
      command: "completed winner",
      recordedAt: 100,
      facts: [
        {
          kind: "task.patch",
          id: child.id,
          clear: ["lease"],
          set: { status: "completed", acceptanceMet: true, acceptanceGeneration: 1 },
        },
      ],
      events: [],
    });
    const before = store.getProjection("task", child.id),
      listener = vi.fn();
    expect(bus.taskGet(child.id).task.status).toBe("claimed");
    bus.subscribe(undefined, listener);
    bus.cancel(root.id, "cancel tree");
    expect(store.getProjection("task", child.id)).toEqual(before);
    expect(listener.mock.calls.map(([event]) => (event as { taskId: string }).taskId)).toEqual([
      root.id,
    ]);
  }));

it("includes a durable cold pending child missing from the warm children index", () =>
  stored((bus, store) => {
    const root = bus.submit({ title: "root" });
    const child = {
      ...root,
      id: "cold-child",
      rootTaskId: root.id,
      parentTaskId: root.id,
      nextGeneration: 0,
    };
    store.append({
      command: "cold child",
      recordedAt: 100,
      facts: [
        { kind: "task.create", task: child },
        { kind: "task.patch", id: root.id, set: { dependencies: [child.id] } },
      ],
      events: [],
    });
    bus.cancel(root.id, "cancel tree");
    expect(store.getProjection("task", root.id)).toMatchObject({ value: { status: "cancelled" } });
    expect(store.getProjection("task", child.id)).toMatchObject({ value: { status: "cancelled" } });
    expect(
      bus
        .subscribe(1, () => undefined)
        .replay.filter((event) => event.kind === "task/cancelled")
        .map((event) => event.taskId),
    ).toEqual([root.id, child.id]);
  }));

it("rolls back the entire cancel command on a late SQL fault and retains its original cause", () =>
  stored((bus, store, path) => {
    const root = bus.submit({ title: "root" });
    bus.claim(root.id, "worker");
    const [child] = bus.decompose(root.id, "worker", 1, [{ title: "child" }]);
    if (!child) throw new Error("Missing child");
    const before = [root.id, child.id].map((id) => store.getProjection("task", id)),
      watermark = store.watermarks;
    const native = new DatabaseSync(path);
    try {
      native.exec(
        "CREATE TRIGGER fail_cancel BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='task.cancel') BEGIN SELECT RAISE(ABORT, 'cancel fault'); END;",
      );
    } finally {
      native.close();
    }
    const listener = vi.fn();
    bus.subscribe(undefined, listener);
    let error: unknown;
    try {
      bus.cancel(root.id, "cancel");
    } catch (failure) {
      error = failure;
    }
    expect(error).toBeInstanceOf(BusStorageError);
    expect([root.id, child.id].map((id) => store.getProjection("task", id))).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.cancel(root.id)).toThrow(error as Error);
  }));
