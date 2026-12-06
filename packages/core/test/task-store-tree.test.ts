import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { InternalFact } from "../src/bus/journal.js";
import { BusError } from "../src/bus/signals.js";
import type { Signal } from "../src/bus/signals.js";
import type { TaskCard } from "../src/bus/task.js";
import { signalsFromStore, taskTreeFromStore } from "../src/bus/task-store-query.js";
import { TaskStore } from "../src/bus/task-store.js";

function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-tree-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function task(id: string, rootTaskId = id, parentTaskId?: string): TaskCard {
  return {
    id,
    rootTaskId,
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    title: id,
    acceptance: "check",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt: 0,
    updatedAt: 0,
    nextGeneration: 0,
  };
}
function signal(id: string, taskId = "root"): Signal {
  return { id, taskId, type: "alarm", depositor: "ant", amount: 1, depositedAt: 0, expiresAt: 10 };
}
function seed(store: TaskStore, tasks: TaskCard[], signals: Signal[] = []): void {
  const facts: InternalFact[] = [
    ...tasks.map((value): InternalFact => ({ kind: "task.create", task: value })),
    ...signals.map((value): InternalFact => ({ kind: "signal.add", signal: value })),
  ];
  store.append({ command: "seed", recordedAt: 20, facts, events: [] });
}
function corrupt(path: string, table: "tasks" | "signals", id: string): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare(`UPDATE ${table} SET payload=? WHERE id=?`).run("{", id);
  } finally {
    db.close();
  }
}

describe("cold task trees", () => {
  it("loads the complete root from a deep child across pages, retaining creation order", () =>
    fixture((store) => {
      const tasks = [
        task("root"),
        ...Array.from({ length: 140 }, (_, i) =>
          task(`child-${i}`, "root", i ? `child-${i - 1}` : "root"),
        ),
      ];
      const outside = Array.from({ length: 130 }, (_, i) => task(`outside-${i}`));
      const stored = tasks.flatMap((value, i) => [...outside.slice(i, i + 1), value]);
      seed(store, stored);
      const scan = vi.spyOn(store, "scanProjections");
      expect(taskTreeFromStore(store, "child-139")).toEqual(tasks);
      expect(scan.mock.calls).toEqual([
        ["task", 0, 128],
        ["task", 128, 128],
        ["task", 256, 128],
      ]);
      expect(taskTreeFromStore(store, "root")).toEqual(tasks);
    }));

  it("preserves insertion order after updates and close/reopen, even when parents were inserted later", () =>
    fixture((store, path) => {
      const root = task("root");
      const tasks = [task("z-child", "root", "a-child"), root, task("a-child", "root", "root")];
      seed(store, tasks);
      store.append({
        command: "update",
        recordedAt: 30,
        facts: [{ kind: "task.patch", id: "root", set: { title: "changed" } }],
        events: [],
      });
      root.title = "changed";
      store.close();
      const reopened = new TaskStore(path);
      try {
        expect(taskTreeFromStore(reopened, "z-child")).toEqual(tasks);
      } finally {
        reopened.close();
      }
    }));

  it.each(["missing", ""])("reports unknown task %s as a business error", (id) =>
    fixture((store) => {
      seed(store, [task("root")]);
      expect(() => taskTreeFromStore(store, id)).toThrow(BusError);
      expect(() => taskTreeFromStore(store, id)).toThrow(
        expect.objectContaining({ code: "invalidTaskState" }),
      );
    }),
  );

  it.each([
    [task("child", "missing", "missing")],
    [task("root", "other"), task("child", "root", "root")],
    [task("root", "root", "child"), task("child", "root", "root")],
    [task("root"), task("child", "root", "missing")],
    [task("root"), task("child", "root")],
    [task("root"), task("child", "root", "child")],
    [task("root"), task("child", "root", "sibling"), task("sibling", "root", "child")],
    [task("root"), task("outside"), task("child", "root", "outside")],
  ])("rejects broken root/parent topology %# instead of returning a partial tree", (...tasks) =>
    fixture((store) => {
      seed(store, tasks);
      expect(() => taskTreeFromStore(store, "child")).toThrow(/tree/i);
    }),
  );

  it("detaches nested task fields and does not retain query mutations", () =>
    fixture((store) => {
      const root = {
        ...task("root"),
        dependencies: ["child"],
        lease: { agentId: "ant", generation: 1, expiresAt: 10 },
      };
      seed(store, [root, task("child", "root", "root")]);
      const result = taskTreeFromStore(store, "root");
      const returned = result[0];
      if (!returned?.lease) throw new Error("Expected root lease");
      returned.dependencies.push("changed");
      returned.lease.expiresAt = 99;
      result.pop();
      expect(taskTreeFromStore(store, "root")).toEqual([root, task("child", "root", "root")]);
    }));

  it("fails the whole tree on a corrupt later page, including outside-root history", () =>
    fixture((store, path) => {
      seed(store, [task("root"), ...Array.from({ length: 128 }, (_, i) => task(`outside-${i}`))]);
      corrupt(path, "tasks", "outside-127");
      expect(() => taskTreeFromStore(store, "root")).toThrow();
    }));
});

