import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { InternalFact } from "../src/bus/journal.js";
import { TaskStore } from "../src/bus/task-store.js";

const create = (id: string): InternalFact => ({
  kind: "task.create",
  task: {
    id,
    rootTaskId: id,
    title: id,
    acceptance: "",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt: 0,
    updatedAt: 0,
    nextGeneration: 0,
  },
});
function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-read-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function seed(store: TaskStore): void {
  for (const id of ["z", "a", "m"]) {
    store.append({
      command: id,
      recordedAt: 2,
      facts: [create(id)],
      events: [{ kind: "task/created", emittedAt: 1, taskId: id }],
    });
  }
}
function corrupt(path: string, sql: string, value = "unused"): void {
  const db = new DatabaseSync(path);
  try {
    // Only this test-owned connection bypasses constraints to create damaged fixtures.
    db.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON");
    if (sql.includes("?")) db.prepare(sql).run(value);
    else db.exec(sql);
  } finally {
    db.close();
  }
}

describe("TaskStore bounded readers", () => {
  it("reads independent inclusive journal/event pages after reopening", () =>
    fixture((store, path) => {
      expect(store.readJournal(1, 2)).toEqual([]);
      expect(store.readEvents(1, 2)).toEqual([]);
      seed(store);
      store.append({
        command: "patch",
        recordedAt: 3,
        facts: [{ kind: "task.patch", id: "z", set: { title: "next" } }],
        events: [],
      });
      store.close();
      const reopened = new TaskStore(path);
      try {
        expect(reopened.readJournal(2, 2)).toEqual([
          { schemaVersion: 1, journalSeq: 2, recordedAt: 2, command: "a", facts: [create("a")] },
          { schemaVersion: 1, journalSeq: 3, recordedAt: 2, command: "m", facts: [create("m")] },
        ]);
        expect(reopened.readJournal(4, 2)).toHaveLength(1);
        expect(reopened.readEvents(2, 2)).toEqual([
          { seq: 2, kind: "task/created", emittedAt: 1, taskId: "a" },
          { seq: 3, kind: "task/created", emittedAt: 1, taskId: "m" },
        ]);
        expect(reopened.readJournal(Number.MAX_SAFE_INTEGER, 1024)).toEqual([]);
        expect(reopened.readEvents(4, 2)).toEqual([]);
      } finally {
        reopened.close();
      }
      expect(() => store.readJournal(1, 1)).toThrow(/closed/i);
      expect(() => store.readEvents(1, 1)).toThrow(/closed/i);
    }));

  it("detaches journal facts and audit events from stored records", () =>
    fixture((store) => {
      seed(store);
      const fact = store.readJournal(1, 1)[0]?.facts[0];
      if (fact?.kind === "task.create") fact.task.dependencies.push("changed");
      const event = store.readEvents(1, 1)[0];
      if (event) Reflect.set(event, "taskId", "changed");
      expect(store.readJournal(1, 1)[0]?.facts).toEqual([create("z")]);
      expect(store.readEvents(1, 1)[0]?.taskId).toBe("z");
    }));

  it.each([-1, 0, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", undefined])(
    "rejects invalid sequence/page arguments %s",
    (value) =>
      fixture((store) => {
        const invalid = value as number;
        expect(() => store.readJournal(invalid, 1)).toThrow();
        expect(() => store.readEvents(invalid, 1)).toThrow();
        expect(() => store.readJournal(1, invalid)).toThrow();
        expect(() => store.readEvents(1, invalid)).toThrow();
      }),
  );
  it("rejects excessive pages", () =>
    fixture((store) => {
      expect(() => store.readJournal(1, 1025)).toThrow();
      expect(() => store.readEvents(1, 1025)).toThrow();
    }));

  it.each([
    ["UPDATE journal SET facts=? WHERE seq=2", "{"],
    ["UPDATE journal SET facts=? WHERE seq=2", '{"schemaVersion":2,"facts":[]}'],
    ["UPDATE journal SET facts=? WHERE seq=2", '{"schemaVersion":1,"facts":[{"kind":"future"}]}'],
    ["UPDATE journal SET schemaVersion=2 WHERE seq=2", ""],
    ["UPDATE journal SET recordedAt=-1 WHERE seq=2", ""],
    ["UPDATE journal SET command='' WHERE seq=2", ""],
    ["UPDATE journal SET seq=4 WHERE seq=2", ""],
    ["UPDATE meta SET lastJournalSeq=4", ""],
  ])("fails the whole journal page on corruption %#", (sql, value) =>
    fixture((store, path) => {
      seed(store);
      corrupt(path, sql, value);
      expect(() => store.readJournal(1, 10)).toThrow();
    }),
  );

  it.each([
    ["UPDATE bus_events SET payload=? WHERE seq=2", "{"],
    ["UPDATE bus_events SET payload=? WHERE seq=2", '{"kind":"future","emittedAt":0,"seq":2}'],
    [
      "UPDATE bus_events SET payload=? WHERE seq=2",
      '{"kind":"task/created","emittedAt":0,"seq":1}',
    ],
    ["UPDATE bus_events SET journalSeq=20 WHERE seq=2", ""],
    ["UPDATE journal SET seq=4 WHERE seq=2", ""],
    ["UPDATE bus_events SET seq=4 WHERE seq=2", ""],
    ["UPDATE meta SET lastBusSeq=4", ""],
  ])("fails the whole event page on corruption or missing journal owner %#", (sql, value) =>
    fixture((store, path) => {
      seed(store);
      corrupt(path, sql, value);
      expect(() => store.readEvents(1, 10)).toThrow();
    }),
  );
});
