import { describe, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { CommandDraft } from "../src/bus/command-draft.js";
import { BusEvents } from "../src/bus/events.js";
import type { ProjectionRow } from "../src/bus/journal.js";

describe("DDD04 B2b command staging", () => {
  it("installs a complete task before publication and returns the prepared detached result", () => {
    const bus = new PheromoneBus(new FakeClock());
    const input = { title: "original", acceptance: "verified" };
    let observed: ReturnType<PheromoneBus["taskGet"]> | undefined;
    bus.subscribe(undefined, (event) => {
      if (event.kind !== "task/created" || event.taskId === undefined) return;
      observed = bus.taskGet(event.taskId);
      bus.claim(event.taskId, "worker");
      input.title = "changed during delivery";
    });
    const result = bus.submit(input);
    expect(observed).toMatchObject({ task: { status: "pending", title: "original" }, signals: [] });
    expect(result).toMatchObject({ status: "pending", title: "original", acceptance: "verified" });
    result.dependencies.push("outside mutation");
    expect(bus.taskGet(result.id).task).toMatchObject({ status: "claimed", dependencies: [] });
  });

  it.each([
    [-1, 10],
    [10, -1],
    [10, Number.NaN],
  ])(
    "rejects invalid command timestamps %s/%s before exposing tasks or events",
    (createdAt, emittedAt) => {
      let calls = 0;
      const bus = new PheromoneBus({ now: () => [createdAt, emittedAt][calls++] ?? 20 });
      expect(() => bus.submit({ title: "invalid clock" })).toThrow();
      expect(bus.lastSeq()).toBe(0);
      expect(bus.state().tasks).toEqual([]);
      expect(bus.submit({ title: "valid following command" }).title).toBe(
        "valid following command",
      );
    },
  );

  it("keeps invalid evidence updates atomic and bounds the marked fact-only preview", () => {
    let seconds = 10;
    const bus = new PheromoneBus({ now: () => seconds });
    const task = bus.submit({ title: "evidence" });
    bus.appendEvidence(task.id, "before");
    const before = bus.taskGet(task.id);
    seconds = -1;
    expect(() => bus.appendEvidence(task.id, "must not be installed")).toThrow();
    seconds = 11;
    expect(bus.taskGet(task.id)).toEqual(before);
    bus.appendEvidence(task.id, "x".repeat(9_000));
    expect(bus.taskGet(task.id).task.acceptanceEvidence).toContain("preview truncated");
    expect(bus.taskGet(task.id).task.acceptanceEvidence?.length).toBeLessThanOrEqual(8_000);
    expect(bus.lastSeq()).toBe(1);
  });

  it("does not expose the resolved alarm marker by reference", () => {
    const bus = new PheromoneBus(new FakeClock(10));
    const task = bus.submit({ title: "alarm" });
    const lease = bus.claim(task.id, "worker");
    const signal = bus.deposit(task.id, "worker", lease.generation, "alarm", 1);
    bus.resolveAlarm(signal.id, "worker", lease.generation);
    const exposed = bus.taskGet(task.id).signals.find((item) => item.id === signal.id);
    if (!exposed?.resolved) throw new Error("Expected resolved alarm");
    exposed.resolved.by = "outside mutation";
    exposed.resolved.at = 999;
    expect(bus.taskGet(task.id).signals.find((item) => item.id === signal.id)?.resolved).toEqual({
      by: "worker",
      at: 10,
    });
  });

  it("samples submit twice and fact-only evidence once without extra clock reads", () => {
    let seconds = 100;
    const bus = new PheromoneBus({ now: () => seconds++ });
    const task = bus.submit({ title: "clock" });
    expect(seconds).toBe(102);
    bus.appendEvidence(task.id, "proof");
    expect(seconds).toBe(103);
    expect(bus.subscribe(1, () => undefined).replay[0]?.emittedAt).toBe(101);
    expect(bus.taskGet(task.id).task.updatedAt).toBe(102);
  });

  it("keeps active-work checks and task exclusions unchanged", () => {
    const bus = new PheromoneBus(new FakeClock());
    const task = bus.submit({ title: "work" });
    expect(bus.hasActiveWork()).toBe(false);
    const lease = bus.claim(task.id, "worker");
    expect(bus.hasActiveWork()).toBe(true);
    expect(bus.hasActiveWork(new Set([task.id]))).toBe(false);
    bus.release(task.id, "worker", lease.generation);
    expect(bus.hasActiveWork()).toBe(false);
  });

  it("preserves legacy completion when a release observer appends evidence", () => {
    const clock = new FakeClock(10);
    const bus = new PheromoneBus(clock);
    const task = bus.submit({ title: "release" });
    const lease = bus.claim(task.id, "worker");
    bus.setAcceptance(task.id, "worker", lease.generation, "accepted");
    bus.subscribe(undefined, (event) => {
      if (event.kind === "lease/released") bus.appendEvidence(task.id, "observer proof");
    });
    bus.release(task.id, "worker", lease.generation);
    expect(bus.taskGet(task.id).task).toMatchObject({
      status: "completed",
      acceptanceEvidence: "accepted\nobserver proof",
    });
    clock.advance(599);
    bus.appendEvidence(task.id, "late proof");
    expect(bus.taskGet(task.id).task.status).toBe("completed");
    clock.advance(1);
    bus.sweep();
    expect(() => bus.taskGet(task.id)).toThrow(/Unknown task/);
  });

  it("finalizes from the baseline using all samples without sharing input, overlay or receipt objects", () => {
    const baseline: ProjectionRow = {
      kind: "task",
      value: {
        id: "task",
        rootTaskId: "task",
        title: "task",
        acceptance: "done",
        status: "pending",
        dependencies: [],
        acceptanceMet: false,
        createdAt: 1,
        updatedAt: 1,
        nextGeneration: 0,
        acceptanceEvidence: "e".repeat(8_000),
      },
    };
    const draft = new CommandDraft("task.cancel", (kind, id) =>
      kind === "task" && id === "task" ? baseline : undefined,
    );
    const set = { status: "cancelled" as const, updatedAt: draft.sample(20) };
    draft.add({ kind: "task.patch", id: "task", set });
    set.updatedAt = 999;
    const overlay = draft.read("task", "task");
    if (overlay?.kind !== "task") throw new Error("Expected staged task");
    expect(overlay.terminalRecordedAt).toBe(20);
    overlay.value.dependencies.push("outside mutation");
    draft.sample(30);
    draft.sample(25);
    const first = draft.finalize();
    expect(first.input).toMatchObject({
      recordedAt: 30,
      events: [],
      facts: [{ kind: "task.patch", id: "task", set: { status: "cancelled", updatedAt: 20 } }],
    });
    expect(JSON.stringify(first.input.facts).length).toBeLessThan(150);
    expect(first.projections[0]).toMatchObject({
      terminalRecordedAt: 30,
      value: { dependencies: [] },
    });
    expect(baseline.value.status).toBe("pending");
    if (first.projections[0]?.kind !== "task") throw new Error("Expected final task");
    first.projections[0].value.dependencies.push("receipt mutation");
    expect(draft.finalize().projections[0]).toMatchObject({ value: { dependencies: [] } });
  });

  it("freezes the aggregate after post-install log failure instead of accepting another command", () => {
    const bus = new PheromoneBus(new FakeClock());
    const existing = bus.submit({ title: "existing" });
    const fault = vi.spyOn(BusEvents.prototype, "emitBatch").mockImplementationOnce(() => {
      throw new Error("log install failed");
    });
    try {
      expect(() => bus.submit({ title: "commit uncertain" })).toThrow("log install failed");
    } finally {
      fault.mockRestore();
    }
    for (const action of [
      () => bus.submit({ title: "must reject" }),
      () => bus.appendEvidence(existing.id, "must reject"),
      () => bus.claim(existing.id, "worker"),
      () => bus.registerAgent({ id: "worker", caste: "worker" }),
      () => bus.setAgentStatus("worker", "busy"),
      () => bus.sweep(),
      () => bus.state(),
    ])
      expect(action).toThrow(/请检查原因并保留已有数据/);
  });
});
