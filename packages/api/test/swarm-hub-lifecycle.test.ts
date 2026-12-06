import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntRegistry } from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type { BusEvent } from "@codant/core/bus";
import { SwarmHub } from "../src/swarm-hub.js";

const hubs: SwarmHub[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const hub of hubs) hub.dispose();
  hubs.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function fixture(onFatal = vi.fn<(error: BusStorageError) => void>()) {
  const clock = new FakeClock();
  const bus = new PheromoneBus(clock, { ttl: { alarm: 1, trail: 1 } });
  const registry = new AntRegistry();
  const hub = new SwarmHub({ bus, registry, onFatal });
  hubs.push(hub);
  return { clock, bus, registry, hub, onFatal };
}

describe("SwarmHub disposal and storage faults", () => {
  it("unsubscribes once, cancels pending deposits and ignores already captured callbacks", () => {
    const bus = new PheromoneBus(new FakeClock());
    const registry = new AntRegistry();
    const subscribe = bus.subscribe.bind(bus);
    let late: ((event: BusEvent) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.spyOn(bus, "subscribe").mockImplementation((from, listener) => {
      late = listener;
      const subscription = subscribe(from, listener);
      unsubscribe.mockImplementation(() => subscription.unsubscribe());
      return { ...subscription, unsubscribe };
    });
    const hub = new SwarmHub({ bus, registry });
    hubs.push(hub);
    const writer = { alive: true, writeNotification: vi.fn() };
    hub.subscribe(writer);
    const task = bus.submit({ title: "pending" });
    bus.depositExternal(task.id, "review", "trail", 1);
    expect(vi.getTimerCount()).toBe(1);
    hub.dispose();
    hub.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const get = vi.spyOn(bus, "taskGet");
    bus.claim(task.id, "worker");
    late?.({
      seq: 99,
      emittedAt: 0,
      kind: "signal/deposited",
      taskId: task.id,
      signalType: "trail",
      amount: 1,
    });
    registry.register("worker");
    vi.advanceTimersByTime(50);
    expect(get).not.toHaveBeenCalled();
    expect(writer.writeNotification).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => hub.subscribe(writer)).toThrow(/disposed|closed/i);
    expect(() => hub.snapshot()).toThrow(/disposed|closed/i);
    expect(() => hub.replayFrom(0)).toThrow(/disposed|closed/i);
  });

  it("unregisters only its own registry listener, preserving a replacement listener", () => {
    const registry = new AntRegistry();
    const old = vi.fn();
    const current = vi.fn();
    const stopOld = registry.setOnChange(old);
    const stopCurrent = registry.setOnChange(current);
    expect(stopOld).toBeTypeOf("function");
    stopOld();
    const ant = registry.register("worker");
    expect(old).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(1);
    stopCurrent();
    stopCurrent();
    registry.setStatus(ant.id, "running");
    expect(current).toHaveBeenCalledTimes(1);
  });

  it("isolates a throwing writer without losing other writers or reporting a storage failure", () => {
    const { registry, hub, onFatal } = fixture();
    const bad = vi.fn(() => {
      throw new BusStorageError(new Error("writer fault"));
    });
    const good = vi.fn();
    hub.subscribe({ alive: true, writeNotification: bad });
    hub.subscribe({ alive: true, writeNotification: good });
    const ant = registry.register("worker");
    registry.setStatus(ant.id, "running");
    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(2);
    expect(onFatal).not.toHaveBeenCalled();
    expect(hub.replayFrom(0)).toHaveLength(2);
  });

  it.each(["callback", "flush", "snapshot"] as const)(
    "reports %s storage failure once and closes before owner notification",
    (source) => {
      const { bus, registry, hub, onFatal } = fixture();
      const failure = new BusStorageError(new Error("database lost"));
      const task = bus.submit({ title: "fault" });
      const writer = { alive: true, writeNotification: vi.fn() };
      hub.subscribe(writer);
      onFatal.mockImplementation(() => {
        expect(() => hub.snapshot()).toThrow(/disposed|closed/i);
        registry.register("worker");
      });
      if (source === "callback") {
        vi.spyOn(bus, "taskGet").mockImplementation(() => {
          throw failure;
        });
        expect(() => bus.claim(task.id, "worker")).not.toThrow();
      } else if (source === "flush") {
        bus.depositExternal(task.id, "review", "trail", 1);
        vi.spyOn(bus, "effectiveConcentrations").mockImplementation(() => {
          throw failure;
        });
        expect(() => vi.advanceTimersByTime(50)).not.toThrow();
      } else {
        vi.spyOn(bus, "state").mockImplementation(() => {
          throw failure;
        });
        expect(() => hub.snapshot()).toThrow(failure);
      }
      expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
      expect(writer.writeNotification).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(() => hub.subscribe(writer)).toThrow(/disposed|closed/i);
      expect(() => hub.replayFrom(0)).toThrow(/disposed|closed/i);
      hub.dispose();
      expect(onFatal).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "reports a missing or throwing fatal owner without throwing from the timer (%s)",
    (throwOwner) => {
      const bus = new PheromoneBus(new FakeClock());
      const registry = new AntRegistry();
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const hub = new SwarmHub({
        bus,
        registry,
        ...(throwOwner
          ? {
              onFatal: () => {
                throw new Error("owner failed");
              },
            }
          : {}),
      });
      hubs.push(hub);
      const task = bus.submit({ title: "fatal" });
      bus.depositExternal(task.id, "review", "trail", 1);
      vi.spyOn(bus, "effectiveConcentrations").mockImplementation(() => {
        throw new BusStorageError(new Error("storage"));
      });
      expect(() => vi.advanceTimersByTime(50)).not.toThrow();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0]?.[0])).toMatch(/restart|重启/i);
    },
  );

  it("takes effective counts from one state snapshot, including one real intent signal", () => {
    const { clock, bus, hub } = fixture();
    const task = bus.submit({ title: "signals" });
    bus.claim(task.id, "worker");
    const alarm = bus.deposit(task.id, "worker", 1, "alarm", 1);
    bus.resolveAlarm(alarm.id, "worker", 1);
    bus.deposit(task.id, "worker", 1, "trail", 1);
    clock.advance(1);
    bus.deposit(task.id, "worker", 1, "alarm", 2);
    bus.deposit(task.id, "worker", 1, "trail", 3);
    const state = vi.spyOn(bus, "state");
    const get = vi.spyOn(bus, "taskGet");
    const concentrations = vi.spyOn(bus, "effectiveConcentrations");
    const snapshot = hub.snapshot();
    expect(snapshot.pheromones).toEqual([
      { taskId: task.id, type: "alarm", effective: 2, count: 1 },
      { taskId: task.id, type: "intent", effective: 1, count: 1 },
      { taskId: task.id, type: "trail", effective: 3, count: 1 },
    ]);
    expect(state).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledExactlyOnceWith(task.id);
    expect(concentrations).not.toHaveBeenCalled();
  });
});
