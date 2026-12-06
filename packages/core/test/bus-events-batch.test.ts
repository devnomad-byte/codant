import { describe, expect, it } from "vitest";

import { BusEvents, EventLog } from "../src/bus/events.js";
import type { BusEvent, Subscription } from "../src/bus/events.js";

const envelope = (note: string): Omit<BusEvent, "seq"> => ({
  kind: "task/created",
  emittedAt: 100,
  note,
});
const committed = (seq: number): BusEvent => ({ ...envelope(`event ${seq}`), seq });

describe("DDD04 B2a committed event batches", () => {
  it("installs a whole batch before notifying and drains nested batches in FIFO order", () => {
    const events = new BusEvents(20);
    const delivery: string[] = [];
    const snapshots: number[][] = [];
    let nestedWatermark = -1;
    let duringNested: string[] = [];
    events.subscribe(undefined, (event) => {
      delivery.push(`a:${event.seq}`);
      if (event.seq === 1) {
        snapshots.push(events.subscribe(1, () => undefined).replay.map((item) => item.seq));
        events.publishCommitted([committed(4)]);
        events.emitBatch([envelope("nested five"), envelope("nested six")]);
        nestedWatermark = events.lastSeq();
        duringNested = [...delivery];
      }
    });
    events.subscribe(undefined, (event) => delivery.push(`b:${event.seq}`));
    events.emitBatch([envelope("one"), envelope("two"), envelope("three")]);
    expect(snapshots).toEqual([[1, 2, 3]]);
    expect(nestedWatermark).toBe(6);
    expect(duringNested).toEqual(["a:1"]);
    expect(delivery).toEqual([1, 2, 3, 4, 5, 6].flatMap((seq) => [`a:${seq}`, `b:${seq}`]));
  });

  it("uses the registration watermark to avoid replay plus live duplicates mid-batch", () => {
    const events = new BusEvents(20);
    const live: number[] = [];
    const futureOnly: number[] = [];
    let replay: number[] = [];
    let watermark = -1;
    events.subscribe(undefined, (event) => {
      if (event.seq !== 1) return;
      const subscription = events.subscribe(1, (next) => live.push(next.seq));
      replay = subscription.replay.map((item) => item.seq);
      watermark = subscription.lastSeq;
      events.subscribe(undefined, (next) => futureOnly.push(next.seq));
      events.emit(envelope("nested"));
    });
    events.publishCommitted([committed(1), committed(2), committed(3)]);
    events.emit(envelope("after"));
    expect(watermark).toBe(3);
    expect(replay).toEqual([1, 2, 3]);
    expect(live).toEqual([4, 5]);
    expect(futureOnly).toEqual([4, 5]);
    expect([...replay, ...live]).toEqual([1, 2, 3, 4, 5]);
  });

  it("includes queued reentrant batches in a later subscriber's replay barrier", () => {
    const events = new BusEvents(10);
    const live: number[] = [];
    let replay: number[] = [];
    events.subscribe(undefined, (event) => {
      if (event.seq !== 1) return;
      events.publishCommitted([committed(3), committed(4)]);
      const subscription = events.subscribe(1, (next) => live.push(next.seq));
      replay = subscription.replay.map((item) => item.seq);
    });
    events.publishCommitted([committed(1), committed(2)]);
    events.emit(envelope("after"));
    expect(replay).toEqual([1, 2, 3, 4]);
    expect(live).toEqual([5]);
  });

  it("publishes every item of a batch larger than the replay window", () => {
    const events = new BusEvents(2);
    const seen: number[] = [];
    const tooOldSeen: number[] = [];
    let retained: number[] = [];
    let oldCursor: unknown;
    events.subscribe(undefined, (event) => {
      seen.push(event.seq);
      if (event.seq !== 1) return;
      retained = events.subscribe(4, () => undefined).replay.map((item) => item.seq);
      try {
        events.subscribe(1, (next) => tooOldSeen.push(next.seq));
      } catch (error) {
        oldCursor = error;
      }
    });
    events.publishCommitted([1, 2, 3, 4, 5].map(committed));
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(retained).toEqual([4, 5]);
    expect(oldCursor).toMatchObject({ code: "cursorTooOld" });
    events.emit(envelope("six"));
    expect(tooOldSeen).toEqual([]);
    expect(events.subscribe(5, () => undefined).replay.map((item) => item.seq)).toEqual([5, 6]);
  });

  it("takes a fresh listener snapshot per event and preserves in-flight unsubscribe delivery", () => {
    const events = new BusEvents(10);
    const delivery: string[] = [];
    const first: Subscription = events.subscribe(undefined, (event) => {
      delivery.push(`first:${event.seq}`);
      first.unsubscribe();
      second.unsubscribe();
      events.subscribe(undefined, (next) => delivery.push(`late:${next.seq}`));
    });
    const second = events.subscribe(undefined, (event) => delivery.push(`second:${event.seq}`));
    events.emitBatch([envelope("one"), envelope("two"), envelope("three")]);
    events.emit(envelope("four"));
    expect(delivery).toEqual(["first:1", "second:1", "late:4"]);
  });

  it("isolates throwing or mutating observers from other listeners and later batches", () => {
    const events = new BusEvents(10);
    const seen: BusEvent[] = [];
    let attempted = 0;
    events.subscribe(undefined, (event) => {
      attempted += 1;
      Object.assign(event, { note: "changed", seq: -1 });
      throw new Error("observer failed");
    });
    events.subscribe(undefined, (event) => seen.push(event));
    const input = [committed(1), committed(2)];
    expect(() => events.publishCommitted(input)).not.toThrow();
    expect(() => events.emit(envelope("later"))).not.toThrow();
    expect(attempted).toBe(3);
    expect(seen).toEqual([...input, { ...envelope("later"), seq: 3 }]);
    expect(seen.every(Object.isFrozen)).toBe(true);
    expect(events.subscribe(1, () => undefined).replay).toEqual(seen);
  });

  it.each([0, -1, 2, 4, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects a whole batch containing invalid next seq %s without changing the log",
    (invalid) => {
      const events = new BusEvents(3);
      const seen: number[] = [];
      events.subscribe(undefined, (event) => seen.push(event.seq));
      events.emit(envelope("baseline"));
      expect(() => events.publishCommitted([committed(2), committed(invalid)])).toThrow();
      expect(events.lastSeq()).toBe(1);
      expect(events.subscribe(1, () => undefined).replay.map((item) => item.seq)).toEqual([1]);
      expect(seen).toEqual([1]);
      events.publishCommitted([committed(2), committed(3)]);
      expect(seen).toEqual([1, 2, 3]);
    },
  );

  it("copies every input event before observers can mutate the caller's batch", () => {
    const events = new BusEvents(10);
    const input = [committed(1), committed(2)];
    const seen: string[] = [];
    events.subscribe(undefined, (event) => {
      if (event.seq === 1) Object.assign(input[1] ?? {}, { note: "caller changed" });
      seen.push(event.note ?? "");
    });
    events.publishCommitted(input);
    expect(seen).toEqual(["event 1", "event 2"]);
    expect(input[1]?.note).toBe("caller changed");
    expect(events.subscribe(2, () => undefined).replay[0]?.note).toBe("event 2");
  });

  it("keeps empty batches inert and validates sequence continuity in the public log", () => {
    const log = new EventLog(2);
    const installed = log.appendBatch([committed(1), committed(2), committed(3)]);
    expect(installed.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(log.replayFrom(2)?.map((event) => event.seq)).toEqual([2, 3]);
    expect(() => log.appendBatch([committed(4), committed(6)])).toThrow();
    expect(log.lastSeq()).toBe(3);
    expect(log.appendBatch([])).toEqual([]);
    expect(log.push(envelope("four")).seq).toBe(4);
    const events = new BusEvents(2);
    const seen: BusEvent[] = [];
    events.subscribe(undefined, (event) => seen.push(event));
    events.emitBatch([]);
    events.publishCommitted([]);
    expect(events.lastSeq()).toBe(0);
    expect(seen).toEqual([]);
  });

  it("rejects sparse batches instead of advancing the watermark over missing events", () => {
    const events = new BusEvents(3);
    const sparse: BusEvent[] = [];
    sparse[1] = committed(2);
    expect(() => events.publishCommitted(sparse)).toThrow();
    expect(events.lastSeq()).toBe(0);
    expect(events.subscribe(1, () => undefined).replay).toEqual([]);
  });
});
