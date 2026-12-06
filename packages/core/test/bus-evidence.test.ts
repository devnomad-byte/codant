import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { parseFactBatch } from "../src/bus/journal.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";

const stores: TaskStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function open(path: string): TaskStore {
  const store = new TaskStore(path);
  stores.push(store);
  return store;
}
function fixture() {
  const path = join(mkdtempSync(join(tmpdir(), "codant-evidence-")), "tasks.sqlite");
  const store = open(path),
    clock = new FakeClock(100);
  return { path, store, clock, bus: new PheromoneBus(clock, { store }) };
} // Retain dedicated fixtures; no process execution or deletion.
const raw = (taskId: string, text: string, observedGeneration = 0) => ({
  kind: "task.evidence" as const,
  version: 1 as const,
  taskId,
  source: "appendEvidence" as const,
  observedGeneration,
  text,
});

it("keeps the latest failed report visible and both full inputs in actual SQLite", () => {
  const { bus, store } = fixture(),
    task = bus.submit({ title: "evidence" });
  const original = "x".repeat(8_000),
    latest = "LATEST-CHECK-FAILED";
  bus.appendEvidence(task.id, original);
  bus.appendEvidence(task.id, latest);
  const preview = bus.taskGet(task.id).task.acceptanceEvidence;
  expect(preview).toContain(latest);
  expect(preview).toContain("preview truncated");
  expect(preview?.length).toBeLessThanOrEqual(8_000);
  expect(bus.evidence(task.id).data.map((entry) => entry.text)).toEqual([original, latest]);
  for (const entry of bus.evidence(task.id).data)
    expect(entry).toMatchObject({ version: 1, complete: true, observedGeneration: 0 });
  expect(store.readJournal(3, 1)[0]?.facts).toContainEqual(raw(task.id, latest));
  expect(bus.taskGet(task.id).task.acceptanceMet).toBe(false);
  expect(bus.lastSeq()).toBe(1);
});

it("preserves long Unicode input while clipping only its marked preview", () => {
  const { bus } = fixture(),
    task = bus.submit({ title: "unicode" });
  const text = "LATEST-FAILED:" + "\u4e2d\ud83d\ude00".repeat(4_000) + ":END";
  bus.appendEvidence(task.id, text);
  const preview = bus.taskGet(task.id).task.acceptanceEvidence ?? "";
  expect(preview.startsWith("LATEST-FAILED:")).toBe(true);
  expect(preview.endsWith(":END")).toBe(true);
  expect(preview).toContain("preview truncated");
  expect(preview.length).toBeLessThanOrEqual(8_000);
  expect(Buffer.from(preview, "utf8").toString("utf8")).toBe(preview);
  expect(bus.evidence(task.id).data[0]?.text).toBe(text);
});

it("appends against the durable peer task and its observed generation", () => {
  const { bus, store } = fixture(),
    task = bus.submit({ title: "warm" });
  store.append({
    command: "peer",
    recordedAt: 100,
    events: [],
    facts: [
      {
        kind: "task.patch",
        id: task.id,
        set: { acceptanceEvidence: "durable peer", nextGeneration: 7 },
      },
    ],
  });
  bus.appendEvidence(task.id, "mine");
  expect(store.getProjection("task", task.id)).toHaveProperty(
    "value.acceptanceEvidence",
    "durable peer\nmine",
  );
  expect(bus.evidence(task.id).data[0]?.observedGeneration).toBe(7);
});

it("pages within a batch at a fixed task-bound watermark without returning its preview", () => {
  const { bus, store } = fixture(),
    task = bus.submit({ title: "paged" });
  const other = bus.submit({ title: "other" });
  bus.appendEvidence(other.id, "not this task");
  store.append({
    command: "task.appendEvidence",
    recordedAt: 100,
    events: [],
    facts: [
      raw(task.id, "one"),
      raw(task.id, "two"),
      { kind: "task.patch", id: task.id, set: { acceptanceEvidence: "preview only" } },
    ],
  });
  const first = bus.evidence(task.id, undefined, 1);
  expect(first.data.map((entry) => entry.text)).toEqual(["one"]);
  expect(first.nextCursor).toBeDefined();
  bus.appendEvidence(task.id, "after snapshot");
  const second = bus.evidence(task.id, first.nextCursor, 1);
  expect(second.data.map((entry) => entry.text)).toEqual(["two"]);
  expect(second.nextCursor).toBeUndefined();
  expect(() => bus.evidence("")).toThrow(BusError);
  expect(() => bus.evidence(other.id, first.nextCursor)).toThrow(BusError);
  for (const limit of [0, 101, NaN])
    expect(() => bus.evidence(task.id, undefined, limit)).toThrow(BusError);
  const all = bus.evidence(task.id);
  expect(all.data.map((entry) => entry.text)).toEqual(["one", "two", "after snapshot"]);
  if (!all.data[0]) throw new Error("Expected evidence");
  all.data[0].text = "caller mutation";
  expect(bus.evidence(task.id).data[0]?.text).toBe("one");
});

