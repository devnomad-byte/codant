import { describe, expect, it } from "vitest";

import { FakeClock } from "../src/bus/clock.js";
import { PheromoneBus } from "../src/bus/bus.js";
import type { BusEvent } from "../src/bus/events.js";
import { BusError } from "../src/bus/signals.js";

function setup(options?: ConstructorParameters<typeof PheromoneBus>[1]) {
  const clock = new FakeClock();
  const bus = new PheromoneBus(clock, options);
  const events: BusEvent[] = [];
  bus.subscribe(undefined, (event) => events.push(event));
  return { clock, bus, events };
}

function claimReady(bus: PheromoneBus, agent = "ant-1") {
  const task = bus.submit({ title: "t" });
  return { task, lease: bus.claim(task.id, agent) };
}

describe("T01 concentration dual semantics", () => {
  it("deposited accumulates monotonically while effective decays after TTL", () => {
    const { clock, bus } = setup();
    const { task, lease } = claimReady(bus);
    bus.deposit(task.id, "ant-1", lease.generation, "trail", 3);
    expect(bus.depositedTotals(task.id).trail).toBe(3);
    expect(bus.depositedTotals(task.id).intent).toBe(1); // claim auto-deposit
    expect(bus.effectiveConcentrations(task.id).trail).toBe(3);
    clock.advance(3601);
    expect(bus.effectiveConcentrations(task.id).trail).toBe(0);
    expect(bus.depositedTotals(task.id).trail).toBe(3);
  });
});

describe("T02 TTL defaults and overrides", () => {
  it("applies per-type defaults", () => {
    const { bus } = setup();
    for (const [type, ttl] of [
      ["alarm", 300],
      ["intent", 120],
      ["doubt", 1800],
      ["trail", 3600],
      ["success", 1800],
    ] as const) {
      const { task, lease } = claimReady(bus);
      const signal = bus.deposit(task.id, "ant-1", lease.generation, type, 1);
      expect(signal.expiresAt - signal.depositedAt).toBe(ttl);
    }
  });

  it("honors configured overrides", () => {
    const { bus } = setup({ ttl: { alarm: 10 } });
    const { task, lease } = claimReady(bus);
    const signal = bus.deposit(task.id, "ant-1", lease.generation, "alarm", 1);
    expect(signal.expiresAt - signal.depositedAt).toBe(10);
  });
});

describe("T03 write limits", () => {
  it("rejects per-write amounts above the cap with an event", () => {
    const { bus, events } = setup();
    const { task, lease } = claimReady(bus);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "trail", 11)).toThrow(BusError);
    const rejected = events.filter((event) => event.kind === "signal/rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBe("depositLimit");
    expect(bus.deposit(task.id, "ant-1", lease.generation, "trail", 10).amount).toBe(10);
  });

  it("rejects deposits that would exceed the per-type effective cap", () => {
    const { bus } = setup({ limits: { effectiveCapPerType: 5 } });
    const { task, lease } = claimReady(bus);
    bus.deposit(task.id, "ant-1", lease.generation, "trail", 3);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "trail", 3)).toThrow(BusError);
    expect(bus.effectiveConcentrations(task.id).trail).toBe(3);
    expect(bus.deposit(task.id, "ant-1", lease.generation, "trail", 2).amount).toBe(2);
  });

  it("rejects beyond the stored-signal cap", () => {
    const { bus } = setup({ limits: { storedSignalsPerTask: 2 } });
    const { task, lease } = claimReady(bus);
    bus.deposit(task.id, "ant-1", lease.generation, "trail", 1);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "doubt", 1)).toThrow(/limit/);
  });
});

describe("T04 arbitration order drives sniff ranking", () => {
  it("ranks alarm-dominant tasks above trail-dominant tasks at equal concentration", () => {
    const { bus } = setup();
    const trailTask = bus.submit({ title: "trail heavy" });
    const alarmTask = bus.submit({ title: "alarm heavy" });
    const trailLease = bus.claim(trailTask.id, "ant-a");
    bus.deposit(trailTask.id, "ant-a", trailLease.generation, "trail", 3);
    bus.release(trailTask.id, "ant-a", trailLease.generation);
    const alarmLease = bus.claim(alarmTask.id, "ant-b");
    bus.deposit(alarmTask.id, "ant-b", alarmLease.generation, "alarm", 3);
    bus.release(alarmTask.id, "ant-b", alarmLease.generation);
    const ranked = bus.sniff();
    expect(ranked[0]?.taskId).toBe(alarmTask.id);
    expect(ranked[1]?.taskId).toBe(trailTask.id);
    expect(ranked[0]?.score).toBeGreaterThan(ranked[1]?.score ?? 0);
  });
});

