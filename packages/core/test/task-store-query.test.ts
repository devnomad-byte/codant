import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { TaskCard } from "../src/bus/task.js";
import { taskListFromStore } from "../src/bus/task-store-query.js";
import { TaskStore } from "../src/bus/task-store.js";
import { taskListView } from "../src/bus/views.js";

function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-query-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function task(id: string, createdAt = 0): TaskCard {
  return {
    id,
    rootTaskId: id,
    title: id,
    acceptance: "check",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt,
    updatedAt: createdAt,
    nextGeneration: 0,
  };
}
function seed(store: TaskStore, tasks: TaskCard[]): void {
  store.append({
    command: "seed",
    recordedAt: 20,
    events: [],
    facts: tasks.map((value) => ({ kind: "task.create", task: value })),
  });
}
function manyTasks(): TaskCard[] {
  return Array.from({ length: 263 }, (_, index) => task(`任务-${262 - index}`, index % 11));
}

describe("persistent task listing", () => {
  it("returns empty results and unknown cursors without a next cursor", () =>
    fixture((store) => {
      expect(taskListFromStore(store)).toEqual({ data: [] });
      seed(store, [task("known")]);
      expect(taskListFromStore(store, "missing")).toEqual({ data: [] });
    }));

  it("treats the empty cursor as unknown like the existing view", () =>
    fixture((store) => {
      const tasks = [task("known")];
      seed(store, tasks);
      expect(taskListFromStore(store, "")).toEqual(taskListView(tasks, "", 20));
    }));

  it("matches the existing public view and defaults to twenty across scan pages", () =>
    fixture((store) => {
      const tasks = manyTasks();
      tasks[0] = {
        ...task("parent", 5),
        parentTaskId: "root",
        rootTaskId: "root",
        status: "failed",
        dependencies: ["dependency"],
        acceptanceMet: true,
        acceptanceEvidence: "proof",
        failure: "reason",
        lease: { agentId: "ant", generation: 2, expiresAt: 30 },
        nextGeneration: 3,
      };
      seed(store, tasks);
      expect(taskListFromStore(store)).toEqual(taskListView(tasks, undefined, 20));
      expect(taskListFromStore(store, "parent", 100)).toEqual(taskListView(tasks, "parent", 100));
    }));

  it.each([1, 17, 100])("paginates all records exactly once with limit %s", (limit) =>
    fixture((store) => {
      const tasks = manyTasks();
      seed(store, tasks);
      const expected = taskListView(tasks, undefined, tasks.length).data;
      const actual = [];
      let cursor: string | undefined;
      for (let iteration = 0; iteration <= tasks.length; iteration++) {
        const page = taskListFromStore(store, cursor, limit);
        expect(page).toEqual(taskListView(tasks, cursor, limit));
        actual.push(...page.data);
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
      expect(actual).toEqual(expected);
      expect(cursor).toBeUndefined();
    }),
  );

  it.each([
    ["é", "e\u0301"],
    ["Å", "A\u030a"],
  ])(
    "uses stable insertion order for distinct collation-equivalent IDs %s and %s",
    (first, second) =>
      fixture((store) => {
        expect(first).not.toBe(second);
        expect(first.localeCompare(second)).toBe(0);
        const tasks = [
          task("界"),
          task(second),
          ...Array.from({ length: 128 }, (_, index) => task(`z-${index}`)),
          task(first),
          task("a"),
          task("other-time", 1),
        ];
        seed(store, tasks);
        for (const cursor of [undefined, first, second, "a", "界"]) {
          expect(taskListFromStore(store, cursor, 1)).toEqual(taskListView(tasks, cursor, 1));
          expect(taskListFromStore(store, cursor, 100)).toEqual(taskListView(tasks, cursor, 100));
        }
        expect(taskListFromStore(store, second, 1).data[0]?.id).toBe(first);
      }),
  );

  it("retains stable order after updates and reopening", () =>
    fixture((store, path) => {
      const first = task("e\u0301");
      const tasks = [first, task("é"), task("z"), task("a", 1)];
      seed(store, tasks);
      first.title = "updated";
      first.updatedAt = 99;
      store.append({
        command: "update",
        recordedAt: 99,
        events: [],
        facts: [{ kind: "task.patch", id: first.id, set: { title: first.title, updatedAt: 99 } }],
      });
      store.close();
      const reopened = new TaskStore(path);
      try {
        expect(taskListFromStore(reopened)).toEqual(taskListView(tasks, undefined, 20));
        expect(taskListFromStore(reopened, first.id, 1).data[0]?.id).toBe("é");
      } finally {
        reopened.close();
      }
    }));

  it("only emits nextCursor when a further result exists", () =>
    fixture((store) => {
      seed(store, [task("a"), task("b"), task("c")]);
      expect(taskListFromStore(store, undefined, 3).nextCursor).toBeUndefined();
      expect(taskListFromStore(store, undefined, 2).nextCursor).toBe("b");
      expect(taskListFromStore(store, "a", 2).nextCursor).toBeUndefined();
      expect(taskListFromStore(store, "c", 2)).toEqual({ data: [] });
    }));

  it("returns detached task views without internal lease or generation fields", () =>
    fixture((store) => {
      const value = {
        ...task("a"),
        dependencies: ["dep"],
        lease: { agentId: "ant", generation: 1, expiresAt: 10 },
      };
      seed(store, [value]);
      const page = taskListFromStore(store);
      expect(page.data[0]).not.toHaveProperty("lease");
      expect(page.data[0]).not.toHaveProperty("nextGeneration");
      page.data[0]?.dependencies.push("changed");
      page.data.length = 0;
      expect(taskListFromStore(store)).toEqual(taskListView([value], undefined, 20));
      expect(store.getProjection("task", "a")).toEqual({ kind: "task", value });
    }));

  it.each([0, 101, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid limits %s",
    (limit) =>
      fixture((store) => {
        expect(() => taskListFromStore(store, undefined, limit)).toThrow(/limit/i);
      }),
  );

  it("rejects reads after store close, including an unknown cursor", () =>
    fixture((store) => {
      store.close();
      expect(() => taskListFromStore(store)).toThrow(/closed/i);
      expect(() => taskListFromStore(store, "missing")).toThrow(/closed/i);
    }));

  it("fails the entire query for a corrupt later page even when the result page is full", () =>
    fixture((store, path) => {
      seed(
        store,
        Array.from({ length: 129 }, (_, index) => task(`task-${index}`, index)),
      );
      const db = new DatabaseSync(path);
      try {
        db.prepare("UPDATE tasks SET payload=? WHERE id=?").run("{", "task-128");
      } finally {
        db.close();
      }
      expect(() => taskListFromStore(store, undefined, 1)).toThrow();
      expect(() => taskListFromStore(store, "task-0", 1)).toThrow();
    }));
});
