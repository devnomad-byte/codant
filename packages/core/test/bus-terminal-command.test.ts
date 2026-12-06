import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusCommands, CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

describe("DDD04 B2d2 staged acceptance and failure", () => {
  it.each([
    ...[0, 1, 2].map((sample) => ["setAcceptance", sample] as const),
    ...[0, 1, 2, 3].map((sample) => ["fail", sample] as const),
  ])("keeps %s atomic when clock sample %i is invalid", (operation, badSample) => {
    let calls = 0;
    let failing = false;
    const bus = new PheromoneBus({ now: () => (failing && calls++ === badSample ? -1 : 100) });
    const task = bus.submit({ title: "clock validation" });
    bus.claim(task.id, "worker");
    bus.appendEvidence(task.id, "original evidence");
    const before = bus.taskGet(task.id);
    const seq = bus.lastSeq();
    failing = true;
    expect(() => bus[operation](task.id, "worker", 1, "new text")).toThrow();
    failing = false;
    expect(bus.taskGet(task.id)).toEqual(before);
    expect(bus.lastSeq()).toBe(seq);
  });

  it.each(["setAcceptance", "fail"] as const)(
    "rejects malformed %s text before any mutation",
    (operation) => {
      const bus = new PheromoneBus(new FakeClock(100));
      const task = bus.submit({ title: "text validation" });
      bus.claim(task.id, "worker");
      const before = bus.taskGet(task.id);
      const seq = bus.lastSeq();
      expect(() => bus[operation](task.id, "worker", 1, 12 as unknown as string)).toThrow();
      expect(bus.taskGet(task.id)).toEqual(before);
      expect(bus.lastSeq()).toBe(seq);
    },
  );

  it.each(["setAcceptance", "fail"] as const)(
    "%s preserves status and lease short-circuiting",
    (operation) => {
      let calls = 0;
      const bus = new PheromoneBus({
        now: () => {
          calls++;
          return 100;
        },
      });
      const task = bus.submit({ title: "short circuit" });
      const initial = calls;
      expect(() => bus[operation]("missing", "worker", 1)).toThrow(/Unknown task/);
      expect(() => bus[operation](task.id, "worker", 1)).toThrow(/is pending/);
      expect(calls).toBe(initial);
      bus.claim(task.id, "worker");
      const claimed = calls;
      expect(() => bus[operation](task.id, "other", 1)).toThrow(/does not hold/);
      expect(() => bus[operation](task.id, "worker", 2)).toThrow(/does not hold/);
      expect(calls).toBe(claimed);
      bus.cancel(task.id);
      const cancelled = calls;
      expect(() => bus[operation](task.id, "worker", 1)).toThrow(/is cancelled/);
      expect(calls).toBe(cancelled);
    },
  );

  it.each(["setAcceptance", "fail"] as const)(
    "%s commits once with original sampling and complete observer state",
    (operation) => {
      let seconds = 100;
      let ticking = false;
      const bus = new PheromoneBus({ now: () => (ticking ? seconds++ : seconds) });
      const task = bus.submit({ title: "observable commit" });
      bus.claim(task.id, "worker");
      bus.appendEvidence(task.id, "previous proof");
      let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
      let replay: BusEvent[] = [];
      bus.subscribe(undefined, (event) => {
        // Stop the counting clock before observer queries sample it themselves.
        ticking = false;
        observed = bus.taskGet(task.id);
        replay = bus.subscribe(event.seq, () => undefined).replay;
      });
      const commits = vi.spyOn(CommandDraft.prototype, "finalize");
      try {
        seconds = 200;
        ticking = true;
        expect(bus[operation](task.id, "worker", 1, "new proof")).toBeUndefined();
        const lastSample = operation === "setAcceptance" ? 202 : 203;
        expect(seconds).toBe(lastSample + 1);
        const writes = commits.mock.results.filter(
          (result) =>
            result.type === "return" &&
            (result.value.input.facts.length > 0 || result.value.input.events.length > 0),
        );
        expect(writes).toHaveLength(1);
        expect(writes[0]?.value?.input.command).toBe(`task.${operation}`);
        expect(writes[0]?.value?.input.recordedAt).toBe(lastSample);
        expect(observed?.task.updatedAt).toBe(201);
        if (operation === "setAcceptance") {
          expect(observed).toMatchObject({
            task: { status: "claimed", acceptanceMet: true, acceptanceEvidence: "new proof" },
            lease: { agentId: "worker", generation: 1 },
          });
          expect(replay).toEqual([
            {
              seq: 4,
              kind: "task/accepted",
              emittedAt: 202,
              taskId: task.id,
              rootTaskId: task.id,
              agentId: "worker",
              generation: 1,
            },
          ]);
        } else {
          expect(observed).toMatchObject({
            task: { status: "failed", failure: "new proof", acceptanceEvidence: "previous proof" },
          });
          expect(observed?.lease).toBeUndefined();
          expect(replay).toEqual([
            {
              seq: 4,
              kind: "task/statusChanged",
              emittedAt: 203,
              taskId: task.id,
              rootTaskId: task.id,
              status: "failed",
              message: "new proof",
            },
          ]);
        }
      } finally {
        commits.mockRestore();
      }
    },
  );

  it.each([undefined, ""])(
    "preserves omitted optional fields and accepts explicit empty text %s",
    (text) => {
      const bus = new PheromoneBus(new FakeClock(100));
      const task = bus.submit({ title: "optional text" });
      // Seed a valid existing failure through the real transaction boundary, without exposing test APIs.
      const commits = vi.spyOn(BusCommands.prototype, "execute");
      try {
        bus.claim(task.id, "worker");
        const commands = commits.mock.contexts[0];
        if (!(commands instanceof BusCommands)) throw new Error("Expected real bus command owner");
        const seed = commands.draft("fixture.previousFailure");
        seed.sample(100);
        seed.add({ kind: "task.patch", id: task.id, set: { failure: "previous failure" } });
        commands.commit(seed);
      } finally {
        commits.mockRestore();
      }
      bus.appendEvidence(task.id, "previous proof");
      bus.setAcceptance(task.id, "worker", 1, text);
      expect(bus.taskGet(task.id).task.acceptanceEvidence).toBe(text ?? "previous proof");
      bus.fail(task.id, "worker", 1, text);
      expect(bus.taskGet(task.id).task).toMatchObject({
        status: "failed",
        acceptanceMet: true,
        acceptanceEvidence: text ?? "previous proof",
        failure: text ?? "previous failure",
      });
      const event = bus.subscribe(bus.lastSeq(), () => undefined).replay[0];
      if (text === undefined) expect(event).not.toHaveProperty("message");
      else expect(event?.message).toBe("");
    },
  );

  it("retains failed tasks for 600 seconds from the final sample without evidence extending it", () => {
    let seconds = 100;
    let ticking = false;
    const bus = new PheromoneBus({ now: () => (ticking ? seconds++ : seconds) });
    const task = bus.submit({ title: "failure retention" });
    bus.claim(task.id, "worker");
    seconds = 200;
    ticking = true;
    bus.fail(task.id, "worker", 1, "failed once");
    expect(seconds).toBe(204);
    ticking = false;
    seconds = 802;
    bus.appendEvidence(task.id, "late report");
    bus.sweep();
    expect(bus.taskGet(task.id).task.status).toBe("failed");
    seconds = 803;
    bus.sweep();
    expect(() => bus.taskGet(task.id)).toThrow(/Unknown task/);
  });
});