describe("T05 claim mutual exclusion with intent broadcast", () => {
  it("allows exactly one claimant and surfaces the intent signal", () => {
    const { bus } = setup();
    const task = bus.submit({ title: "race" });
    const lease = bus.claim(task.id, "ant-a");
    expect(() => bus.claim(task.id, "ant-b")).toThrow(BusError);
    const signals = bus.taskGet(task.id).signals;
    expect(signals.filter((signal) => signal.type === "intent")).toHaveLength(1);
    expect(lease.generation).toBe(1);
  });
});

describe("T06 stale generation writes are rejected observably", () => {
  it("rejects deposits with an expired generation and emits signal/rejected", () => {
    const { clock, bus, events } = setup();
    const { task, lease } = claimReady(bus);
    clock.advance(121);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "trail", 1)).toThrowError(
      /does not hold generation/,
    );
    const rejected = events.filter((event) => event.kind === "signal/rejected");
    expect(rejected.at(-1)?.reason).toBe("staleLease");
  });
});

describe("T07 lease expiry requeues the task with a new generation", () => {
  it("expires, requeues, and bumps the generation on re-claim", () => {
    const { clock, bus, events } = setup();
    const { task, lease } = claimReady(bus);
    clock.advance(121);
    const next = bus.sniff();
    expect(next.some((entry) => entry.taskId === task.id)).toBe(true);
    const reLease = bus.claim(task.id, "ant-2");
    expect(reLease.generation).toBe(lease.generation + 1);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "trail", 1)).toThrow(BusError);
    expect(events.some((event) => event.kind === "lease/expired")).toBe(true);
  });
});

describe("T08 alarm semantics", () => {
  it("blocks completion until explicitly resolved, regardless of TTL", () => {
    const { clock, bus } = setup();
    const task = bus.submit({ title: "alarm case" });
    const lease = bus.claim(task.id, "ant-1");
    bus.deposit(task.id, "ant-1", lease.generation, "alarm", 5, "broken build");
    bus.setAcceptance(task.id, "ant-1", lease.generation, "evidence");
    bus.release(task.id, "ant-1", lease.generation);
    expect(bus.taskGet(task.id).task.status).toBe("pending"); // blocked
    clock.advance(301); // alarm TTL elapsed
    expect(bus.taskGet(task.id).task.status).toBe("pending"); // still blocked
    const reLease = bus.claim(task.id, "ant-2");
    const alarm = bus.unresolvedAlarms(task.id)[0];
    expect(alarm).toBeDefined();
    bus.resolveAlarm(alarm ?? "", "ant-2", reLease.generation);
    expect(bus.taskGet(task.id).task.acceptanceMet).toBe(false);
    bus.setAcceptance(task.id, "ant-2", reLease.generation, "alarm resolved and revalidated");
    bus.release(task.id, "ant-2", reLease.generation);
    expect(bus.taskGet(task.id).task.status).toBe("completed");
  });
});

describe("T09 termination requires all three conditions", () => {
  it("blocks without acceptanceMet", () => {
    const { bus } = setup();
    const { task, lease } = claimReady(bus);
    bus.deposit(task.id, "ant-1", lease.generation, "trail", 1);
    bus.release(task.id, "ant-1", lease.generation);
    expect(bus.taskGet(task.id).task.status).toBe("pending");
  });

  it("blocks while the lease is still held", () => {
    const { bus } = setup();
    const { task, lease } = claimReady(bus);
    bus.setAcceptance(task.id, "ant-1", lease.generation, "evidence");
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
  });

  it("blocks while an alarm is unresolved (covered in T08) and completes when all hold", () => {
    const { bus } = setup();
    const task = bus.submit({ title: "clean finish" });
    const lease = bus.claim(task.id, "ant-1");
    bus.setAcceptance(task.id, "ant-1", lease.generation, "evidence");
    bus.release(task.id, "ant-1", lease.generation);
    expect(bus.taskGet(task.id).task.status).toBe("completed");
  });
});

