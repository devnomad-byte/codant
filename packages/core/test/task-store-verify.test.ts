import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { encodeFacts } from "../src/bus/journal.js";
import type { InternalFact } from "../src/bus/journal.js";
import { TaskStore } from "../src/bus/task-store.js";
import { verifyTaskStore } from "../src/bus/task-store-verify.js";

const create = (id = "t"): Extract<InternalFact, { kind: "task.create" }> => ({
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
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-verify-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function files(path: string): unknown {
  const dir = dirname(path);
  return readdirSync(dir)
    .sort()
    .map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(dir, name)))
        .digest("hex"),
    ]);
}
function alter(path: string, sql: string, ...values: SQLInputValue[]): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}
function seed(store: TaskStore): void {
  store.append({
    command: "create",
    recordedAt: 2,
    events: [],
    facts: [
      create(),
      {
        kind: "signal.add",
        signal: {
          id: "t",
          taskId: "t",
          type: "alarm",
          depositor: "ant",
          amount: 1,
          depositedAt: 1,
          expiresAt: 20,
        },
      },
      {
        kind: "agent.register",
        agent: { id: "t", caste: "worker", status: "busy", currentTaskId: "t", heartbeatAt: 1 },
      },
    ],
  });
  store.append({
    command: "finish",
    recordedAt: 7,
    facts: [
      {
        kind: "task.patch",
        id: "t",
        set: {
          status: "failed",
          failure: "check",
          lease: { agentId: "ant", generation: 2, expiresAt: 9 },
        },
      },
      { kind: "signal.resolve", id: "t", resolved: { by: "ant", at: 6 } },
      { kind: "agent.patch", id: "t", set: { status: "stopped" }, clear: ["currentTaskId"] },
    ],
    events: [{ kind: "task/statusChanged", taskId: "t", status: "failed", emittedAt: 6 }],
  });
  store.append({
    command: "evidence",
    recordedAt: 99,
    events: [],
    facts: [
      {
        kind: "task.patch",
        id: "t",
        set: { acceptanceEvidence: "saved", updatedAt: 50 },
        clear: ["lease"],
      },
    ],
  });
  store.append({
    command: "audit",
    recordedAt: 100,
    facts: [],
    events: [{ kind: "signal/rejected", emittedAt: 100, amount: -1 }],
  });
}
function many(store: TaskStore, count = 130): void {
  for (let i = 0; i < count; i++) {
    store.append({
      command: "create",
      recordedAt: i,
      facts: [create(`task-${i}`)],
      events: [{ kind: "task/created", taskId: `task-${i}`, emittedAt: i }],
    });
  }
}
function rejectsUnchanged(store: TaskStore, path: string): void {
  const before = files(path);
  expect(() => verifyTaskStore(store)).toThrow();
  expect(files(path)).toEqual(before);
  expect(() => store.watermarks).not.toThrow();
}

