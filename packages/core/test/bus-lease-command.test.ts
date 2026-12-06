import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

describe("DDD04 B2c1 staged claim and expiry", () => {
  it.each([0, 1, 2, 3, 4, 5, 6])(
    "keeps claim atomic when clock sample %i is invalid",
    (badSample) => {
      let calls = 0;
      let failing = false;
      const bus = new PheromoneBus({ now: () => (failing && calls++ === badSample ? -1 : 100) });
      const task = bus.submit({ title: "claim validation" });
      const before = bus.taskGet(task.id);
      const seq = bus.lastSeq();
      failing = true;
      expect(() => bus.claim(task.id, "worker")).toThrow();
      failing = false;
      expect(bus.taskGet(task.id)).toEqual(before);
      expect(bus.lastSeq()).toBe(seq);
      expect(bus.claim(task.id, "worker").generation).toBe(1);
      expect(bus.taskGet(task.id).signals).toHaveLength(1);
    },
  );

  it.each([0, 1, 2])("keeps expiry atomic when clock sample %i is invalid", (badSample) => {
    let calls = 0;
    let expiring = false;
    const bus = new PheromoneBus({
      now: () => (expiring ? (calls++ === badSample ? -1 : 220) : 100),
    });
    const task = bus.submit({ title: "expiry validation" });
    bus.claim(task.id, "worker");
    const before = bus.taskGet(task.id);
    const seq = bus.lastSeq();
    expiring = true;
    expect(() => bus.taskGet(task.id)).toThrow();
    expiring = false;
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.lastSeq()).toBe(seq);
  });

  it("installs both claim events before the first observer and publishes the whole batch first", () => {
    const bus = new PheromoneBus(new FakeClock());
    const task = bus.submit({ title: "claim batch" });
    const seen: BusEvent["kind"][] = [];
    let replay: BusEvent["kind"][] = [];
    let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
    bus.subscribe(undefined, (event) => {
      seen.push(event.kind);
      if (event.kind !== "lease/claimed") return;
      replay = bus.subscribe(event.seq, () => undefined).replay.map((item) => item.kind);
      observed = bus.taskGet(task.id);
      bus.cancel(task.id);
    });
    const lease = bus.claim(task.id, "worker");
    expect(replay).toEqual(["lease/claimed", "signal/deposited"]);
    expect(observed).toMatchObject({
      task: { status: "claimed" },
      lease: { generation: 1 },
      signals: [{ type: "intent" }],
    });
    expect(seen).toEqual(["lease/claimed", "signal/deposited", "task/cancelled"]);
    expect(lease).toMatchObject({ agentId: "worker", generation: 1 });
    expect(bus.taskGet(task.id).task.status).toBe("cancelled");
  });

  it.each(["claim", "renew", "release", "taskGet", "sweep"] as const)(
    "%s re-reads after an expiry observer reclaims the task",
    (operation) => {
      const clock = new FakeClock(100);
      const bus = new PheromoneBus(clock);
      const task = bus.submit({ title: "expiry reentry" });
      bus.claim(task.id, "old");
      bus.subscribe(undefined, (event) => {
        if (event.kind === "lease/expired") bus.claim(task.id, "observer");
      });
      clock.advance(120);
      if (operation === "claim") expect(() => bus.claim(task.id, "outer")).toThrow(/not claimable/);
      else if (operation === "renew" || operation === "release") {
        expect(() => bus[operation](task.id, "old", 1)).toThrow(/does not hold/);
      } else if (operation === "taskGet")
        expect(bus.taskGet(task.id).lease?.agentId).toBe("observer");
      else bus.sweep();
      expect(bus.taskGet(task.id)).toMatchObject({
        task: { status: "claimed" },
        lease: { agentId: "observer", generation: 2 },
      });
      expect(bus.taskGet(task.id).signals).toHaveLength(2);
      expect(bus.subscribe(4, () => undefined).replay.map((event) => event.kind)).toEqual([
        "lease/expired",
        "lease/claimed",
        "signal/deposited",
      ]);
    },
  );

  it("preserves expiry when the next claim fails and never commits no-op refreshes", () => {
    const clock = new FakeClock(100);
    const bus = new PheromoneBus(clock, { limits: { storedSignalsPerTask: 1 } });
    const task = bus.submit({ title: "expiry commit" });
    bus.claim(task.id, "old");
    const finalized = vi.spyOn(CommandDraft.prototype, "finalize");
    try {
      bus.taskGet(task.id);
      expect(
        finalized.mock.results.every(
          (result) => result.type === "return" && result.value.input.facts.length === 0,
        ),
      ).toBe(true);
      clock.advance(120);
      expect(() => bus.claim(task.id, "new")).toThrow(/stored-signal limit/);
      expect(bus.taskGet(task.id)).toMatchObject({
        task: { status: "pending" },
        signals: [{ amount: 1 }],
      });
      expect(bus.taskGet(task.id).lease).toBeUndefined();
      expect(bus.lastSeq()).toBe(4);
      expect(
        finalized.mock.results.flatMap((result) =>
          result.type === "return" && result.value.input.facts.length > 0
            ? [result.value.input.command]
            : [],
        ),
      ).toEqual(["lease.expire"]);
    } finally {
      finalized.mockRestore();
    }
  });

  it("does not overwrite an expiry observer cancellation with an outer claim", () => {
    const clock = new FakeClock(100);
    const bus = new PheromoneBus(clock);
    const task = bus.submit({ title: "cancel during expiry" });
    bus.claim(task.id, "old");
    bus.subscribe(undefined, (event) => {
      if (event.kind === "lease/expired") bus.cancel(task.id, "observer cancellation");
    });
    clock.advance(120);
    expect(() => bus.claim(task.id, "new")).toThrow(/cancelled, not claimable/);
    expect(bus.taskGet(task.id)).toMatchObject({
      task: { status: "cancelled" },
      signals: [{ amount: 1 }],
    });
    expect(bus.taskGet(task.id).lease).toBeUndefined();
    expect(bus.lastSeq()).toBe(5);
  });
});
