import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { BusEvent } from "../src/bus/events.js";
import { EventLog } from "../src/bus/index.js";
import type { Subscription } from "../src/bus/index.js";
import { BusError } from "../src/bus/signals.js";

describe("DDD04 A2a synchronous event maintenance", () => {
  it("returns a stable inclusive replay snapshot before synchronously delivering live events", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    bus.submit({ title: "first" });
    bus.submit({ title: "second" });
    const seen: BusEvent[] = [];
    const liveOnlySeen: BusEvent[] = [];
    const subscription: Subscription = bus.subscribe(2, (event) => seen.push(event));
    const liveOnly = bus.subscribe(undefined, (event) => liveOnlySeen.push(event));

    expect(subscription.replay.map((event) => event.seq)).toEqual([2]);
    expect(subscription.lastSeq).toBe(2);
    expect(liveOnly.replay).toEqual([]);
    expect(liveOnly.lastSeq).toBe(2);
    expect(seen).toEqual([]);
    clock.advance(1);
    const third = bus.submit({ title: "third" });
    expect(seen).toEqual([
      {
        seq: 3,
        kind: "task/created",
        emittedAt: clock.now(),
        taskId: third.id,
        rootTaskId: third.id,
        note: "third",
      },
    ]);
    expect(liveOnlySeen).toEqual(seen);
    expect([...subscription.replay, ...seen].map((event) => event.seq)).toEqual([2, 3]);
    expect(subscription.replay.map((event) => event.seq)).toEqual([2]);
    expect(subscription.lastSeq).toBe(2);
    expect(bus.lastSeq()).toBe(3);
    expect(bus.state().lastSeq).toBe(3);

    subscription.unsubscribe();
    subscription.unsubscribe();
    bus.submit({ title: "fourth" });
    expect(seen.map((event) => event.seq)).toEqual([3]);
    expect(liveOnlySeen.map((event) => event.seq)).toEqual([3, 4]);
    liveOnly.unsubscribe();
  });

  it("preserves empty, first, last, and future cursor boundaries without registering old cursors", () => {
    const bus = new PheromoneBus(new FakeClock(), { limits: { eventLogCapacity: 2 } });
    expect(bus.subscribe(1, () => undefined)).toMatchObject({ replay: [], lastSeq: 0 });
    expect(bus.state().lastSeq).toBe(0);
    bus.submit({ title: "first" });
    bus.submit({ title: "second" });
    bus.submit({ title: "third" });
    const seen: BusEvent[] = [];

    expect(() => bus.subscribe(1, (event) => seen.push(event))).toThrow(BusError);
    expect(() => bus.subscribe(1, (event) => seen.push(event))).toThrowError(
      expect.objectContaining({
        code: "cursorTooOld",
        message: "fromSeq 1 is older than the event window (first 2); use bus/state",
      }),
    );
    expect(bus.subscribe(2, () => undefined).replay.map((event) => event.seq)).toEqual([2, 3]);
    expect(bus.subscribe(3, () => undefined).replay.map((event) => event.seq)).toEqual([3]);
    expect(bus.subscribe(4, () => undefined)).toMatchObject({ replay: [], lastSeq: 3 });
    expect(bus.lastSeq()).toBe(3);
    bus.submit({ title: "fourth" });
    expect(seen).toEqual([]);
  });

  it("publishes to the current listener snapshot when a listener subscribes or unsubscribes", () => {
    const bus = new PheromoneBus(new FakeClock());
    const delivery: string[] = [];
    bus.subscribe(undefined, (event) => {
      delivery.push(`first:${event.seq}`);
      if (event.seq === 1) {
        second.unsubscribe();
        bus.subscribe(undefined, (next) => delivery.push(`late:${next.seq}`));
      }
    });
    const second = bus.subscribe(undefined, (event) => delivery.push(`second:${event.seq}`));

    bus.submit({ title: "first" });
    expect(delivery).toEqual(["first:1", "second:1"]);
    bus.submit({ title: "second" });
    expect(delivery).toEqual(["first:1", "second:1", "first:2", "late:2"]);
  });

  it("publishes reentrant commands in FIFO order with replay plus live delivery without a gap", () => {
    const bus = new PheromoneBus(new FakeClock());
    const delivery: string[] = [];
    const lateSeen: BusEvent[] = [];
    let lateReplay: BusEvent[] = [];
    let lateLastSeq = 0;
    bus.subscribe(undefined, (event) => {
      delivery.push(`first:${event.seq}`);
      if (event.seq === 1) {
        const late = bus.subscribe(1, (next) => {
          lateSeen.push(next);
          delivery.push(`late:${next.seq}`);
        });
        lateReplay = late.replay;
        lateLastSeq = late.lastSeq;
        bus.submit({ title: "nested" });
      }
    });
    bus.subscribe(undefined, (event) => delivery.push(`second:${event.seq}`));

    bus.submit({ title: "outer" });
    expect(delivery).toEqual(["first:1", "second:1", "first:2", "second:2", "late:2"]);
    expect(lateReplay.map((event) => event.seq)).toEqual([1]);
    expect(lateLastSeq).toBe(1);
    expect(lateSeen.map((event) => event.seq)).toEqual([2]);
    expect([...lateReplay, ...lateSeen].map((event) => event.seq)).toEqual([1, 2]);
    expect(bus.lastSeq()).toBe(2);
  });

  it("isolates listener errors after logging and continues the current publication", () => {
    const bus = new PheromoneBus(new FakeClock());
    const failure = new Error("listener failed");
    const failing = bus.subscribe(undefined, () => {
      throw failure;
    });
    const seen: BusEvent[] = [];
    bus.subscribe(undefined, (event) => seen.push(event));

    expect(() => bus.submit({ title: "logged before error" })).not.toThrow();
    expect(seen.map((event) => event.seq)).toEqual([1]);
    expect(bus.lastSeq()).toBe(1);
    expect(bus.state().tasks.map((task) => task.title)).toEqual(["logged before error"]);
    expect(bus.subscribe(1, () => undefined).replay.map((event) => event.seq)).toEqual([1]);
    failing.unsubscribe();
    bus.submit({ title: "after unsubscribe" });
    expect(seen.map((event) => event.seq)).toEqual([1, 2]);
  });

  it("isolates an event from input edits and rejects changes through returned history", () => {
    const log = new EventLog(2);
    const envelope = { kind: "task/created" as const, emittedAt: 100, taskId: "original" };
    const stored = log.push(envelope);
    envelope.taskId = "input edit";
    expect(Reflect.set(stored, "taskId", "returned edit")).toBe(false);
    const replay = log.replayFrom(1) ?? [];
    expect(Reflect.set(replay[0] ?? {}, "kind", "task/cancelled")).toBe(false);
    replay.length = 0;
    expect(log.replayFrom(1)).toEqual([
      { seq: 1, kind: "task/created", emittedAt: 100, taskId: "original" },
    ]);
  });

  it("includes the claim capacity snapshot in command clock calls", () => {
    let seconds = 100;
    const bus = new PheromoneBus({ now: () => seconds++ });
    const seen: BusEvent[] = [];
    bus.subscribe(undefined, (event) => seen.push(event));
    const task = bus.submit({ title: "clock calls" });
    bus.registerAgent({ id: "ant-1", caste: "worker" });
    const lease = bus.claim(task.id, "ant-1");

    expect(task.createdAt).toBe(100);
    expect(lease.expiresAt).toBe(225);
    expect(seen.map((event) => event.emittedAt)).toEqual([101, 103, 109, 110]);
    expect(seconds).toBe(111);
  });

  it("keeps the public EventLog push, replay, and bounded sequence API unchanged", () => {
    const log = new EventLog(2);
    expect(log.capacity).toBe(2);
    expect(log.firstSeq()).toBe(1);
    expect(log.lastSeq()).toBe(0);
    expect(log.replayFrom(1)).toEqual([]);
    const first = log.push({ kind: "task/created", emittedAt: 100 });
    const second = log.push({ kind: "task/created", emittedAt: 101 });
    const third = log.push({ kind: "task/created", emittedAt: 102 });

    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(log.firstSeq()).toBe(2);
    expect(log.lastSeq()).toBe(3);
    expect(log.replayFrom(1)).toBeUndefined();
    expect(log.replayFrom(2)).toEqual([second, third]);
    expect(log.replayFrom(3)).toEqual([third]);
    expect(log.replayFrom(4)).toEqual([]);
  });
});
