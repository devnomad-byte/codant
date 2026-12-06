import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { TaskStore } from "../src/bus/task-store.js";

function fixture(
  run: (bus: PheromoneBus, store: TaskStore, clock: FakeClock, path: string) => void,
): void {
  const path = join(mkdtempSync(join(tmpdir(), "codant-expiry-authority-")), "tasks.sqlite"),
    store = new TaskStore(path);
  const clock = new FakeClock(100);
  try {
    run(new PheromoneBus(clock, { store }), store, clock, path);
  } finally {
    store.close();
  } // Retain the dedicated fixture.
}

it.each(["peer", "completed"] as const)(
  "does not expire a warm old lease over durable %s authority",
  (winner) =>
    fixture((bus, store, clock) => {
      const task = bus.submit({ title: "warm expiry" });
      const old = bus.claim(task.id, "old");
      const peer = { agentId: "peer", generation: old.generation + 1, expiresAt: 5000 };
      store.append({
        command: "durable winner",
        recordedAt: clock.now(),
        facts: [
          winner === "peer"
            ? {
                kind: "task.patch",
                id: task.id,
                set: { lease: peer, nextGeneration: peer.generation },
              }
            : { kind: "task.patch", id: task.id, set: { status: "completed" }, clear: ["lease"] },
        ],
        events: [],
      });
      const before = store.getProjection("task", task.id),
        watermark = store.watermarks,
        listener = vi.fn();
      bus.subscribe(undefined, listener);
      clock.advance(121);
      bus.sweep();
      expect(store.getProjection("task", task.id)).toEqual(before);
      expect(store.watermarks).toEqual(watermark);
      expect(listener).not.toHaveBeenCalled();
    }),
);

it("keeps no-lease and unexpired refreshes journal-free with the original clock calls", () =>
  fixture((bus, store, clock) => {
    const task = bus.submit({ title: "no-op expiry" }),
      now = vi.spyOn(clock, "now");
    const pendingWatermark = store.watermarks;
    bus.sweep();
    expect(now).toHaveBeenCalledTimes(1);
    expect(store.watermarks).toEqual(pendingWatermark);
    bus.claim(task.id, "worker");
    const leasedWatermark = store.watermarks;
    now.mockClear();
    bus.sweep();
    expect(now).toHaveBeenCalledTimes(2);
    expect(store.watermarks).toEqual(leasedWatermark);
    now.mockRestore();
  }));

it("rolls back a late expiry fault and preserves the first storage cause", () =>
  fixture((bus, store, clock, path) => {
    const task = bus.submit({ title: "expiry fault" });
    bus.claim(task.id, "old");
    const before = store.getProjection("task", task.id),
      watermark = store.watermarks,
      listener = vi.fn();
    bus.subscribe(undefined, listener);
    const native = new DatabaseSync(path);
    try {
      native.exec(
        "CREATE TRIGGER fail_expiry BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='lease.expire') BEGIN SELECT RAISE(ABORT, 'expiry fault'); END;",
      );
    } finally {
      native.close();
    }
    clock.advance(121);
    let failure: unknown;
    try {
      bus.sweep();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    expect(store.getProjection("task", task.id)).toEqual(before);
    expect(store.watermarks).toEqual(watermark);
    expect(listener).not.toHaveBeenCalled();
    expect(() => bus.executionSnapshot(task.id)).toThrow(failure as BusStorageError);
  }));
