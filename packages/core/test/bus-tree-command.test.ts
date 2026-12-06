import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { Clock } from "../src/bus/clock.js";
import { CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

function prepare(clock: Clock = new FakeClock(100)) {
  const bus = new PheromoneBus(clock);
  const root = bus.submit({ title: "root" });
  bus.claim(root.id, "worker");
  return { bus, root };
}

describe("DDD04 B2d1 staged tree commands", () => {
  it("installs all children and dependencies before the first event and isolates returned cards", () => {
    const { bus, root } = prepare();
    let first: ReturnType<PheromoneBus["state"]> | undefined;
    let replay: BusEvent[] = [];
    const events: BusEvent[] = [];
    bus.subscribe(undefined, (event) => {
      events.push(event);
      if (event.kind !== "task/created" || first) return;
      first = bus.state(root.id);
      replay = bus.subscribe(event.seq, () => undefined).replay;
      bus.cancel(root.id, "observer cancellation");
    });
    const children = bus.decompose(root.id, "worker", 1, [{ title: "one" }, { title: "two" }]);
    expect(first?.tasks).toHaveLength(3);
    expect(first?.tasks.find((task) => task.id === root.id)?.dependencies).toEqual(
      children.map((child) => child.id),
    );
    expect(replay.map((event) => event.taskId)).toEqual(children.map((child) => child.id));
    expect(events.map((event) => event.kind)).toEqual([
      "task/created",
      "task/created",
      "task/cancelled",
      "task/cancelled",
      "task/cancelled",
    ]);
    expect(children.map((child) => child.status)).toEqual(["pending", "pending"]);
    expect(children.every((child) => child.acceptance === "Complete part of: root")).toBe(true);
    expect(bus.state(root.id).tasks.every((task) => task.status === "cancelled")).toBe(true);
  });

  it("rejects a malformed later child without installing earlier children or indices", () => {
    const { bus, root } = prepare();
    const before = bus.state(root.id);
    expect(() =>
      bus.decompose(root.id, "worker", 1, [{ title: "valid" }, { title: 12 as unknown as string }]),
    ).toThrow();
    expect(bus.state(root.id)).toEqual(before);
    const children = bus.decompose(root.id, "worker", 1, [
      { title: "replacement", acceptance: "proof" },
    ]);
    expect(bus.taskGet(root.id).task.dependencies).toEqual(children.map((child) => child.id));
    bus.cancel(root.id);
    expect(bus.state(root.id).tasks).toHaveLength(2);
    expect(children[0]?.acceptance).toBe("proof");
  });

  it.each([0, 1, 2, 3, 4, 5])(
    "does not partly decompose when clock sample %i is invalid",
    (badSample) => {
      let calls = 0;
      let failing = false;
      const { bus, root } = prepare({ now: () => (failing && calls++ === badSample ? -1 : 100) });
      const before = bus.state(root.id);
      failing = true;
      expect(() =>
        bus.decompose(root.id, "worker", 1, [{ title: "one" }, { title: "two" }]),
      ).toThrow();
      failing = false;
      expect(bus.state(root.id)).toEqual(before);
    },
  );

  it("preserves decomposition sampling and commits an empty child list as a facts-only parent update", () => {
    let seconds = 100;
    let ticking = false;
    const { bus, root } = prepare({ now: () => (ticking ? seconds++ : seconds) });
    seconds = 200;
    ticking = true;
    const children = bus.decompose(root.id, "worker", 1, [{ title: "one" }, { title: "two" }]);
    expect(seconds).toBe(206);
    ticking = false;
    expect(children.map((child) => child.createdAt)).toEqual([201, 203]);
    expect(bus.taskGet(root.id).task.updatedAt).toBe(205);
    expect(bus.subscribe(4, () => undefined).replay.map((event) => event.emittedAt)).toEqual([
      202, 204,
    ]);
    const prepared = vi.spyOn(CommandDraft.prototype, "finalize");
    const seq = bus.lastSeq();
    try {
      ticking = true;
      expect(bus.decompose(root.id, "worker", 1, [])).toEqual([]);
      expect(seconds).toBe(208);
      ticking = false;
      expect(bus.lastSeq()).toBe(seq);
      expect(prepared).toHaveBeenCalledTimes(1);
      expect(prepared.mock.results[0]?.value.input).toMatchObject({
        command: "task.decompose",
        recordedAt: 207,
        events: [],
        facts: [
          {
            kind: "task.patch",
            id: root.id,
            set: { dependencies: children.map((child) => child.id), updatedAt: 207 },
          },
        ],
      });
      expect(bus.taskGet(root.id).task.updatedAt).toBe(207);
    } finally {
      prepared.mockRestore();
    }
  });

  it("short-circuits decomposition lease checks for a wrong holder or generation", () => {
    let calls = 0;
    const { bus, root } = prepare({
      now: () => {
        calls++;
        return 100;
      },
    });
    const before = calls;
    expect(() => bus.decompose(root.id, "other", 1, [])).toThrow(/does not hold/);
    expect(() => bus.decompose(root.id, "worker", 2, [])).toThrow(/does not hold/);
    expect(calls).toBe(before);
  });

  it.each([0, 1, 2, 3, 4, 5])(
    "does not partly cancel a tree when clock sample %i is invalid",
    (badSample) => {
      let calls = 0;
      let failing = false;
      const { bus, root } = prepare({ now: () => (failing && calls++ === badSample ? -1 : 100) });
      bus.decompose(root.id, "worker", 1, [{ title: "child" }]);
      const before = bus.state(root.id);
      failing = true;
      expect(() => bus.cancel(root.id)).toThrow();
      failing = false;
      expect(bus.state(root.id)).toEqual(before);
    },
  );

  it("installs the entire cancelled subtree before notification and preserves terminal descendants", () => {
    const { bus, root } = prepare();
    const [branch, completed] = bus.decompose(root.id, "worker", 1, [
      { title: "branch" },
      { title: "done" },
    ]);
    if (!branch || !completed) throw new Error("Expected children");
    bus.claim(branch.id, "branch-worker");
    const [leaf] = bus.decompose(branch.id, "branch-worker", 1, [{ title: "leaf" }]);
    if (!leaf) throw new Error("Expected leaf");
    bus.claim(completed.id, "finisher");
    bus.setAcceptance(completed.id, "finisher", 1, "finished proof");
    bus.release(completed.id, "finisher", 1);
    const doneBefore = bus.taskGet(completed.id);
    let first: ReturnType<PheromoneBus["state"]> | undefined;
    let leased: string[] | undefined;
    let replay: BusEvent[] = [];
    bus.subscribe(undefined, (event) => {
      if (first || event.kind !== "task/cancelled") return;
      first = bus.state(leaf.id);
      leased = first.tasks
        .filter((task) => bus.taskGet(task.id).lease !== undefined)
        .map((task) => task.id);
      replay = bus.subscribe(event.seq, () => undefined).replay;
    });
    bus.cancel(root.id, "stop tree");
    expect(
      first?.tasks.filter((task) => task.status === "cancelled").map((task) => task.id),
    ).toEqual([root.id, branch.id, leaf.id]);
    expect(leased).toEqual([]);
    expect(replay.map((event) => event.taskId)).toEqual([root.id, branch.id, leaf.id]);
    expect(replay.map((event) => event.message)).toEqual(["stop tree", undefined, undefined]);
    expect(bus.taskGet(completed.id)).toEqual(doneBefore);
    const seq = bus.lastSeq();
    expect(() => bus.cancel(completed.id)).toThrow(/already completed/);
    expect(bus.lastSeq()).toBe(seq);
  });

  it("keeps the whole terminal tree for 600 seconds from the final batch sample", () => {
    let seconds = 100;
    let ticking = false;
    const { bus, root } = prepare({ now: () => (ticking ? seconds++ : seconds) });
    const [child] = bus.decompose(root.id, "worker", 1, [{ title: "child" }]);
    if (!child) throw new Error("Expected child");
    const seq = bus.lastSeq();
    seconds = 200;
    ticking = true;
    bus.cancel(root.id);
    expect(seconds).toBe(206);
    ticking = false;
    expect(bus.taskGet(root.id).task.updatedAt).toBe(200);
    expect(bus.taskGet(child.id).task.updatedAt).toBe(203);
    expect(bus.subscribe(seq + 1, () => undefined).replay.map((event) => event.emittedAt)).toEqual([
      202, 205,
    ]);
    seconds = 804;
    bus.appendEvidence(root.id, "late proof");
    bus.sweep();
    expect(bus.state(root.id).tasks).toHaveLength(2);
    seconds = 805;
    bus.sweep();
    expect(() => bus.taskGet(root.id)).toThrow(/Unknown task/);
    expect(() => bus.taskGet(child.id)).toThrow(/Unknown task/);
  });
});
