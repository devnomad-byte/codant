import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import type { Clock } from "../src/bus/clock.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusCommands, CommandDraft } from "../src/bus/command-draft.js";
import type { BusEvent } from "../src/bus/events.js";

function alarmFixture(clock: Clock): { bus: PheromoneBus; taskId: string; signalId: string } {
  const bus = new PheromoneBus(clock);
  const task = bus.submit({ title: "alarm transaction" });
  bus.claim(task.id, "worker");
  const signal = bus.deposit(task.id, "worker", 1, "alarm", 1);
  return { bus, taskId: task.id, signalId: signal.id };
}

describe("DDD04 B2e2/B2f final command migration", () => {
  it.each([
    ...[0, 1, 2].map((sample) => ["alarm", sample] as const),
    ...[0, 1].map((sample) => ["register", sample] as const),
    ...[0, 1].map((sample) => ["status", sample] as const),
  ])("keeps %s atomic at invalid clock sample %i", (operation, badSample) => {
    let calls = 0;
    let failing = false;
    const { bus, taskId, signalId } = alarmFixture({
      now: () => (failing && calls++ === badSample ? -1 : 100),
    });
    bus.registerAgent({ id: "worker", caste: "worker" });
    bus.setAgentStatus("worker", "busy", taskId);
    const before = bus.state();
    const card = bus.taskGet(taskId);
    failing = true;
    expect(() => {
      if (operation === "alarm") bus.resolveAlarm(signalId, "worker", 1);
      else if (operation === "register") bus.registerAgent({ id: "new", caste: "worker" });
      else bus.setAgentStatus("worker", "idle");
    }).toThrow();
    failing = false;
    expect(bus.state()).toEqual(before);
    expect(bus.taskGet(taskId)).toEqual(card);
    expect(bus.unresolvedAlarms(taskId)).toEqual([signalId]);
  });

  it.each(["alarm", "register", "status"] as const)(
    "%s commit failure exposes neither records nor notifications",
    (operation) => {
      const { bus, taskId, signalId } = alarmFixture(new FakeClock(100));
      bus.registerAgent({ id: "worker", caste: "worker" });
      bus.setAgentStatus("worker", "busy", taskId);
      const before = bus.state();
      const observed: BusEvent[] = [];
      bus.subscribe(undefined, (event) => observed.push(event));
      const commit = vi
        .spyOn(BusCommands.prototype, operation === "alarm" ? "execute" : "commit")
        .mockImplementationOnce(() => {
          throw new Error("commit unavailable");
        });
      try {
        expect(() => {
          if (operation === "alarm") bus.resolveAlarm(signalId, "worker", 1);
          else if (operation === "register") bus.registerAgent({ id: "new", caste: "worker" });
          else bus.setAgentStatus("worker", "idle");
        }).toThrow("commit unavailable");
      } finally {
        commit.mockRestore();
      }
      expect(bus.state()).toEqual(before);
      expect(bus.unresolvedAlarms(taskId)).toEqual([signalId]);
      expect(observed).toEqual([]);
    },
  );

  it.each([-1, 3, 4, 5])(
    "stages root completion and resolved overlay atomically at fault index %i",
    (badSample) => {
      let second = 100;
      let ticking = false;
      const bus = new PheromoneBus({
        now: () => {
          if (!ticking) return second;
          const now = second++;
          return now === 200 + badSample ? -1 : now;
        },
      });
      const commits = vi.spyOn(BusCommands.prototype, "commit");
      const finalized = vi.spyOn(CommandDraft.prototype, "finalize");
      try {
        const root = bus.submit({ title: "root" });
        bus.claim(root.id, "parent");
        const [child] = bus.decompose(root.id, "parent", 1, [{ title: "child" }]);
        if (!child) throw new Error("Expected child");
        bus.claim(child.id, "worker");
        const alarm = bus.deposit(child.id, "worker", 1, "alarm", 1);
        bus.setAcceptance(root.id, "parent", 1);
        bus.release(root.id, "parent", 1);
        // A recovered projection may track a descendant outside the active dependency set.
        const commands = commits.mock.contexts[0];
        if (!(commands instanceof BusCommands)) throw new Error("Expected commands");
        const seed = commands.draft("fixture.dependencies");
        seed.sample(100);
        seed.add({ kind: "task.patch", id: root.id, set: { dependencies: [] } });
        commands.commit(seed);
        commits.mockClear();
        finalized.mockClear();
        let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
        let unresolved: string[] | undefined;
        let replay: BusEvent[] = [];
        bus.subscribe(undefined, (event) => {
          if (event.kind !== "signal/resolved") return;
          ticking = false;
          observed = bus.taskGet(root.id);
          unresolved = bus.unresolvedAlarms(child.id);
          replay = bus.subscribe(event.seq, () => undefined).replay;
        });
        const before = bus.state();
        second = 200;
        ticking = true;
        if (badSample >= 0) {
          expect(() => bus.resolveAlarm(alarm.id, "worker", 1)).toThrow();
          ticking = false;
          expect(bus.state()).toEqual(before);
          expect(bus.unresolvedAlarms(child.id)).toEqual([alarm.id]);
          expect(observed).toBeUndefined();
          expect(
            finalized.mock.results.flatMap((result) =>
              result.type === "return" &&
              (result.value.input.facts.length || result.value.input.events.length)
                ? [result.value.input]
                : [],
            ),
          ).toEqual([]);
          return;
        }
        bus.resolveAlarm(alarm.id, "worker", 1);
        expect(second).toBe(206);
        expect(observed?.task).toMatchObject({ status: "completed", updatedAt: 203 });
        expect(unresolved).toEqual([]);
        const writes = finalized.mock.results.flatMap((result) =>
          result.type === "return" &&
          (result.value.input.facts.length || result.value.input.events.length)
            ? [result.value.input]
            : [],
        );
        expect(writes).toHaveLength(1);
        const input = writes[0];
        expect(input).toMatchObject({ command: "signal.resolve", recordedAt: 205 });
        expect(input?.facts.map((fact) => fact.kind)).toEqual(["signal.resolve", "task.patch"]);
        expect(replay.map((event) => [event.kind, event.emittedAt])).toEqual([
          ["signal/resolved", 202],
          ["task/statusChanged", 205],
        ]);
        expect(bus.taskGet(child.id).task.status).toBe("running");
      } finally {
        finalized.mockRestore();
        commits.mockRestore();
      }
    },
  );

  it.each(["pending", "cancelled", "failed", "expired", "non-alarm"] as const)(
    "keeps %s resolution rejection free of mutations and extra clock reads",
    (mode) => {
      let now = 100;
      let calls = 0;
      const { bus, taskId, signalId } = alarmFixture({
        now: () => {
          calls++;
          return now;
        },
      });
      const intent = bus.taskGet(taskId).signals[0];
      if (mode === "pending") bus.release(taskId, "worker", 1);
      if (mode === "cancelled") bus.cancel(taskId);
      if (mode === "failed") bus.fail(taskId, "worker", 1);
      if (mode === "expired") now = 220;
      const seq = bus.lastSeq();
      const start = calls;
      expect(() =>
        bus.resolveAlarm(mode === "non-alarm" ? (intent?.id ?? "") : signalId, "worker", 1),
      ).toThrow();
      expect(calls - start).toBe(mode === "expired" ? 1 : 0);
      expect(bus.lastSeq()).toBe(seq);
      expect(bus.unresolvedAlarms(taskId)).toEqual([signalId]);
    },
  );

  it("preserves the three alarm samples, held-lease gate and rejected-input short circuits", () => {
    let samples: number[] = [];
    let calls = 0;
    const { bus, taskId, signalId } = alarmFixture({
      now: () => {
        calls++;
        return samples.shift() ?? 100;
      },
    });
    for (const attempt of [
      () => bus.resolveAlarm("missing", "worker", 1),
      () => bus.resolveAlarm(signalId, "other", 1),
      () => bus.resolveAlarm(signalId, "worker", 2),
    ]) {
      const start = calls;
      expect(attempt).toThrow();
      expect(calls).toBe(start);
    }
    const commits = vi.spyOn(CommandDraft.prototype, "finalize");
    try {
      samples = [200, 150, 125];
      const start = calls;
      bus.resolveAlarm(signalId, "worker", 1);
      expect(calls - start).toBe(3);
      const writes = commits.mock.results.flatMap((result) =>
        result.type === "return" &&
        (result.value.input.facts.length || result.value.input.events.length)
          ? [result.value.input]
          : [],
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        recordedAt: 200,
        facts: [{ kind: "signal.resolve", resolved: { by: "worker", at: 150 } }],
        events: [{ kind: "signal/resolved", emittedAt: 125 }],
      });
      expect(bus.taskGet(taskId).task.status).toBe("running");
      const resolvedStart = calls;
      expect(() => bus.resolveAlarm(signalId, "worker", 1)).toThrow(/unresolved alarm/);
      expect(calls).toBe(resolvedStart);
    } finally {
      commits.mockRestore();
    }
  });

  it("publishes complete agent state and explicit currentTaskId clearing with original clocks", () => {
    let second = 100;
    let ticking = true;
    const bus = new PheromoneBus({ now: () => (ticking ? second++ : second) });
    const observed: ReturnType<PheromoneBus["state"]>["agents"][] = [];
    bus.subscribe(undefined, () => {
      ticking = false;
      observed.push(bus.state().agents);
    });
    const commits = vi.spyOn(BusCommands.prototype, "commit");
    try {
      bus.registerAgent({ id: "worker", caste: "worker" });
      expect(second).toBe(102);
      ticking = true;
      bus.setAgentStatus("worker", "busy", "task");
      expect(second).toBe(104);
      ticking = true;
      bus.setAgentStatus("worker", "idle", undefined);
      expect(second).toBe(106);
      expect(observed).toEqual([
        [{ id: "worker", caste: "worker", status: "idle", heartbeatAt: 100 }],
        [
          {
            id: "worker",
            caste: "worker",
            status: "busy",
            heartbeatAt: 102,
            currentTaskId: "task",
          },
        ],
        [{ id: "worker", caste: "worker", status: "idle", heartbeatAt: 104 }],
      ]);
      expect(commits.mock.calls[2]?.[0].finalize().input).toMatchObject({
        command: "agent.patch",
        recordedAt: 105,
        facts: [
          {
            kind: "agent.patch",
            id: "worker",
            clear: ["currentTaskId"],
            set: { status: "idle", heartbeatAt: 104 },
          },
        ],
        events: [{ kind: "agent/statusChanged", agentId: "worker", note: "idle", emittedAt: 105 }],
      });
    } finally {
      commits.mockRestore();
    }
  });

  it("rejects invalid agent fields before state changes and short-circuits unknown/duplicate agents", () => {
    let calls = 0;
    const bus = new PheromoneBus({
      now: () => {
        calls++;
        return 100;
      },
    });
    bus.registerAgent({ id: "worker", caste: "worker" });
    bus.setAgentStatus("worker", "busy", "task");
    const before = bus.state();
    for (const attempt of [
      () => bus.registerAgent({ id: "", caste: "worker" }),
      () => bus.registerAgent({ id: "new", caste: 12 as unknown as string }),
      () => bus.setAgentStatus("worker", "wrong" as "idle"),
      () => bus.setAgentStatus("worker", "idle", ""),
    ]) {
      expect(attempt).toThrow();
      expect(bus.state()).toEqual(before);
    }
    const start = calls;
    expect(() => bus.registerAgent({ id: "worker", caste: "other" })).toThrow(/already registered/);
    expect(() => bus.setAgentStatus("unknown", "idle")).toThrow(/Unknown agent/);
    expect(calls).toBe(start);
  });
});