it("reads old snapshots honestly, preserves original journal bytes, and retains cold new records", () => {
  const { bus, store, path, clock } = fixture(),
    task = bus.submit({ title: "legacy" });
  store.append({
    command: "task.appendEvidence",
    recordedAt: 100,
    events: [],
    facts: [
      {
        kind: "task.patch",
        id: task.id,
        set: { acceptanceEvidence: "legacy snapshot" },
      },
    ],
  });
  const native = new DatabaseSync(path);
  const before = native.prepare("SELECT facts FROM journal WHERE seq=2").get()?.facts;
  native.close();
  store.close();
  const reopened = open(path),
    restored = new PheromoneBus(clock, { store: reopened });
  expect(restored.evidence(task.id).data).toMatchObject([
    { version: 0, source: "legacySnapshot", complete: false, text: "legacy snapshot" },
  ]);
  restored.appendEvidence(task.id, "complete new input");
  expect(restored.taskGet(task.id).task.status).toBe("failed");
  clock.advance(600);
  restored.sweep();
  expect(restored.state().tasks).toEqual([]);
  reopened.close();
  const finalStore = open(path),
    finalBus = new PheromoneBus(clock, { store: finalStore });
  expect(finalBus.evidence(task.id).data.map((entry) => entry.text)).toEqual([
    "legacy snapshot",
    "complete new input",
  ]);
  const verify = new DatabaseSync(path);
  expect(verify.prepare("SELECT facts FROM journal WHERE seq=2").get()?.facts).toBe(before);
  verify.close();
});

it("rolls back the original input and preview together on a late native SQL failure", () => {
  const { bus, store, path } = fixture(),
    task = bus.submit({ title: "rollback" });
  const before = store.getProjection("task", task.id),
    watermarks = store.watermarks;
  const native = new DatabaseSync(path);
  native.exec(
    "CREATE TRIGGER evidence_fault BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='task.appendEvidence') BEGIN SELECT RAISE(ABORT, 'evidence fault'); END;",
  );
  native.close();
  let failure: unknown;
  try {
    bus.appendEvidence(task.id, "must roll back");
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(BusStorageError);
  expect(failure).toMatchObject({ cause: { cause: { message: "evidence fault" } } });
  expect(store.watermarks).toEqual(watermarks);
  expect(store.getProjection("task", task.id)).toEqual(before);
  expect(store.readJournal(watermarks.lastJournalSeq + 1, 1)).toEqual([]);
  expect(() => bus.lastSeq()).toThrow(failure as BusStorageError);
});

it("strictly validates raw facts, target/generation and UTF-8 size without partial updates", () => {
  const { bus, store } = fixture(),
    task = bus.submit({ title: "validation" });
  const fact = raw(task.id, "input");
  for (const invalid of [
    { ...fact, version: 2 },
    { ...fact, extra: true },
    { ...fact, source: undefined },
    { ...fact, observedGeneration: -1 },
  ]) {
    expect(() => parseFactBatch({ schemaVersion: 1, facts: [invalid] })).toThrow();
  }
  const before = store.watermarks;
  for (const invalid of [raw("missing", "input"), raw(task.id, "input", 1)]) {
    expect(() =>
      store.append({ command: "invalid", recordedAt: 100, events: [], facts: [invalid] }),
    ).toThrow();
    expect(store.watermarks).toEqual(before);
  }
  expect(() => bus.appendEvidence(task.id, "\u4e2d".repeat(175_000))).toThrow(BusError);
  expect(store.watermarks).toEqual(before);
  expect(bus.taskGet(task.id).task.acceptanceEvidence).toBeUndefined();
  bus.appendEvidence(task.id, "following input");
  expect(bus.evidence(task.id).data[0]?.text).toBe("following input");
});

it("enforces a bounded in-memory original budget and releases it with task cache eviction", () => {
  const clock = new FakeClock(100),
    bus = new PheromoneBus(clock);
  const task = bus.submit({ title: "memory budget" }),
    text = "x".repeat(512 * 1024);
  for (let index = 0; index < 31; index++) bus.appendEvidence(task.id, text);
  const before = bus.taskGet(task.id);
  expect(() => bus.appendEvidence(task.id, text)).toThrow(BusError);
  expect(bus.taskGet(task.id)).toEqual(before);
  expect(bus.evidence(task.id, undefined, 100).data).toHaveLength(31);
  const invalidCursor = { taskId: task.id, throughSeq: 31, journalSeq: 1, factIndex: 999 };
  expect(() => bus.evidence(task.id, invalidCursor)).toThrow(BusError);
  bus.cancel(task.id);
  clock.advance(600);
  bus.sweep();
  expect(() => bus.evidence(task.id)).toThrow(BusError);
  const next = bus.submit({ title: "budget released" });
  bus.appendEvidence(next.id, text);
  expect(bus.evidence(next.id).data[0]?.text).toBe(text);
});
