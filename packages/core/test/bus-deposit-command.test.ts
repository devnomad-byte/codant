import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusCommands, CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

describe("DDD04 B2e1 atomic signal deposits", () => {
  it.each([
    ...[0, 1, 2, 3].map((sample) => ["external", sample] as const),
    ...[0, 1, 2, 3, 4, 5].map((sample) => ["claimed", sample] as const),
    ...[0, 1, 2, 3, 4].map((sample) => ["running", sample] as const),
  ])("rolls back %s when clock sample %i is invalid", (mode, badSample) => {
    let calls = 0;
    let failing = false;
    const bus = new PheromoneBus({ now: () => (failing && calls++ === badSample ? -1 : 100) });
    const task = bus.submit({ title: "atomic deposit" });
    if (mode !== "external") bus.claim(task.id, "worker");
    if (mode === "running") bus.deposit(task.id, "worker", 1, "trail", 1);
    const before = bus.taskGet(task.id);
    const seq = bus.lastSeq();
    failing = true;
    expect(() =>
      mode === "external"
        ? bus.depositExternal(task.id, "observer", "alarm", 2)
        : bus.deposit(task.id, "worker", 1, "alarm", 2),
    ).toThrow();
    failing = false;
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.unresolvedAlarms(task.id)).toEqual([]);
    expect(bus.lastSeq()).toBe(seq);
  });

  it.each(["external", "claimed"] as const)(
    "%s is fully visible at its first notification with original clocks",
    (mode) => {
      let second = 100;
      let ticking = false;
      const bus = new PheromoneBus({ now: () => (ticking ? second++ : second) });
      const task = bus.submit({ title: "first observer" });
      if (mode === "claimed") bus.claim(task.id, "worker");
      let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
      let replay: BusEvent[] = [];
      bus.subscribe(undefined, (event) => {
        ticking = false;
        if (observed) return;
        observed = bus.taskGet(task.id);
        replay = bus.subscribe(event.seq, () => undefined).replay;
        bus.cancel(task.id, "observer cancellation");
      });
      const recorded: number[] = [];
      const finalize = CommandDraft.prototype.finalize;
      const commits = vi.spyOn(CommandDraft.prototype, "finalize").mockImplementation(function (
        this: CommandDraft,
      ) {
        const result = finalize.call(this);
        if (result.input.facts.length || result.input.events.length)
          recorded.push(result.input.recordedAt);
        return result;
      });
      try {
        second = 200;
        ticking = true;
        const signal =
          mode === "external"
            ? bus.depositExternal(task.id, "observer", "alarm", 2, "visible note")
            : bus.deposit(task.id, "worker", 1, "alarm", 2, "visible note");
        expect(second).toBe(mode === "external" ? 204 : 206);
        expect(observed?.task).toMatchObject({
          status: mode === "external" ? "pending" : "running",
          updatedAt: mode === "external" ? 203 : 204,
        });
        expect(observed?.signals.at(-1)).toMatchObject({
          id: signal.id,
          note: "visible note",
          depositedAt: mode === "external" ? 201 : 202,
        });
        expect(signal).not.toHaveProperty("resolved");
        if (mode === "external") expect(signal).not.toHaveProperty("note");
        else expect(signal.note).toBe("visible note");
        expect(replay.map((event) => event.kind)).toEqual(
          mode === "external" ? ["signal/deposited"] : ["task/statusChanged", "signal/deposited"],
        );
        expect(replay.map((event) => event.emittedAt)).toEqual(
          mode === "external" ? [202] : [203, 205],
        );
        expect(recorded[0]).toBe(mode === "external" ? 203 : 205);
        expect(bus.taskGet(task.id).task.status).toBe("cancelled");
      } finally {
        commits.mockRestore();
      }
    },
  );

  it.each(["external", "lease"] as const)(
    "invalid %s notes leave no signal or transition",
    (mode) => {
      const bus = new PheromoneBus(new FakeClock(100));
      const task = bus.submit({ title: "bad input" });
      if (mode === "lease") bus.claim(task.id, "worker");
      const before = bus.taskGet(task.id);
      const seq = bus.lastSeq();
      expect(() =>
        mode === "external"
          ? bus.depositExternal(task.id, "observer", "trail", 1, 12 as unknown as string)
          : bus.deposit(task.id, "worker", 1, "trail", 1, 12 as unknown as string),
      ).toThrow();
      expect(bus.taskGet(task.id)).toEqual(before);
      expect(bus.lastSeq()).toBe(seq);
    },
  );

  it.each([0, 1.5, Number.MAX_VALUE, NaN, Infinity, -Infinity])(
    "records rejected amount %s without null coercion",
    (amount) => {
      const bus = new PheromoneBus(new FakeClock(100));
      const task = bus.submit({ title: "attempt audit" });
      bus.claim(task.id, "worker");
      const before = bus.taskGet(task.id);
      const commits = vi.spyOn(CommandDraft.prototype, "finalize");
      try {
        expect(() => bus.deposit(task.id, "worker", 1, "trail", amount)).toThrow(/per-write limit/);
        const audit = bus.subscribe(bus.lastSeq(), () => undefined).replay[0];
        expect(audit).toMatchObject({
          kind: "signal/rejected",
          reason: "depositLimit",
          taskId: task.id,
        });
        if (Number.isFinite(amount)) expect(audit?.amount).toBe(amount);
        else {
          expect(audit).not.toHaveProperty("amount");
          expect(audit?.message).toContain(String(amount));
          expect(JSON.stringify(audit)).not.toContain("null");
        }
        const writes = commits.mock.results.flatMap((result) =>
          result.type === "return" &&
          (result.value.input.facts.length || result.value.input.events.length)
            ? [result.value.input]
            : [],
        );
        expect(writes).toHaveLength(1);
        expect(writes[0]?.facts).toEqual([]);
        expect(bus.taskGet(task.id)).toEqual(before);
      } finally {
        commits.mockRestore();
      }
    },
  );

  it("stale rejection short-circuits lease time and records nonfinite input explicitly", () => {
    let calls = 0;
    const bus = new PheromoneBus({
      now: () => {
        calls++;
        return 100;
      },
    });
    const task = bus.submit({ title: "stale audit" });
    bus.claim(task.id, "worker");
    const start = calls;
    expect(() => bus.deposit(task.id, "other", 1, "trail", Infinity)).toThrow(/does not hold/);
    expect(calls - start).toBe(1);
    expect(bus.subscribe(bus.lastSeq(), () => undefined).replay[0]).toMatchObject({
      reason: "staleLease",
      message: expect.stringContaining("Infinity"),
    });
  });

  it("surfaces rejection commit failure before the business error and publishes nothing", () => {
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "audit unavailable" });
    bus.claim(task.id, "worker");
    const seq = bus.lastSeq();
    const error = new Error("commit unavailable");
    const commit = vi.spyOn(BusCommands.prototype, "execute").mockImplementationOnce(() => {
      throw error;
    });
    try {
      expect(() => bus.deposit(task.id, "worker", 1, "trail", 11)).toThrow(error);
    } finally {
      commit.mockRestore();
    }
    expect(bus.lastSeq()).toBe(seq);
    expect(bus.taskGet(task.id).signals).toHaveLength(1);
  });

  it.each(["depositLimit", "staleLease"] as const)(
    "retains every sampled time in %s rejection",
    (reason) => {
      let samples: number[] = [];
      const bus = new PheromoneBus(
        { now: () => samples.shift() ?? 100 },
        {
          limits: { effectiveCapPerType: 1 },
        },
      );
      const task = bus.submit({ title: "clock moved backward" });
      bus.claim(task.id, "worker");
      bus.deposit(task.id, "worker", 1, "trail", 1);
      const before = bus.taskGet(task.id);
      const seq = bus.lastSeq();
      const commits = vi.spyOn(CommandDraft.prototype, "finalize");
      try {
        samples = reason === "depositLimit" ? [100, 300, 200] : [300, 200];
        expect(() => bus.deposit(task.id, "worker", 1, "trail", 1)).toThrowError(
          expect.objectContaining({ code: reason }),
        );
        expect(samples).toEqual([]);
        const writes = commits.mock.results.flatMap((result) =>
          result.type === "return" &&
          (result.value.input.facts.length || result.value.input.events.length)
            ? [result.value.input]
            : [],
        );
        expect(writes).toHaveLength(1);
        const input = writes[0];
        expect(input?.recordedAt).toBe(300);
        expect(input?.facts).toEqual([]);
        expect(input?.events).toMatchObject([{ kind: "signal/rejected", emittedAt: 200, reason }]);
        expect(bus.lastSeq()).toBe(seq + 1);
        expect(bus.taskGet(task.id)).toEqual(before);
      } finally {
        commits.mockRestore();
      }
    },
  );
});
