import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { TaskCard } from "../src/bus/task.js";
import { TaskStore } from "../src/bus/task-store.js";
import { verifyTaskStore } from "../src/bus/task-store-verify.js";

function task(id: string, rootTaskId = id, parentTaskId?: string): TaskCard {
  return {
    id,
    rootTaskId,
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    title: id,
    acceptance: "",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt: 0,
    updatedAt: 0,
    nextGeneration: 0,
  };
}
function fixture(tasks: TaskCard[], run: (store: TaskStore) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-topology-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    store.append({
      command: "seed",
      recordedAt: 0,
      events: [],
      facts: tasks.map((value) => ({ kind: "task.create", task: value })),
    });
    run(store);
  } finally {
    store.close();
  }
}

const brokenTrees = [
  [task("child", "missing", "missing")],
  [task("root", "other"), task("other"), task("child", "root", "root")],
  [task("root", "root", "child"), task("child", "root", "root")],
  [task("root"), task("child", "root", "missing")],
  [task("root"), task("child", "root")],
  [task("root"), task("child", "root", "child")],
  [task("root"), task("child", "root", "sibling"), task("sibling", "root", "child")],
  [task("root"), task("outside"), task("child", "root", "outside")],
];

describe("task store startup topology", () => {
  it.each(brokenTrees)(
    "rejects codec-valid, replay-consistent broken tree %# without writes",
    (...tasks) =>
      fixture(tasks, (store) => {
        const before = store.watermarks;
        const append = vi.spyOn(store, "append");
        expect(() => verifyTaskStore(store)).toThrow(/task tree/i);
        expect(append).not.toHaveBeenCalled();
        expect(store.watermarks).toEqual(before);
        expect(store.isOpen).toBe(true);
      }),
  );

  it.each(brokenTrees)(
    "rejects startup tree %# before recovery and retains the borrowed claim",
    (...tasks) =>
      fixture(tasks, (store) => {
        const before = store.watermarks;
        const rows = tasks.map((value) => store.getProjection("task", value.id));
        const append = vi.spyOn(store, "append");
        // This sentinel also bounds a future regression before constructor traversal could run.
        const clock = {
          now: vi.fn(() => {
            throw new Error("Clock must not run before tree validation");
          }),
        };
        expect(() => new PheromoneBus(clock, { store })).toThrow(
          expect.objectContaining({
            name: "BusStorageError",
            cause: expect.objectContaining({ message: expect.stringMatching(/task tree/i) }),
          }),
        );
        expect(clock.now).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
        expect(store.isOpen).toBe(true);
        expect(store.watermarks).toEqual(before);
        expect(tasks.map((value) => store.getProjection("task", value.id))).toEqual(rows);
        expect(() => new PheromoneBus(clock, { store })).toThrow(BusStorageError);
        expect(() => store.claimOwnership()).toThrow(/claimed/i);
      }),
  );

  it("validates multiple deep trees in one pass without reordering or treating dependencies as parent edges", () => {
    const tasks = Array.from({ length: 260 }, (_, i) =>
      i % 2 === 0
        ? task(`a-${i}`, "a", i === 0 ? "a" : `a-${i - 2}`)
        : task(`b-${i}`, "b", i === 1 ? "b" : `b-${i - 2}`),
    );
    tasks.push({ ...task("b"), dependencies: ["a", "unrelated"] }, task("a"));
    fixture(tasks, (store) => {
      const scan = vi.spyOn(store, "scanProjections");
      const point = vi.spyOn(store, "getProjection");
      expect(verifyTaskStore(store).projections.map((row) => row.value)).toEqual(tasks);
      expect(scan.mock.calls).toEqual([
        ["task", 0, 128],
        ["task", 128, 128],
        ["task", 256, 128],
        ["signal", 0, 128],
        ["agent", 0, 128],
      ]);
      expect(point).not.toHaveBeenCalled();
    });
  });
});
