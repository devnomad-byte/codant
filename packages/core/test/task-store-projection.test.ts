import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { InternalFact, ProjectionRow } from "../src/bus/journal.js";
import { TaskStore } from "../src/bus/task-store.js";

const kinds = ["task", "signal", "agent"] as const;
const tables = { task: "tasks", signal: "signals", agent: "agents" } as const;
function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-projection-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function seed(store: TaskStore): void {
  for (const id of ["z", "a", "m"]) {
    const facts: InternalFact[] = [
      {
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
      },
      {
        kind: "signal.add",
        signal: {
          id,
          taskId: id,
          type: "alarm",
          depositor: "ant",
          amount: 1,
          depositedAt: 0,
          expiresAt: 10,
        },
      },
      { kind: "agent.register", agent: { id, caste: "worker", status: "busy", heartbeatAt: 0 } },
    ];
    store.append({ command: "seed", recordedAt: 0, facts, events: [] });
  }
  store.append({
    command: "update",
    recordedAt: 7,
    events: [],
    facts: [
      { kind: "task.patch", id: "z", set: { status: "failed", failure: "original" } },
      { kind: "signal.resolve", id: "z", resolved: { by: "ant", at: 7 } },
      { kind: "agent.patch", id: "z", set: { status: "idle" } },
    ],
  });
}
function corrupt(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA ignore_check_constraints=ON");
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("TaskStore projection readers", () => {
  it.each(kinds)("scans %s in stable insertion order across updates and reopening", (kind) =>
    fixture((store, path) => {
      expect(store.scanProjections(kind, 0, 2)).toEqual([]);
      seed(store);
      store.close();
      const reopened = new TaskStore(path);
      try {
        const first = reopened.scanProjections(kind, 0, 1);
        expect(first).toEqual([{ rowid: 1, projection: reopened.getProjection(kind, "z") }]);
        expect(reopened.scanProjections(kind, 1, 2)).toEqual([
          { rowid: 2, projection: reopened.getProjection(kind, "a") },
          { rowid: 3, projection: reopened.getProjection(kind, "m") },
        ]);
        expect(reopened.scanProjections(kind, 3, 1024)).toEqual([]);
        expect(reopened.scanProjections(kind, Number.MAX_SAFE_INTEGER, 1)).toEqual([]);
        expect(reopened.getProjection(kind, "missing")).toBeUndefined();
        if (kind === "task") expect(first[0]?.projection).toHaveProperty("terminalRecordedAt", 7);
      } finally {
        reopened.close();
      }
    }),
  );

  it("detaches get and scan values including nested arrays and resolution markers", () =>
    fixture((store) => {
      seed(store);
      for (const kind of kinds) {
        const original = store.getProjection(kind, "z");
        const get = store.getProjection(kind, "z");
        const scan = store.scanProjections(kind, 0, 1)[0]?.projection;
        for (const projection of [get, scan]) {
          if (projection?.kind === "task") projection.value.dependencies.push("changed");
          if (projection?.kind === "signal" && projection.value.resolved)
            projection.value.resolved.by = "changed";
          if (projection?.kind === "agent") projection.value.status = "stopped";
        }
        expect(store.getProjection(kind, "z")).toEqual(original);
        expect(store.scanProjections(kind, 0, 1)[0]?.projection).toEqual(original);
      }
    }));

  it.each(["unknown", "constructor", "__proto__", 1, undefined])(
    "rejects invalid projection kinds %s",
    (kind) =>
      fixture((store) => {
        expect(() => store.getProjection(kind as ProjectionRow["kind"], "z")).toThrow(/identity/i);
        expect(() => store.scanProjections(kind as ProjectionRow["kind"], 0, 1)).toThrow(
          /identity/i,
        );
      }),
  );
  it.each(["", 1, null, undefined])("rejects invalid get identities %s", (id) =>
    fixture((store) => {
      expect(() => store.getProjection("task", id as string)).toThrow(/identity/i);
    }),
  );
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "0", undefined])(
    "rejects invalid scan bounds %s",
    (value) =>
      fixture((store) => {
        expect(() => store.scanProjections("task", value as number, 1)).toThrow(/page/i);
        expect(() => store.scanProjections("task", 0, value as number)).toThrow(/page/i);
      }),
  );
  it("rejects empty or excessive page sizes and reads after close", () =>
    fixture((store) => {
      expect(() => store.scanProjections("task", 0, 0)).toThrow(/page/i);
      expect(() => store.scanProjections("task", 0, 1025)).toThrow(/page/i);
      store.close();
      expect(() => store.scanProjections("task", 0, 1)).toThrow(/closed/i);
      expect(() => store.getProjection("task", "z")).toThrow(/closed/i);
    }));

  it.each(
    kinds.flatMap((kind) => [-1, 0, Number.MAX_SAFE_INTEGER + 1].map((rowid) => ({ kind, rowid }))),
  )("rejects invalid $kind rowid $rowid without silently skipping records", ({ kind, rowid }) =>
    fixture((store, path) => {
      seed(store);
      corrupt(path, `UPDATE ${tables[kind]} SET rowid=${rowid} WHERE id='a'`);
      expect(() => store.scanProjections(kind, 0, 1024)).toThrow();
      if (rowid <= 0) expect(() => store.scanProjections(kind, 3, 1)).toThrow();
    }),
  );
  it.each([
    "UPDATE tasks SET payload='{' WHERE id='a'",
    "UPDATE tasks SET payload=json_set(payload, '$.id', 'wrong') WHERE id='a'",
    "UPDATE tasks SET payload=json_set(payload, '$.extra', 1) WHERE id='a'",
    "UPDATE tasks SET payload='123' WHERE id='a'",
    "UPDATE tasks SET terminalRecordedAt=-1 WHERE id='a'",
    "UPDATE tasks SET terminalRecordedAt=9007199254740992 WHERE id='a'",
  ])("rejects a damaged second row for both get and the whole scan page %#", (sql) =>
    fixture((store, path) => {
      seed(store);
      corrupt(path, sql);
      expect(store.scanProjections("task", 0, 1)).toHaveLength(1);
      expect(() => store.scanProjections("task", 0, 2)).toThrow();
      expect(() => store.getProjection("task", "a")).toThrow();
    }),
  );
});
