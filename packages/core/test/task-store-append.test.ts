import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { InternalFact } from "../src/bus/journal.js";
import { TaskStore } from "../src/bus/task-store.js";
import type { AppendInput } from "../src/bus/task-store.js";

const create = (): Extract<InternalFact, { kind: "task.create" }> => ({
  kind: "task.create",
  task: {
    id: "t",
    rootTaskId: "t",
    title: "original",
    acceptance: "",
    status: "pending",
    dependencies: [],
    acceptanceMet: false,
    createdAt: 0,
    updatedAt: 0,
    nextGeneration: 0,
  },
});
const input = (facts: InternalFact[] = []): AppendInput => ({
  command: "test",
  recordedAt: 0,
  facts,
  events: [],
});
function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-append-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function rows(path: string, sql: string): unknown[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}
function snapshot(path: string): unknown {
  return ["meta", "journal", "bus_events", "tasks", "signals", "agents"].map((table) =>
    rows(path, `SELECT * FROM ${table}`),
  );
}

describe("TaskStore atomic append", () => {
  it("commits independent journal/event sequences and continues after reopening", () =>
    fixture((store, path) => {
      expect(store.append(input())).toBeUndefined();
      expect(store.append(input([create()]))).toMatchObject({
        journalSeq: 1,
        lastBusSeq: 0,
        events: [],
      });
      const events: AppendInput["events"] = [
        { kind: "task/created", emittedAt: 0, taskId: "t" },
        { kind: "signal/rejected", emittedAt: 0, amount: -0.5 },
      ];
      expect(store.append({ ...input(), events })).toMatchObject({
        journalSeq: 2,
        lastBusSeq: 2,
        projections: [],
        events: [
          { ...events[0], seq: 1 },
          { ...events[1], seq: 2 },
        ],
      });
      store.close();
      const reopened = new TaskStore(path);
      try {
        expect(
          reopened.append({
            ...input([{ kind: "task.patch", id: "t", set: { title: "next" } }]),
            events: events.slice(0, 1),
          }),
        ).toMatchObject({ journalSeq: 3, lastBusSeq: 3 });
        expect(reopened.getProjection("task", "t")).toMatchObject({ value: { title: "next" } });
        expect(reopened.getProjection("signal", "missing")).toBeUndefined();
        expect(rows(path, "SELECT seq, journalSeq FROM bus_events")).toEqual([
          { seq: 1, journalSeq: 2 },
          { seq: 2, journalSeq: 2 },
          { seq: 3, journalSeq: 3 },
        ]);
      } finally {
        reopened.close();
      }
      expect(() => store.append(input())).toThrow(/closed/i);
      expect(() => store.getProjection("task", "t")).toThrow(/closed/i);
    }));

  it("commits all record kinds, clears optional fields and retains the first terminal time", () =>
    fixture((store, path) => {
      const facts: InternalFact[] = [
        create(),
        { kind: "task.patch", id: "t", set: { status: "failed", failure: "reason" } },
        {
          kind: "signal.add",
          signal: {
            id: "t",
            type: "alarm",
            taskId: "t",
            depositor: "ant",
            amount: 1,
            depositedAt: 0,
            expiresAt: 5,
          },
        },
        { kind: "signal.resolve", id: "t", resolved: { by: "ant", at: 2 } },
        {
          kind: "agent.register",
          agent: { id: "t", caste: "worker", status: "busy", currentTaskId: "t", heartbeatAt: 0 },
        },
        { kind: "agent.patch", id: "t", set: { status: "idle" }, clear: ["currentTaskId"] },
      ];
      const receipt = store.append({ ...input(facts), recordedAt: 7 });
      expect(receipt?.projections).toHaveLength(3);
      expect(store.getProjection("task", "t")).toMatchObject({
        terminalRecordedAt: 7,
        value: { failure: "reason" },
      });
      expect(store.getProjection("signal", "t")).toMatchObject({
        value: { resolved: { by: "ant", at: 2 } },
      });
      expect(store.getProjection("agent", "t")?.value).not.toHaveProperty("currentTaskId");
      store.append(
        input([
          { kind: "task.create", task: { ...create().task, id: "other", rootTaskId: "other" } },
        ]),
      );
      const before = rows(path, "SELECT id, rowid FROM tasks ORDER BY rowid");
      store.append({
        ...input([{ kind: "task.patch", id: "t", set: { updatedAt: 20 }, clear: ["failure"] }]),
        recordedAt: 20,
      });
      expect(store.getProjection("task", "t")?.value).not.toHaveProperty("failure");
      expect(store.getProjection("task", "t")).toMatchObject({ terminalRecordedAt: 7 });
      expect(rows(path, "SELECT id, rowid FROM tasks ORDER BY rowid")).toEqual(before);
    }));

  it.each<InternalFact>([create(), { kind: "task.patch", id: "absent", set: {} }])(
    "rolls back a late invalid fact without advancing either sequence %#",
    (last) =>
      fixture((store, path) => {
        store.append(input([create()]));
        const before = snapshot(path);
        expect(() =>
          store.append({
            ...input([{ kind: "task.patch", id: "t", set: { title: "lost" } }, last]),
            events: [{ kind: "task/created", emittedAt: 0 }],
          }),
        ).toThrow(expect.objectContaining({ cause: expect.any(Error) }));
        expect(snapshot(path)).toEqual(before);
        expect(
          store.append({ ...input(), events: [{ kind: "task/created", emittedAt: 0 }] }),
        ).toMatchObject({ journalSeq: 2, lastBusSeq: 1 });
      }),
  );

  it.each([
    { command: "" },
    { command: undefined },
    { recordedAt: -1 },
    { recordedAt: Infinity },
    { extra: true },
    { facts: [{ kind: "future" }] },
    { facts: [{ kind: "task.patch", id: "t", set: { title: undefined } }] },
    { events: [{ kind: "task/created", emittedAt: 0, seq: 1 }] },
    { events: [{ kind: "signal/rejected", emittedAt: 0, amount: NaN }] },
  ])("rejects invalid input before attempting a locked write %#", (invalid) =>
    fixture((store, path) => {
      const before = snapshot(path);
      const blocker = new DatabaseSync(path);
      try {
        blocker.exec("BEGIN IMMEDIATE");
        expect(() => store.append({ ...input([create()]), ...invalid } as AppendInput)).toThrow(
          expect.objectContaining({ name: "ZodError" }),
        );
      } finally {
        blocker.exec("ROLLBACK");
        blocker.close();
      }
      expect(snapshot(path)).toEqual(before);
    }),
  );

  it("stores only a lease patch in the journal while retaining large evidence", () =>
    fixture((store, path) => {
      store.append(
        input([
          create(),
          { kind: "task.patch", id: "t", set: { acceptanceEvidence: "x".repeat(8192) } },
        ]),
      );
      store.append(
        input([
          {
            kind: "task.patch",
            id: "t",
            set: { lease: { agentId: "ant", generation: 1, expiresAt: 12 }, updatedAt: 2 },
          },
        ]),
      );
      expect(rows(path, "SELECT length(facts)<512 AS small FROM journal WHERE seq=2")).toEqual([
        { small: 1 },
      ]);
      const stored = store.getProjection("task", "t");
      expect(stored?.kind === "task" && stored.value.acceptanceEvidence).toHaveLength(8192);
    }));

  it.each(["lastJournalSeq", "lastBusSeq"])(
    "refuses exhausted %s without partial writes",
    (watermark) =>
      fixture((store, path) => {
        const writer = new DatabaseSync(path);
        try {
          writer.exec(`UPDATE meta SET ${watermark}=9007199254740991`);
        } finally {
          writer.close();
        }
        const before = snapshot(path);
        expect(() =>
          store.append({ ...input([create()]), events: [{ kind: "task/created", emittedAt: 0 }] }),
        ).toThrow(
          expect.objectContaining({
            cause: expect.objectContaining({ message: expect.stringContaining("exhausted") }),
          }),
        );
        expect(snapshot(path)).toEqual(before);
      }),
  );

  it("preserves the write-lock error and remains usable after BEGIN fails", () =>
    fixture((store, path) => {
      const blocker = new DatabaseSync(path);
      try {
        blocker.exec("BEGIN IMMEDIATE");
        expect(() => store.append(input([create()]))).toThrow(
          expect.objectContaining({
            cause: expect.objectContaining({ message: expect.stringContaining("locked") }),
          }),
        );
      } finally {
        blocker.exec("ROLLBACK");
        blocker.close();
      }
      expect(store.append(input([create()]))).toMatchObject({ journalSeq: 1, lastBusSeq: 0 });
    }));

  it("detaches input, receipt and subsequent reads from persisted records", () =>
    fixture((store, path) => {
      const source = input([create()]);
      source.events = [{ kind: "task/created", emittedAt: 0, taskId: "t" }];
      const receipt = store.append(source);
      expect(receipt).toBeDefined();
      const fact = source.facts[0];
      if (fact?.kind === "task.create") fact.task.dependencies.push("caller");
      const output = receipt?.projections[0];
      if (output?.kind === "task") output.value.dependencies.push("receipt");
      if (receipt?.events[0]) Reflect.set(receipt.events[0], "taskId", "changed");
      if (source.events[0]) Reflect.set(source.events[0], "taskId", "caller");
      const read = store.getProjection("task", "t");
      if (read?.kind === "task") read.value.dependencies.push("read");
      expect(store.getProjection("task", "t")).toMatchObject({ value: { dependencies: [] } });
      expect(rows(path, "SELECT json_extract(payload, '$.taskId') AS id FROM bus_events")).toEqual([
        { id: "t" },
      ]);
    }));
});
