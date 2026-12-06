import { describe, expect, it } from "vitest";

import { BusEvents, EventLog } from "../src/bus/events.js";
import type { BusEvent } from "../src/bus/events.js";

const event = (seq: number): BusEvent => ({
  seq,
  kind: "task/created",
  emittedAt: 100,
  note: `event ${seq}`,
});
const envelope = { kind: "task/created" as const, emittedAt: 101 };
const max = Number.MAX_SAFE_INTEGER;

describe("DDD04 B3b bounded event recovery seed", () => {
  it("restores a bounded inclusive tail and continues from its watermark", () => {
    const log = new EventLog(3, { lastSeq: 12, events: [10, 11, 12].map(event) });
    expect(log.firstSeq()).toBe(10);
    expect(log.lastSeq()).toBe(12);
    expect(log.replayFrom(9)).toBeUndefined();
    expect(log.replayFrom(10)?.map((item) => item.seq)).toEqual([10, 11, 12]);
    expect(log.replayFrom(12)?.map((item) => item.seq)).toEqual([12]);
    expect(log.replayFrom(13)).toEqual([]);
    expect(log.push(envelope).seq).toBe(13);
    expect(log.firstSeq()).toBe(11);
    expect(log.lastSeq()).toBe(13);
    expect(log.replayFrom(11)?.map((item) => item.seq)).toEqual([11, 12, 13]);
  });

  it("retains all events when history is shorter than capacity", () => {
    const log = new EventLog(5, { lastSeq: 2, events: [event(1), event(2)] });
    expect(log.firstSeq()).toBe(1);
    expect(log.replayFrom(1)?.map((item) => item.seq)).toEqual([1, 2]);
    expect(log.push(envelope).seq).toBe(3);
  });

  it("treats an empty seed exactly like the existing empty log", () => {
    for (const log of [new EventLog(2), new EventLog(2, { lastSeq: 0, events: [] })]) {
      expect(log.firstSeq()).toBe(1);
      expect(log.lastSeq()).toBe(0);
      expect(log.replayFrom(1)).toEqual([]);
      expect(log.push(envelope).seq).toBe(1);
    }
    const events = new BusEvents(2, { lastSeq: 0, events: [] });
    events.emit(envelope);
    expect(events.lastSeq()).toBe(1);
  });

  it("copies and freezes seed envelopes without retaining caller array aliases", () => {
    const input = [event(7), event(8)];
    const original = input[0];
    const log = new EventLog(2, { lastSeq: 8, events: input });
    Object.assign(original ?? {}, { note: "caller edit", seq: 0 });
    input.length = 0;
    const replay = log.replayFrom(7) ?? [];
    expect(replay).toEqual([event(7), event(8)]);
    expect(replay[0]).not.toBe(original);
    expect(replay.every(Object.isFrozen)).toBe(true);
    expect(Reflect.set(replay[0] ?? {}, "note", "replay edit")).toBe(false);
    replay.length = 0;
    expect(log.replayFrom(7)).toEqual([event(7), event(8)]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, max + 1])("rejects invalid capacity %s", (capacity) => {
    expect(() => new EventLog(capacity)).toThrow();
    expect(() => new EventLog(capacity, { lastSeq: 0, events: [] })).toThrow();
    expect(() => new BusEvents(capacity)).toThrow();
  });

  it.each([-1, 1.5, NaN, Infinity, max + 1])("rejects invalid watermark %s", (lastSeq) => {
    expect(() => new EventLog(2, { lastSeq, events: [] })).toThrow();
  });

  it.each([
    { lastSeq: 0, events: [event(1)] },
    { lastSeq: 1, events: [] },
    { lastSeq: 2, events: [event(2)] },
    { lastSeq: 5, events: [event(4)] },
    { lastSeq: 5, events: [event(3), event(4)] },
    { lastSeq: 5, events: [event(5), event(4)] },
    { lastSeq: 5, events: [event(4), event(4)] },
    { lastSeq: 5, events: [event(4), event(5), event(6)] },
    { lastSeq: 5, events: [event(4), event(max + 1)] },
    { lastSeq: 2, events: [event(1), event(1.5)] },
  ])("rejects incomplete or discontinuous seed $lastSeq/$events", (seed) => {
    expect(() => new EventLog(2, seed)).toThrow();
    expect(() => new BusEvents(2, seed)).toThrow();
  });

  it("rejects a sparse tail even if its length and last event match", () => {
    const sparse: BusEvent[] = [];
    sparse[1] = event(5);
    expect(() => new EventLog(2, { lastSeq: 5, events: sparse })).toThrow();
  });

  it("keeps seed restoration silent and supports replay followed by FIFO reentrant live batches", () => {
    const events = new BusEvents(4, { lastSeq: 3, events: [1, 2, 3].map(event) });
    const delivered: string[] = [];
    let snapshot: number[] = [];
    const replay = events.subscribe(2, (item) => {
      delivered.push(`a:${item.seq}`);
      if (item.seq === 4) {
        snapshot = events.subscribe(3, () => undefined).replay.map((entry) => entry.seq);
        events.emit(envelope);
      }
    });
    const live = events.subscribe(undefined, (item) => delivered.push(`b:${item.seq}`));
    expect(replay.replay.map((item) => item.seq)).toEqual([2, 3]);
    expect(replay.lastSeq).toBe(3);
    expect(live).toMatchObject({ replay: [], lastSeq: 3 });
    expect(delivered).toEqual([]);
    expect(() => events.subscribe(0, () => undefined)).toThrowError(
      expect.objectContaining({ code: "cursorTooOld" }),
    );
    events.publishCommitted([event(4), event(5)]);
    expect(snapshot).toEqual([3, 4, 5]);
    expect(delivered).toEqual(["a:4", "b:4", "a:5", "b:5", "a:6", "b:6"]);
    expect(events.lastSeq()).toBe(6);
  });

  it("keeps the maximum safe watermark queryable and rejects further publications atomically", () => {
    const seed = { lastSeq: max, events: [event(max - 1), event(max)] };
    const log = new EventLog(2, seed);
    expect(log.lastSeq()).toBe(max);
    expect(log.firstSeq()).toBe(max - 1);
    expect(log.replayFrom(max)).toEqual([event(max)]);
    expect(log.appendBatch([])).toEqual([]);
    expect(() => log.push(envelope)).toThrow();
    expect(() => log.appendBatch([event(max + 1)])).toThrow();
    expect(log.lastSeq()).toBe(max);
    expect(log.replayFrom(max - 1)).toEqual(seed.events);
    const events = new BusEvents(2, seed);
    const seen: number[] = [];
    events.subscribe(undefined, (item) => seen.push(item.seq));
    events.emitBatch([]);
    events.publishCommitted([]);
    expect(() => events.emit(envelope)).toThrow();
    expect(() => events.publishCommitted([event(max + 1)])).toThrow();
    expect(events.lastSeq()).toBe(max);
    expect(events.subscribe(max - 1, () => undefined).replay).toEqual(seed.events);
    expect(seen).toEqual([]);
  });

  it("rejects a batch crossing the safe boundary before accepting any event", () => {
    const seed = { lastSeq: max - 1, events: [event(max - 2), event(max - 1)] };
    const events = new BusEvents(2, seed);
    const seen: number[] = [];
    events.subscribe(undefined, (item) => seen.push(item.seq));
    expect(() => events.emitBatch([envelope, envelope])).toThrow();
    expect(() => events.publishCommitted([event(max), event(max + 1)])).toThrow();
    expect(events.lastSeq()).toBe(max - 1);
    expect(events.subscribe(max - 2, () => undefined).replay).toEqual(seed.events);
    expect(seen).toEqual([]);
    events.emit(envelope);
    expect(seen).toEqual([max]);
    expect(events.lastSeq()).toBe(max);
    expect(() => events.emit(envelope)).toThrow();
    expect(events.lastSeq()).toBe(max);
  });
});
