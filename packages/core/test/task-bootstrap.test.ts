import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../src/bus/clock.js";
import { BusEvents } from "../src/bus/events.js";
import type { InternalFact } from "../src/bus/journal.js";
import { preparePersistentBus } from "../src/bus/task-bootstrap.js";
import { TaskStore } from "../src/bus/task-store.js";
import type { TaskStatus } from "../src/bus/task.js";

const create = (
  id = "root",
  status: TaskStatus = "running",
): Extract<InternalFact, { kind: "task.create" }> => ({
  kind: "task.create",
  task: {
    id,
    rootTaskId: id === "child" ? "root" : id,
    title: id,
    acceptance: "验收",
    status,
    dependencies: id === "root" ? ["child"] : [],
    acceptanceMet: true,
    acceptanceEvidence: "保留证据",
    createdAt: 1,
    updatedAt: 4,
    nextGeneration: 9,
    lease: { agentId: "ant", generation: 8, expiresAt: 999 },
    ...(id === "child" ? { parentTaskId: "root" } : {}),
  },
});
function fixture(run: (store: TaskStore, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-bootstrap-")), "tasks.sqlite");
  const store = new TaskStore(path);
  try {
    run(store, path);
  } finally {
    store.close();
  }
}
function reopened(path: string, run: (store: TaskStore) => void): void {
  const store = new TaskStore(path);
  try {
    run(store);
  } finally {
    store.close();
  }
}
function seed(store: TaskStore): void {
  store.append({
    command: "initial",
    recordedAt: 10,
    facts: [
      create(),
      create("child", "pending"),
      create("done", "completed"),
      {
        kind: "signal.add",
        signal: {
          id: "root",
          taskId: "root",
          type: "alarm",
          amount: 1,
          depositor: "ant",
          depositedAt: 5,
          expiresAt: 20,
          resolved: { by: "reviewer", at: 8 },
        },
      },
      {
        kind: "agent.register",
        agent: {
          id: "root",
          caste: "worker",
          status: "busy",
          currentTaskId: "child",
          heartbeatAt: 5,
        },
      },
    ],
    events: [{ kind: "task/created", emittedAt: 1, taskId: "root" }],
  });
}

describe("persistent bus preparation", () => {
  it("verifies once, samples the clock once, and claims even an empty store", () =>
    fixture((store) => {
      const clock = { now: vi.fn(() => 100) };
      const journal = vi.spyOn(store, "readJournal");
      const append = vi.spyOn(store, "append");
      expect(preparePersistentBus(store, clock, 3)).toEqual({
        projections: [],
        seed: { lastSeq: 0, events: [] },
        recoveredUnstartedChildIds: [],
      });
      expect(journal.mock.calls).toEqual([[1, 128]]);
      expect(clock.now).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
      expect(() => preparePersistentBus(store, clock, 3)).toThrow(/claimed/i);
      expect(clock.now).toHaveBeenCalledTimes(1);
      expect(store.watermarks).toEqual({ lastJournalSeq: 0, lastBusSeq: 0 });
    }));

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects capacity %s before claiming",
    (capacity) =>
      fixture((store) => {
        const clock = { now: vi.fn(() => 100) };
        expect(() => preparePersistentBus(store, clock, capacity)).toThrow(/capacity/i);
        expect(clock.now).not.toHaveBeenCalled();
        expect(preparePersistentBus(store, clock, 1).seed.lastSeq).toBe(0);
      }),
  );

  it("commits interruption under original identities and is idempotent across two reopens", () =>
    fixture((store, path) => {
      seed(store);
      store.close();
      reopened(path, (first) => {
        const prepared = preparePersistentBus(first, new FakeClock(100), 3);
        expect(prepared.projections.map((row) => [row.kind, row.value.id])).toEqual([
          ["task", "root"],
          ["task", "child"],
          ["task", "done"],
          ["signal", "root"],
          ["agent", "root"],
        ]);
        expect(prepared.projections).toEqual([
          first.getProjection("task", "root"),
          first.getProjection("task", "child"),
          first.getProjection("task", "done"),
          first.getProjection("signal", "root"),
          first.getProjection("agent", "root"),
        ]);
        expect(prepared.projections[0]).toMatchObject({
          terminalRecordedAt: 100,
          value: {
            id: "root",
            rootTaskId: "root",
            status: "failed",
            failure: "进程中断，结果待核查",
            dependencies: ["child"],
            nextGeneration: 9,
            acceptanceEvidence: "保留证据",
          },
        });
        expect(prepared.projections[1]).toMatchObject({
          value: { parentTaskId: "root", rootTaskId: "root", status: "failed" },
        });
        expect(prepared.projections[2]).toMatchObject({
          terminalRecordedAt: 10,
          value: { status: "completed", updatedAt: 4 },
        });
        expect(prepared.projections[3]).toMatchObject({
          value: { resolved: { by: "reviewer", at: 8 } },
        });
        expect(prepared.projections[4]).toEqual({
          kind: "agent",
          value: {
            id: "root",
            caste: "worker",
            status: "stopped",
            heartbeatAt: 100,
          },
        });
        for (const row of prepared.projections) expect(row.value).not.toHaveProperty("lease");
        expect(prepared.seed.events.map((event) => event.seq)).toEqual([2, 3, 4]);
        expect(new BusEvents(3, prepared.seed).lastSeq()).toBe(4);
        expect(first.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 4 });
        const root = prepared.projections[0];
        if (root?.kind === "task") root.value.dependencies.push("caller");
        expect(first.getProjection("task", "root")).toHaveProperty("value.dependencies", ["child"]);
      });
      reopened(path, (second) => {
        const append = vi.spyOn(second, "append");
        const prepared = preparePersistentBus(second, new FakeClock(200), 3);
        expect(append).not.toHaveBeenCalled();
        expect(second.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 4 });
        expect(prepared.projections[0]).toHaveProperty("terminalRecordedAt", 100);
        expect(prepared.projections[2]).toHaveProperty("terminalRecordedAt", 10);
        expect(prepared.projections[4]).toHaveProperty("value.heartbeatAt", 100);
      });
    }));

  it("commits a facts-only stale terminal lease cleanup without generating an event", () =>
    fixture((store) => {
      store.append({
        command: "terminal",
        recordedAt: 10,
        facts: [create("root", "failed")],
        events: [],
      });
      const prepared = preparePersistentBus(store, new FakeClock(100), 1);
      expect(store.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 0 });
      expect(prepared.seed).toEqual({ lastSeq: 0, events: [] });
      expect(prepared.projections[0]).toMatchObject({
        terminalRecordedAt: 10,
        value: { status: "failed", updatedAt: 4 },
      });
      expect(prepared.projections[0]?.value).not.toHaveProperty("lease");
    }));

  it("loads only a bounded event tail in pages of at most 1024", () =>
    fixture((store, path) => {
      store.append({
        command: "audit",
        recordedAt: 1,
        facts: [],
        events: Array.from({ length: 1035 }, () => ({
          kind: "signal/rejected" as const,
          emittedAt: 1,
        })),
      });
      const read = vi.spyOn(store, "readEvents");
      const prepared = preparePersistentBus(store, new FakeClock(100), 1025);
      expect(read.mock.calls.filter(([, limit]) => limit !== 128)).toEqual([
        [11, 1024],
        [1035, 1],
      ]);
      expect(prepared.seed.events.map((event) => event.seq)).toEqual(
        Array.from({ length: 1025 }, (_, i) => i + 11),
      );
      expect(new BusEvents(1025, prepared.seed).lastSeq()).toBe(1035);
      store.close();
      reopened(path, (next) =>
        expect(preparePersistentBus(next, new FakeClock(200), 2000).seed.events).toHaveLength(1035),
      );
    }));

  it("does not repair corrupt projections or release the claim after verification fails", () =>
    fixture((store, path) => {
      seed(store);
      const db = new DatabaseSync(path);
      try {
        db.exec(
          "UPDATE tasks SET payload=json_set(payload, '$.title', 'corrupted') WHERE id='root'",
        );
      } finally {
        db.close();
      }
      const before = createHash("sha256").update(readFileSync(path)).digest("hex");
      const clock = { now: vi.fn(() => 100) };
      expect(() => preparePersistentBus(store, clock, 3)).toThrow(/mismatch/i);
      expect(clock.now).not.toHaveBeenCalled();
      expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(before);
      expect(() => preparePersistentBus(store, clock, 3)).toThrow(/claimed/i);
      expect(store.watermarks.lastJournalSeq).toBe(1);
    }));

  it("leaves a failed recovery append open for caller disposal, and forbids reuse", () =>
    fixture((store, path) => {
      seed(store);
      const failure = new Error("injected append boundary failure");
      const append = vi.spyOn(store, "append").mockImplementation(() => {
        throw failure;
      });
      expect(() => preparePersistentBus(store, new FakeClock(100), 3)).toThrow(failure);
      append.mockRestore();
      expect(store.watermarks.lastJournalSeq).toBe(1);
      expect(store.getProjection("task", "root")).toHaveProperty("value.status", "running");
      expect(() => preparePersistentBus(store, new FakeClock(100), 3)).toThrow(/claimed/i);
      store.close();
      reopened(path, (next) =>
        expect(preparePersistentBus(next, new FakeClock(101), 3).projections[0]).toHaveProperty(
          "value.status",
          "failed",
        ),
      );
    }));

  it("does not undo or replay a committed recovery when the later event read fails", () =>
    fixture((store, path) => {
      seed(store);
      const read = store.readEvents.bind(store);
      const failure = new Error("injected tail read failure");
      const observed = vi.spyOn(store, "readEvents").mockImplementation((from, limit) => {
        if (limit !== 128) throw failure;
        return read(from, limit);
      });
      expect(() => preparePersistentBus(store, new FakeClock(100), 3)).toThrow(failure);
      observed.mockRestore();
      expect(store.watermarks).toEqual({ lastJournalSeq: 2, lastBusSeq: 4 });
      expect(store.getProjection("task", "root")).toHaveProperty("value.status", "failed");
      expect(() => preparePersistentBus(store, new FakeClock(200), 3)).toThrow(/claimed/i);
      store.close();
      reopened(path, (next) => {
        expect(preparePersistentBus(next, new FakeClock(200), 3).seed.lastSeq).toBe(4);
        expect(next.watermarks.lastJournalSeq).toBe(2);
      });
    }));

  it("rejects invalid clock output after claiming and rejects a closed store before ownership", () =>
    fixture((store) => {
      expect(() => preparePersistentBus(store, new FakeClock(NaN), 3)).toThrow(/time/i);
      expect(() => preparePersistentBus(store, new FakeClock(100), 3)).toThrow(/claimed/i);
      store.close();
      expect(() => preparePersistentBus(store, new FakeClock(100), 3)).toThrow(/closed/i);
    }));
});