describe("TaskStore complete replay verification", () => {
  it("verifies an empty real database without closing or changing it", () =>
    fixture((store, path) => {
      const before = files(path);
      expect(verifyTaskStore(store)).toEqual({
        watermarks: { lastJournalSeq: 0, lastBusSeq: 0 },
        projections: [],
        recoveredUnstartedChildIds: [],
      });
      expect(files(path)).toEqual(before);
      expect(
        store.append({ command: "next", recordedAt: 0, facts: [create()], events: [] })?.journalSeq,
      ).toBe(1);
    }));

  it("replays all six facts, independent sequences and original terminal time after reopening", () =>
    fixture((store, path) => {
      seed(store);
      store.close();
      const reopened = new TaskStore(path);
      try {
        const before = files(path);
        const verified = verifyTaskStore(reopened);
        expect(verified.watermarks).toEqual({ lastJournalSeq: 4, lastBusSeq: 2 });
        expect(verified.projections).toEqual(
          ["task", "signal", "agent"].map((kind) =>
            reopened.getProjection(kind as "task" | "signal" | "agent", "t"),
          ),
        );
        expect(verified.projections[0]).toMatchObject({
          terminalRecordedAt: 7,
          value: { updatedAt: 50, acceptanceEvidence: "saved" },
        });
        expect(verified.projections[0]?.value).not.toHaveProperty("lease");
        expect(verified.projections[2]?.value).not.toHaveProperty("currentTaskId");
        expect(files(path)).toEqual(before);
        const first = verified.projections[0];
        if (first?.kind === "task") first.value.dependencies.push("caller");
        const signal = verified.projections[1];
        if (signal?.kind === "signal" && signal.value.resolved) signal.value.resolved.by = "caller";
        verified.watermarks.lastJournalSeq = 999;
        expect(verifyTaskStore(reopened).projections[0]).toMatchObject({
          value: { dependencies: [] },
        });
        expect(verifyTaskStore(reopened).projections[1]).toMatchObject({
          value: { resolved: { by: "ant" } },
        });
        expect(reopened.watermarks.lastJournalSeq).toBe(4);
      } finally {
        reopened.close();
      }
    }));

  it("traverses more than 128 journal, event and projection records in insertion order", () =>
    fixture((store, path) => {
      many(store);
      const before = files(path);
      const result = verifyTaskStore(store);
      expect(result.watermarks).toEqual({ lastJournalSeq: 130, lastBusSeq: 130 });
      expect(result.projections.map((row) => row.value.id)).toEqual(
        Array.from({ length: 130 }, (_, i) => `task-${i}`),
      );
      expect(files(path)).toEqual(before);
    }));

  it.each([
    "UPDATE tasks SET payload=json_set(payload, '$.title', 'altered')",
    "UPDATE tasks SET terminalRecordedAt=99",
    "UPDATE tasks SET terminalRecordedAt=NULL",
    "UPDATE signals SET payload=json_set(payload, '$.resolved.by', 'altered')",
    "UPDATE agents SET payload=json_set(payload, '$.heartbeatAt', 100)",
    "INSERT INTO tasks SELECT 'extra', json_set(payload, '$.id', 'extra'), terminalRecordedAt FROM tasks",
  ])("rejects valid but divergent projection data without repairs %#", (sql) =>
    fixture((store, path) => {
      seed(store);
      alter(path, sql);
      rejectsUnchanged(store, path);
    }),
  );

  it("rejects a missing projection without deleting fixture data", () =>
    fixture((store, path) => {
      alter(path, "INSERT INTO journal VALUES (1, 1, 0, 'create', ?)", encodeFacts([create()]));
      alter(path, "UPDATE meta SET lastJournalSeq=1");
      rejectsUnchanged(store, path);
    }));

  it.each([
    ["INSERT INTO journal VALUES (1, 1, 0, 'unexpected', ?)", encodeFacts([create()])],
    ["INSERT INTO bus_events VALUES (1, 1, ?)", '{"seq":1,"kind":"task/created","emittedAt":0}'],
  ])("checks the first history page even when its watermark is zero %#", (sql, value) =>
    fixture((store, path) => {
      if (sql.startsWith("INSERT INTO bus_events")) {
        store.append({ command: "owner", recordedAt: 0, facts: [create()], events: [] });
      }
      alter(path, sql, value);
      rejectsUnchanged(store, path);
    }),
  );

  it.each<InternalFact>([{ kind: "task.patch", id: "missing", set: { title: "x" } }, create()])(
    "rejects structurally valid facts with invalid replay ordering %#",
    (fact) =>
      fixture((store, path) => {
        seed(store);
        alter(path, "UPDATE journal SET facts=? WHERE seq=2", encodeFacts([fact]));
        rejectsUnchanged(store, path);
      }),
  );

  it.each([
    ["UPDATE journal SET facts=? WHERE seq=129", '{"schemaVersion":2,"facts":[]}'],
    ["UPDATE bus_events SET payload=? WHERE seq=129", '{"kind":"future","seq":129,"emittedAt":0}'],
  ])("does not skip damaged later history pages %#", (sql, value) =>
    fixture((store, path) => {
      many(store);
      alter(path, sql, value);
      rejectsUnchanged(store, path);
    }),
  );

  it.each([
    ["INSERT INTO journal VALUES (129, 1, 0, 'unrecorded', ?)", encodeFacts([])],
    [
      "INSERT INTO bus_events VALUES (129, 1, ?)",
      '{"seq":129,"kind":"task/created","emittedAt":0}',
    ],
  ])("rejects records beyond a full-page watermark without changing files %#", (sql, value) =>
    fixture((store, path) => {
      many(store, 128);
      alter(path, sql, value);
      expect(store.watermarks).toEqual({ lastJournalSeq: 128, lastBusSeq: 128 });
      rejectsUnchanged(store, path);
    }),
  );

  it("rejects watermark changes during verification and leaves resource ownership with the caller", () =>
    fixture((store) => {
      const scan = store.scanProjections.bind(store);
      const observed = vi
        .spyOn(store, "scanProjections")
        .mockImplementation((kind, after, limit) => {
          const result = scan(kind, after, limit);
          if (kind === "agent")
            store.append({
              command: "concurrent",
              recordedAt: 0,
              facts: [],
              events: [{ kind: "signal/rejected", emittedAt: 0 }],
            });
          return result;
        });
      try {
        expect(() => verifyTaskStore(store)).toThrow(/changed/i);
        expect(store.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 1 });
      } finally {
        observed.mockRestore();
      }
      expect(verifyTaskStore(store).watermarks.lastJournalSeq).toBe(1);
    }));
});
