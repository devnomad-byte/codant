import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { BusEvent } from "../src/bus/events.js";
import { BusError } from "../src/bus/signals.js";
import type { PheromoneType } from "../src/bus/signals.js";

describe("DDD04 E4 automatic intent capacity", () => {
  it.each([2, 8])("rejects a third claim atomically with storage cap %i", (stored) => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock, {
      limits: { storedSignalsPerTask: stored, effectiveCapPerType: 2 },
    });
    bus.registerAgent({ id: "worker", caste: "worker" });
    const task = bus.submit({ title: "bounded claim" });
    for (let generation = 1; generation <= 2; generation += 1) {
      const lease = bus.claim(task.id, "worker");
      expect(lease.generation).toBe(generation);
      bus.release(task.id, "worker", generation);
    }
    const before = { task: bus.taskGet(task.id), state: bus.state(), sniff: bus.sniff() };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(() => bus.claim(task.id, "worker")).toThrowError(
        expect.objectContaining({ code: "depositLimit" }),
      );
      expect({ task: bus.taskGet(task.id), state: bus.state(), sniff: bus.sniff() }).toEqual(
        before,
      );
    }
    clock.advance(120);
    if (stored === 2) {
      expect(() => bus.claim(task.id, "worker")).toThrowError(/stored-signal limit/);
      expect(bus.taskGet(task.id).signals).toHaveLength(2);
      expect(bus.lastSeq()).toBe(before.state.lastSeq);
    } else {
      expect(bus.claim(task.id, "worker").generation).toBe(3);
      expect(bus.depositedTotals(task.id).intent).toBe(3);
      expect(bus.effectiveConcentrations(task.id).intent).toBe(1);
    }
  });

  it("rejects amount 1 against a zero per-write limit without any mutation", () => {
    const bus = new PheromoneBus(new FakeClock(), { limits: { perWriteAmount: 0 } });
    const task = bus.submit({ title: "no writes" });
    const before = bus.state();
    expect(() => bus.claim(task.id, "worker")).toThrowError(
      expect.objectContaining({
        code: "depositLimit",
        message: "Deposit amount 1 exceeds per-write limit 0",
      }),
    );
    expect(bus.state()).toEqual(before);
    expect(bus.taskGet(task.id).signals).toEqual([]);
    expect(bus.taskGet(task.id).lease).toBeUndefined();
  });

  it("retains resolved history in the stored limit", () => {
    const bus = new PheromoneBus(new FakeClock(), { limits: { storedSignalsPerTask: 2 } });
    const task = bus.submit({ title: "resolved history" });
    const lease = bus.claim(task.id, "worker");
    const alarm = bus.deposit(task.id, "worker", lease.generation, "alarm", 1);
    bus.resolveAlarm(alarm.id, "worker", lease.generation);
    bus.release(task.id, "worker", lease.generation);
    const before = bus.state();
    expect(() => bus.claim(task.id, "worker")).toThrowError(/stored-signal limit/);
    expect(bus.state()).toEqual(before);
    expect(
      bus.taskGet(task.id).signals.find((signal) => signal.id === alarm.id)?.resolved,
    ).toBeDefined();
  });

  it("allows only the existing lazy-expiry fact before rejecting a full task", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock, { limits: { storedSignalsPerTask: 1 } });
    const events: BusEvent[] = [];
    bus.subscribe(undefined, (event) => events.push(event));
    const task = bus.submit({ title: "expired full task" });
    bus.claim(task.id, "old");
    const seq = bus.lastSeq();
    clock.advance(120);
    expect(() => bus.claim(task.id, "new")).toThrowError(/stored-signal limit/);
    expect(events.slice(seq).map((event) => event.kind)).toEqual(["lease/expired"]);
    expect(bus.taskGet(task.id)).toMatchObject({
      task: { status: "pending" },
      signals: [{ amount: 1 }],
    });
    expect(bus.taskGet(task.id).lease).toBeUndefined();
    expect(bus.lastSeq()).toBe(seq + 1);
    expect(() => bus.claim(task.id, "new")).toThrow(BusError);
    expect(bus.lastSeq()).toBe(seq + 1);
  });

  it.each(["stored", "effective"] as const)(
    "reserves the %s quota before synchronous claim observers",
    (quota) => {
      const bus = new PheromoneBus(new FakeClock(), {
        limits: quota === "stored" ? { storedSignalsPerTask: 1 } : { effectiveCapPerType: 1 },
      });
      const task = bus.submit({ title: "reentrant capacity" });
      const kinds: BusEvent["kind"][] = [];
      let storedBefore = -1;
      let intentBefore = -1;
      let rejected: unknown;
      bus.subscribe(undefined, (event) => {
        kinds.push(event.kind);
        if (event.kind !== "lease/claimed") return;
        storedBefore = bus.taskGet(task.id).signals.length;
        intentBefore = bus.effectiveConcentrations(task.id).intent;
        try {
          bus.deposit(
            task.id,
            "worker",
            event.generation ?? 0,
            quota === "stored" ? "trail" : "intent",
            1,
          );
        } catch (error) {
          rejected = error;
        }
      });
      const lease = bus.claim(task.id, "worker");
      expect(rejected).toBeInstanceOf(BusError);
      expect(rejected).toMatchObject({ code: "depositLimit" });
      expect([storedBefore, intentBefore]).toEqual([1, 1]);
      expect(bus.taskGet(task.id).lease?.generation).toBe(1);
      expect(lease.generation).toBe(1);
      expect(bus.taskGet(task.id).signals).toHaveLength(1);
      expect(bus.effectiveConcentrations(task.id).intent).toBe(1);
      expect(bus.state().signals).toEqual([
        { taskId: task.id, type: "intent", effective: 1, count: 1 },
      ]);
      expect(kinds).toEqual(["lease/claimed", "signal/deposited", "signal/rejected"]);
    },
  );

  it.each(["release", "cancel"] as const)(
    "does not append intent after a claim listener performs %s",
    (action) => {
      const bus = new PheromoneBus(new FakeClock());
      const task = bus.submit({ title: "listener transition" });
      const storedInCallback: number[] = [];
      bus.subscribe(undefined, (event) => {
        if (event.kind !== "lease/claimed") return;
        storedInCallback.push(bus.taskGet(task.id).signals.length);
        if (action === "cancel") bus.cancel(task.id);
        else bus.release(task.id, "worker", event.generation ?? 0);
        storedInCallback.push(bus.taskGet(task.id).signals.length);
      });
      bus.claim(task.id, "worker");
      expect(storedInCallback).toEqual([1, 1]);
      expect(bus.taskGet(task.id).signals).toHaveLength(1);
      expect(bus.taskGet(task.id).lease).toBeUndefined();
      expect(bus.taskGet(task.id).task.status).toBe(action === "cancel" ? "cancelled" : "pending");
    },
  );
});