describe("T10 dependencies gate claimability", () => {
  it("keeps a parent unclaimable until child tasks complete", () => {
    const { bus } = setup();
    const root = bus.submit({ title: "root" });
    const rootLease = bus.claim(root.id, "ant-1");
    bus.decompose(root.id, "ant-1", rootLease.generation, [
      { title: "child a" },
      { title: "child b" },
    ]);
    bus.release(root.id, "ant-1", rootLease.generation);
    expect(() => bus.claim(root.id, "ant-2")).toThrowError(/unmet dependencies/);
    for (const childId of bus.taskGet(root.id).task.dependencies) {
      const childLease = bus.claim(childId, "ant-2");
      bus.setAcceptance(childId, "ant-2", childLease.generation, "done");
      bus.release(childId, "ant-2", childLease.generation);
    }
    const rootRelase = bus.claim(root.id, "ant-2");
    bus.setAcceptance(root.id, "ant-2", rootRelase.generation, "root done");
    bus.release(root.id, "ant-2", rootRelase.generation);
    expect(bus.taskGet(root.id).task.status).toBe("completed");
    expect(() => bus.claim(root.id, "ant-3")).toThrow(BusError);
  });
});

describe("T16 cancel semantics", () => {
  it("cancels a pending task outright", () => {
    const { bus } = setup();
    const task = bus.submit({ title: "to cancel" });
    bus.cancel(task.id, "user request");
    expect(bus.taskGet(task.id).task.status).toBe("cancelled");
    expect(() => bus.cancel(task.id)).toThrow(BusError);
  });

  it("voids the active lease so later writes fail as staleLease", () => {
    const { bus } = setup();
    const { task, lease } = claimReady(bus);
    bus.cancel(task.id);
    expect(() => bus.deposit(task.id, "ant-1", lease.generation, "trail", 1)).toThrowError(
      /does not hold generation/,
    );
  });

  it("cascades to non-terminal descendants", () => {
    const { bus } = setup();
    const root = bus.submit({ title: "root" });
    const rootLease = bus.claim(root.id, "ant-1");
    const [child] = bus.decompose(root.id, "ant-1", rootLease.generation, [{ title: "child" }]);
    bus.cancel(root.id);
    expect(bus.taskGet(child?.id ?? "").task.status).toBe("cancelled");
  });
});

describe("event log cursor and retention", () => {
  it("replays from a cursor exactly and reports cursorTooOld past the window", () => {
    const bus = new PheromoneBus(new FakeClock(), { limits: { eventLogCapacity: 4 } });
    bus.submit({ title: "a" });
    bus.submit({ title: "b" });
    bus.submit({ title: "c" });
    const seen: BusEvent[] = [];
    const sub = bus.subscribe(1, (event) => seen.push(event));
    expect(sub.replay.map((event) => event.kind)).toEqual([
      "task/created",
      "task/created",
      "task/created",
    ]);
    expect(sub.replay.map((event) => event.seq)).toEqual([1, 2, 3]);
    bus.submit({ title: "d" }); // window still fits
    bus.submit({ title: "e" }); // drops seq 1
    expect(() => bus.subscribe(1, () => undefined)).toThrow(BusError);
    const fresh = bus.subscribe(2, () => undefined);
    expect(fresh.replay.every((event) => event.seq >= 2)).toBe(true);
    sub.unsubscribe();
    expect(seen.filter((event) => event.kind === "task/created")).toHaveLength(2); // d + e live
  });

  it("collects terminal trees after the retention window", () => {
    const { clock, bus } = setup({ limits: { terminalRetentionSeconds: 60 } });
    const task = bus.submit({ title: "done long ago" });
    const lease = bus.claim(task.id, "ant-1");
    bus.setAcceptance(task.id, "ant-1", lease.generation, "e");
    bus.release(task.id, "ant-1", lease.generation);
    expect(bus.taskGet(task.id).task.status).toBe("completed");
    clock.advance(61);
    bus.sweep();
    expect(() => bus.taskGet(task.id)).toThrow(BusError);
    expect(bus.taskList().data).toHaveLength(0);
  });

  it("paginates taskList with a cursor", () => {
    const { bus } = setup();
    const ids = ["z", "a", "m"].map((title) => bus.submit({ title }).id);
    const page1 = bus.taskList(undefined, 2);
    expect(page1.data).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    const page2 = bus.taskList(page1.nextCursor, 2);
    expect(page2.data).toHaveLength(1);
    expect([...page1.data, ...page2.data].map((task) => task.id).sort()).toEqual(ids.sort());
  });
});
