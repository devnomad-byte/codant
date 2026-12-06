import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { PheromoneType } from "../src/bus/signals.js";

describe("DDD04 E4 effective signal record counts", () => {
  it("counts records rather than amount across all five types and excludes resolved alarms", () => {
    const bus = new PheromoneBus(new FakeClock());
    const task = bus.submit({ title: "mixed amounts" });
    const lease = bus.claim(task.id, "worker");
    const write = (type: PheromoneType, amount: number) =>
      bus.deposit(task.id, "worker", lease.generation, type, amount);
    write("trail", 3);
    expect(bus.state().signals.find((row) => row.type === "trail")).toMatchObject({
      effective: 3,
      count: 1,
    });
    write("trail", 2);
    write("intent", 1);
    write("doubt", 2);
    write("success", 4);
    const alarm = write("alarm", 3);
    expect(
      bus.state().signals.map(({ type, effective, count }) => ({ type, effective, count })),
    ).toEqual([
      { type: "alarm", effective: 3, count: 1 },
      { type: "intent", effective: 2, count: 2 },
      { type: "doubt", effective: 2, count: 1 },
      { type: "trail", effective: 5, count: 2 },
      { type: "success", effective: 4, count: 1 },
    ]);
    bus.resolveAlarm(alarm.id, "worker", lease.generation);
    expect(bus.state().signals.some((row) => row.type === "alarm")).toBe(false);
    expect(bus.depositedTotals(task.id).alarm).toBe(3);
    expect(
      bus.taskGet(task.id).signals.find((signal) => signal.id === alarm.id)?.resolved,
    ).toBeDefined();
  });

  it("uses strict 119/120 TTL boundaries in root and descendant snapshots without pruning history", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock, {
      ttl: { alarm: 120, doubt: 120, trail: 120, success: 120 },
    });
    const root = bus.submit({ title: "root" });
    const lease = bus.claim(root.id, "worker");
    const [child] = bus.decompose(root.id, "worker", lease.generation, [{ title: "child" }]);
    if (!child) throw new Error("Expected child");
    const childLease = bus.claim(child.id, "child-worker");
    bus.deposit(child.id, "child-worker", childLease.generation, "alarm", 3);
    bus.deposit(root.id, "worker", lease.generation, "trail", 2);
    bus.deposit(root.id, "worker", lease.generation, "doubt", 2);
    const unrelated = bus.submit({ title: "unrelated" });
    bus.depositExternal(unrelated.id, "observer", "success", 4);
    clock.advance(119);
    const scoped = bus.state(child.id);
    expect(scoped.tasks.map((task) => task.id)).toEqual([root.id, child.id]);
    expect(scoped.signals).toHaveLength(5);
    expect(scoped.signals.every((row) => row.count === 1)).toBe(true);
    expect(bus.state(root.id).signals).toEqual(scoped.signals);
    expect(bus.state().signals).toHaveLength(6);
    clock.advance(1);
    expect(bus.state(root.id).signals).toEqual([]);
    expect(bus.state().signals).toEqual([]);
    expect(bus.taskGet(root.id).signals).toHaveLength(3);
    expect(bus.taskGet(child.id).signals).toHaveLength(2);
    expect(bus.unresolvedAlarms(child.id)).toHaveLength(1);
  });

  it("captures one summary clock instant for both effective and count", () => {
    let seconds = 1_000;
    let ticking = false;
    const bus = new PheromoneBus({ now: () => (ticking ? seconds++ : seconds) });
    const task = bus.submit({ title: "clock boundary" });
    bus.depositExternal(task.id, "observer", "intent", 3);
    seconds = 1_118;
    ticking = true;
    expect(bus.state().signals).toEqual([
      { taskId: task.id, type: "intent", effective: 3, count: 1 },
    ]);
    expect(seconds).toBe(1_120);
    expect(bus.state().signals).toEqual([]);
    expect(bus.depositedTotals(task.id).intent).toBe(3);
  });

  it("does not invent signal records from a virtual concentration override", () => {
    class WeightedBus extends PheromoneBus {
      override effectiveConcentrations(taskId: string): Record<PheromoneType, number> {
        return { ...super.effectiveConcentrations(taskId), trail: 9 };
      }
    }
    const bus = new WeightedBus(new FakeClock());
    const task = bus.submit({ title: "virtual ranking" });
    bus.depositExternal(task.id, "observer", "trail", 3);
    expect(bus.sniff()[0]?.concentrations.trail).toBe(9);
    expect(bus.state().signals).toEqual([
      { taskId: task.id, type: "trail", effective: 3, count: 1 },
    ]);
  });
});