describe("cold signal grouping", () => {
  it("scans once for all targets, preserving expired and resolved records in insertion order", () =>
    fixture((store) => {
      const values = Array.from({ length: 260 }, (_, i) => ({
        ...signal(`signal-${i}`, i % 3 ? "root" : "child"),
        ...(i % 5 ? {} : { resolved: { by: "solver", at: 5 } }),
        expiresAt: i % 7 ? 10 : 100,
      }));
      const outside = signal("outside", "outside");
      seed(
        store,
        [task("root"), task("child", "root", "root"), task("outside"), task("empty")],
        [...values, outside],
      );
      const scan = vi.spyOn(store, "scanProjections");
      const result = signalsFromStore(store, new Set(["root", "child", "empty"]));
      expect(result).toEqual(
        new Map([
          ["root", values.filter((value) => value.taskId === "root")],
          ["child", values.filter((value) => value.taskId === "child")],
          ["empty", []],
        ]),
      );
      expect(scan.mock.calls).toEqual([
        ["signal", 0, 128],
        ["signal", 128, 128],
        ["signal", 256, 128],
      ]);
    }));

  it("returns empty arrays for targets without signals and no unrelated entries", () =>
    fixture((store) => {
      expect(signalsFromStore(store, new Set(["missing"]))).toEqual(new Map([["missing", []]]));
      seed(store, [task("outside")], [signal("outside", "outside")]);
      expect(signalsFromStore(store, new Set())).toEqual(new Map());
    }));

  it("detaches nested resolution markers and arrays across calls and reopen", () =>
    fixture((store, path) => {
      const value = { ...signal("resolved"), resolved: { by: "solver", at: 5 } };
      seed(store, [task("root")], [value]);
      const result = signalsFromStore(store, new Set(["root"]));
      const returned = result.get("root");
      if (!returned?.[0]) throw new Error("Expected root signal");
      returned[0].resolved = { by: "changed", at: 99 };
      returned.push(signal("injected"));
      expect(signalsFromStore(store, new Set(["root"]))).toEqual(new Map([["root", [value]]]));
      store.close();
      const reopened = new TaskStore(path);
      try {
        expect(signalsFromStore(reopened, new Set(["root"]))).toEqual(new Map([["root", [value]]]));
      } finally {
        reopened.close();
      }
    }));

  it("fails the entire signal query for damaged history on a later page", () =>
    fixture((store, path) => {
      const values = Array.from({ length: 129 }, (_, i) =>
        signal(`signal-${i}`, i ? "outside" : "root"),
      );
      seed(store, [task("root"), task("outside")], values);
      corrupt(path, "signals", "signal-128");
      expect(() => signalsFromStore(store, new Set(["root"]))).toThrow();
    }));

  it("rejects both readers after closing the database", () =>
    fixture((store) => {
      seed(store, [task("root")]);
      store.close();
      expect(() => taskTreeFromStore(store, "root")).toThrow(/closed/i);
      expect(() => signalsFromStore(store, new Set(["root"]))).toThrow(/closed/i);
    }));
});