describe("DDD04 E4 shared capacity checks", () => {
  it.each(["deposit", "external"] as const)(
    "preserves %s checks, precedence, and audits",
    (mode) => {
      let clockReads = 0;
      const bus = new PheromoneBus(
        {
          now: () => {
            clockReads++;
            return 100;
          },
        },
        {
          limits: { perWriteAmount: 2, effectiveCapPerType: 2, storedSignalsPerTask: 3 },
        },
      );
      const events: BusEvent[] = [];
      bus.subscribe(undefined, (event) => events.push(event));
      const task = bus.submit({ title: "capacity order" });
      const generation = mode === "deposit" ? bus.claim(task.id, "worker").generation : 0;
      if (mode === "external") bus.depositExternal(task.id, "observer", "intent", 1);
      const write = (type: PheromoneType, amount: number) =>
        mode === "deposit"
          ? bus.deposit(task.id, "worker", generation, type, amount)
          : bus.depositExternal(task.id, "observer", type, amount);
      const initialReads = clockReads;
      for (const amount of [0, 1.5, 3]) {
        expect(() => write("trail", amount)).toThrowError(/per-write limit 2/);
      }
      // A lease check and rejection audit each sample once; capacity itself remains lazy.
      expect(clockReads - initialReads).toBe(mode === "deposit" ? 6 : 0);
      write("trail", 2);
      expect(() => write("trail", 1)).toThrowError(/Effective concentration 2\+1 exceeds cap 2/);
      write("doubt", 1);
      const reads = clockReads;
      expect(() => write("trail", 3)).toThrowError(/per-write limit 2/);
      expect(() => write("trail", 1)).toThrowError(/stored-signal limit/);
      expect(clockReads - reads).toBe(mode === "deposit" ? 4 : 0);
      expect(bus.taskGet(task.id).signals).toHaveLength(3);
      expect(events.filter((event) => event.kind === "signal/rejected")).toHaveLength(
        mode === "deposit" ? 6 : 0,
      );
      if (mode === "deposit") {
        expect(() => bus.deposit(task.id, "other", generation, "trail", 3)).toThrowError(
          expect.objectContaining({ code: "staleLease" }),
        );
        expect(() => bus.depositExternal(task.id, "observer", "trail", 3)).toThrowError(
          expect.objectContaining({ code: "invalidTaskState" }),
        );
        expect(events.at(-1)?.reason).toBe("staleLease");
      }
    },
  );

  it("keeps bounded FakeClock chaos within storage and effective caps", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock, {
      limits: { storedSignalsPerTask: 12, effectiveCapPerType: 2 },
      ttl: { alarm: 120, trail: 120 },
    });
    const task = bus.submit({ title: "pure coordinated chaos" });
    let generation = 0;
    for (let step = 0; step < 12; step += 1) {
      const before = bus.taskGet(task.id);
      const seq = bus.lastSeq();
      if (before.signals.length >= 12 || bus.effectiveConcentrations(task.id).intent >= 2) {
        expect(() => bus.claim(task.id, "worker")).toThrowError(
          expect.objectContaining({ code: "depositLimit" }),
        );
        expect(bus.taskGet(task.id)).toEqual(before);
        expect(bus.lastSeq()).toBe(seq);
      } else {
        const lease = bus.claim(task.id, "worker");
        expect(lease.generation).toBe(++generation);
        for (const type of ["trail", "alarm"] as const) {
          if (
            bus.taskGet(task.id).signals.length < 12 &&
            bus.effectiveConcentrations(task.id)[type] < 2
          ) {
            const signal = bus.deposit(task.id, "worker", lease.generation, type, 1);
            if (type === "alarm" && step % 2 === 0)
              bus.resolveAlarm(signal.id, "worker", lease.generation);
          }
        }
        if (step % 3 === 0) {
          clock.advance(120);
          bus.sweep();
        } else bus.release(task.id, "worker", lease.generation);
      }
      expect(bus.taskGet(task.id).signals.length).toBeLessThanOrEqual(12);
      expect(Object.values(bus.effectiveConcentrations(task.id)).every((value) => value <= 2)).toBe(
        true,
      );
      if (step % 2 === 1) clock.advance(120);
    }
  });
});
