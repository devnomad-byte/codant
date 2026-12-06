import { expect, it, vi } from "vitest";
import { ExecutionLease } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";

import { ScoutTaskHooks } from "../src/scout-task-hooks.js";
import { ScoutTaskOwner } from "../src/scout-task-owner.js";

type FailureDeps = Parameters<typeof ScoutTaskHooks.finishFailure>[0];
type FailureOwner = Parameters<typeof ScoutTaskHooks.finishFailure>[1];

// Real hooks, formatter, bus, lease and deferred TaskOwner retirement. All physical/history/model
// ports below are RAM-only: no filesystem, process, model, fixture directory or deletion is used.
it("retains nested failure identity and publishes redacted late causes only after resources settle", async () => {
  const bus = new PheromoneBus(new FakeClock()),
    task = bus.submit({ title: "RAM pre-model freeze failure" }),
    agentId = "ram-worker",
    claim = bus.claim(task.id, agentId),
    gate = Promise.withResolvers<undefined>(),
    ownerFailures: unknown[] = [],
    order: string[] = [];
  const tasks = new ScoutTaskOwner(
    (error) => ownerFailures.push(error),
    () => {},
  );
  const done = tasks.start(task.id, () => gate.promise);
  const record = tasks.capture(task.id);
  if (record === undefined) throw new Error("RAM original TaskRecord missing");
  const owned = new ExecutionLease({
    bus,
    taskId: task.id,
    agentId,
    generation: claim.generation,
    signal: record.controller.signal,
  });
  tasks.bindLease(task.id, { agentId, generation: claim.generation });
  tasks.holdExecution(task.id, owned);
  const secret = "FAKE_CHECKER_KEY_123456",
    primary = Object.freeze(new Error(`freeze-checks primary; api_key=${secret}`)),
    checkClose = Object.freeze(new Error("checker close unconfirmed")),
    resource = Object.freeze(new Error("late original resource unconfirmed"));
  let resourcesConfirmed = false;
  tasks.bindResources(task.id, () => {
    order.push("resources.check");
    if (!resourcesConfirmed) throw resource;
  });
  const deferred = vi.spyOn(tasks, "deferFailure");
  const history = {
    seal: vi.fn(() => {
      order.push("history.seal");
    }),
    recordFailure: vi.fn(() => {
      order.push("history.failure");
    }),
    close: vi.fn(async () => {
      order.push("history.close");
    }),
    note: vi.fn(() => {
      order.push("history.note");
    }),
    assertSettled: vi.fn(() => {
      order.push("history.settled");
    }),
  } satisfies Pick<
    FailureDeps["history"],
    "seal" | "recordFailure" | "close" | "note" | "assertSettled"
  >;
  const preparation = {
    finishChecks: vi.fn(async () => {
      order.push("checks.finish");
      throw checkClose;
    }),
    finishArtifact: vi.fn(async () => {
      order.push("artifact.finish");
    }),
  } satisfies Pick<FailureOwner["preparation"], "finishChecks" | "finishArtifact">;
  const subtasks = {
    closeDescendants: vi.fn(async (_id: string, guard: () => void) => {
      order.push("descendants.close");
      guard();
    }),
    assertDescendantsSettled: vi.fn(() => {
      order.push("descendants.settled");
    }),
    descendants: vi.fn((): string[] => []),
  } satisfies Pick<
    FailureDeps["subtasks"],
    "closeDescendants" | "assertDescendantsSettled" | "descendants"
  >;
  const memories = {
    scheduleTaskMemory: vi.fn(async () => {
      throw new Error("RAM model port must not run during drain");
    }),
    extractAntibodyOnFailure: vi.fn(async () => {
      throw new Error("RAM model port must not run during drain");
    }),
  } satisfies Pick<FailureDeps["memories"], "scheduleTaskMemory" | "extractAntibodyOnFailure">;
  const onFatal = vi.fn();
  try {
    const failure: unknown = await ScoutTaskHooks.finishFailure(
      {
        bus,
        tasks,
        onFatal,
        history: history as FailureDeps["history"],
        subtasks: subtasks as FailureDeps["subtasks"],
        memories: memories as FailureDeps["memories"],
      },
      {
        taskId: task.id,
        worker: { id: agentId } as FailureOwner["worker"],
        preparation: preparation as FailureOwner["preparation"],
        owned,
        generation: claim.generation,
        executionRoot: { semanticRoot: "RAM-workspace" } as FailureOwner["executionRoot"],
        signal: record.controller.signal,
      },
      primary,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    const final = failure as AggregateError;
    const checked = (final.errors as unknown[])[0] as AggregateError;
    expect(checked).toBeInstanceOf(AggregateError);
    expect((checked.errors as unknown[])[0]).toBe(primary);
    expect((checked.errors as unknown[])[1]).toBe(checkClose);
    expect(checked.cause).toBe(primary);
    expect((final.errors as unknown[])[1]).toBe(resource);
    expect(final.cause).toBe(checked);
    expect(primary.message).toBe(`freeze-checks primary; api_key=${secret}`);
    expect(history.recordFailure).toHaveBeenCalledExactlyOnceWith(task.id, primary);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    const early = bus.taskGet(task.id).task.acceptanceEvidence ?? "";
    expect(early).toContain("freeze-checks primary");
    expect(early).toContain("checker close unconfirmed");
    expect(early).toContain("[REDACTED_SECRET]");
    expect(early).not.toContain(secret);
    expect(early).not.toContain(resource.message);
    expect(order).toEqual([
      "history.seal",
      "history.failure",
      "history.close",
      "checks.finish",
      "artifact.finish",
      "history.note",
      "resources.check",
      "descendants.close",
      "descendants.settled",
    ]);
    expect(deferred).toHaveBeenCalledTimes(1);
    expect(deferred.mock.calls[0]?.[0]).toBe(task.id);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(bus.taskGet(task.id).task.failure).toBeUndefined();
    gate.resolve(undefined);
    await tasks.drainBusiness();
    expect(tasks.settleResources()).toContain(resource);
    expect(tasks.capture(task.id)).toBe(record);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    resourcesConfirmed = true;
    expect(tasks.settleResources()).toEqual([]);
    await done; // The real TaskOwner invokes its original deferred callback, then closes the lease.
    const terminal = bus.taskGet(task.id).task;
    expect(terminal.status).toBe("failed");
    expect(terminal.failure).toContain("freeze-checks primary");
    expect(terminal.failure).toContain("checker close unconfirmed");
    expect(terminal.failure).toContain(resource.message);
    expect(terminal.failure).toContain("[REDACTED_SECRET]");
    expect(terminal.failure).not.toContain(secret);
    expect(bus.taskGet(task.id).task.acceptanceEvidence).toBe(early);
    expect(history.assertSettled).toHaveBeenCalledExactlyOnceWith(task.id);
    expect(memories.scheduleTaskMemory).not.toHaveBeenCalled();
    expect(memories.extractAntibodyOnFailure).not.toHaveBeenCalled();
    expect(ownerFailures.length).toBeGreaterThan(0);
    expect(ownerFailures.every((error) => error === resource)).toBe(true);
    expect(tasks.hasActiveWork).toBe(false);
  } finally {
    resourcesConfirmed = true;
    gate.resolve(undefined);
    await tasks.drainBusiness();
    const unsettled = tasks.settleResources();
    owned.close();
    deferred.mockRestore();
    expect(unsettled).toEqual([]);
    expect(tasks.hasActiveWork).toBe(false);
    await done;
  }
});
