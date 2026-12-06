import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

describe("DDD04 B2c2 staged renewal and release", () => {
  it.each([
    ...[0, 1, 2, 3, 4].map((sample) => ["renew", sample] as const),
    ...[0, 1, 2, 3, 4, 5, 6].map((sample) => ["release", sample] as const),
  ])("keeps %s atomic when clock sample %i is invalid", (operation, badSample) => {
    let calls = 0;
    let failing = false;
    const bus = new PheromoneBus({ now: () => (failing && calls++ === badSample ? -1 : 100) });
    const task = bus.submit({ title: "clock failure" });
    bus.claim(task.id, "worker");
    bus.setAcceptance(task.id, "worker", 1, "accepted");
    const before = bus.taskGet(task.id);
    const seq = bus.lastSeq();
    failing = true;
    expect(() => bus[operation](task.id, "worker", 1)).toThrow();
    failing = false;
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.lastSeq()).toBe(seq);
  });

  it("stages only the lease patch and preserves all five renewal clock samples", () => {
    let ticking = false;
    let seconds = 200;
    const bus = new PheromoneBus({ now: () => (ticking ? seconds++ : 100) });
    const task = bus.submit({ title: "small renewal" });
    bus.claim(task.id, "worker");
    bus.appendEvidence(task.id, "e".repeat(8_000));
    const finalized = vi.spyOn(CommandDraft.prototype, "finalize");
    try {
      ticking = true;
      expect(bus.renew(task.id, "worker", 1).expiresAt).toBe(322);
      expect(seconds).toBe(205);
      ticking = false;
      expect(bus.taskGet(task.id).task.updatedAt).toBe(203);
      const writes = finalized.mock.results.flatMap((result) =>
        result.type === "return" && result.value.input.facts.length > 0 ? [result.value.input] : [],
      );
      expect(writes).toHaveLength(1);
      const input = writes[0];
      expect(input).toMatchObject({
        command: "lease.renew",
        recordedAt: 204,
        facts: [
          {
            kind: "task.patch",
            id: task.id,
            set: {
              lease: { agentId: "worker", generation: 1, expiresAt: 322 },
              updatedAt: 203,
            },
          },
        ],
        events: [{ kind: "lease/renewed", emittedAt: 204 }],
      });
      expect(JSON.stringify(input?.facts).length).toBeLessThan(250);
    } finally {
      finalized.mockRestore();
    }
  });

  it.each(["renew", "release"] as const)(
    "%s keeps stale-holder checks short-circuited",
    (operation) => {
      let calls = 0;
      const bus = new PheromoneBus({
        now: () => {
          calls++;
          return 100;
        },
      });
      const task = bus.submit({ title: "short circuit" });
      expect(() => bus[operation](task.id, "worker", 1)).toThrow(/does not hold/);
      expect(calls).toBe(2);
      bus.claim(task.id, "worker");
      for (const [agent, generation] of [
        ["other", 1],
        ["worker", 2],
      ] as const) {
        const before = calls;
        expect(() => bus[operation](task.id, agent, generation)).toThrow(/does not hold/);
        expect(calls - before).toBe(1);
      }
    },
  );

  it("returns the prepared renewal receipt despite observer renewal", () => {
    const clock = new FakeClock(100);
    const bus = new PheromoneBus(clock);
    const task = bus.submit({ title: "renewal reentry" });
    bus.claim(task.id, "worker");
    let nested = false;
    bus.subscribe(undefined, (event) => {
      if (event.kind !== "lease/renewed" || nested) return;
      nested = true;
      clock.advance(10);
      bus.renew(task.id, "worker", 1);
    });
    clock.advance(10);
    expect(bus.renew(task.id, "worker", 1).expiresAt).toBe(230);
    expect(bus.taskGet(task.id).lease?.expiresAt).toBe(240);
  });

  it("installs completion and its full log before publishing release", () => {
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "atomic completion" });
    bus.claim(task.id, "worker");
    bus.setAcceptance(task.id, "worker", 1, "accepted");
    let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
    let replay: BusEvent["kind"][] = [];
    const delivered: BusEvent["kind"][] = [];
    bus.subscribe(undefined, (event) => {
      delivered.push(event.kind);
      if (event.kind !== "lease/released") return;
      observed = bus.taskGet(task.id);
      replay = bus.subscribe(event.seq, () => undefined).replay.map((item) => item.kind);
      bus.appendEvidence(task.id, "observer proof");
    });
    bus.release(task.id, "worker", 1);
    expect(observed).toMatchObject({
      task: { status: "completed", acceptanceEvidence: "accepted" },
    });
    expect(observed?.lease).toBeUndefined();
    expect(replay).toEqual(["lease/released", "task/statusChanged"]);
    expect(delivered).toEqual(replay);
    expect(bus.taskGet(task.id).task.acceptanceEvidence).toBe("accepted\nobserver proof");
  });

  it("retains completion for 600 seconds from the final sampled command time", () => {
    let seconds = 100;
    let ticking = false;
    const bus = new PheromoneBus({ now: () => (ticking ? seconds++ : seconds) });
    const task = bus.submit({ title: "retention" });
    bus.claim(task.id, "worker");
    bus.setAcceptance(task.id, "worker", 1);
    seconds = 200;
    ticking = true;
    bus.release(task.id, "worker", 1);
    expect(seconds).toBe(207);
    ticking = false;
    expect(bus.taskGet(task.id).task.updatedAt).toBe(204);
    expect(bus.subscribe(5, () => undefined).replay.map((event) => event.emittedAt)).toEqual([
      203, 206,
    ]);
    seconds = 805;
    bus.appendEvidence(task.id, "late evidence");
    bus.sweep();
    expect(bus.taskGet(task.id).task.status).toBe("completed");
    seconds = 806;
    bus.sweep();
    expect(() => bus.taskGet(task.id)).toThrow(/Unknown task/);
  });

  it("keeps an expired descendant alarm blocking an otherwise ready root", () => {
    const clock = new FakeClock(100);
    const bus = new PheromoneBus(clock, { ttl: { alarm: 1 } });
    const root = bus.submit({ title: "root" });
    bus.claim(root.id, "root-worker");
    const [child] = bus.decompose(root.id, "root-worker", 1, [{ title: "child" }]);
    if (!child) throw new Error("Expected child");
    bus.claim(child.id, "child-worker");
    bus.setAcceptance(child.id, "child-worker", 1);
    bus.release(child.id, "child-worker", 1);
    bus.depositExternal(child.id, "reviewer", "alarm", 1);
    bus.setAcceptance(root.id, "root-worker", 1);
    clock.advance(2);
    bus.release(root.id, "root-worker", 1);
    expect(bus.taskGet(root.id).task.status).toBe("pending");
    expect(bus.effectiveConcentrations(child.id).alarm).toBe(0);
    expect(bus.unresolvedAlarms(child.id)).toHaveLength(1);
  });

  it("commits alarm resolution once and defers held-lease completion to release", () => {
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "held lease" });
    bus.claim(task.id, "worker");
    const alarm = bus.deposit(task.id, "worker", 1, "alarm", 1);
    bus.setAcceptance(task.id, "worker", 1);
    const finalized = vi.spyOn(CommandDraft.prototype, "finalize");
    const writes = () =>
      finalized.mock.results.flatMap((result) =>
        result.type === "return" && result.value.input.facts.length > 0 ? [result.value.input] : [],
      );
    try {
      bus.resolveAlarm(alarm.id, "worker", 1);
      expect(writes()).toHaveLength(1);
      expect(writes()[0]?.command).toBe("signal.resolve");
      expect(writes()[0]?.facts).toMatchObject([{ kind: "signal.resolve", id: alarm.id }]);
      expect(bus.taskGet(task.id).task.status).toBe("running");
      bus.release(task.id, "worker", 1);
      expect(writes()).toHaveLength(2);
      expect(writes()[1]?.command).toBe("lease.release");
      expect(bus.taskGet(task.id).task.status).toBe("completed");
    } finally {
      finalized.mockRestore();
    }
  });
});
