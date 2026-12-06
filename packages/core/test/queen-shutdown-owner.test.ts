import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QueenAnt } from "../src/ant/queen.js";
import { Mailbox } from "../src/ant/mailbox.js";
import { AntRegistry } from "../src/ant/registry.js";
import { PheromoneBus, systemClock } from "../src/bus/index.js";
import type { ModelClient } from "../src/model/client.js";

const queens: QueenAnt[] = [];
const releases: Array<() => void> = [];

function gate(): { promise: Promise<void>; resolve: () => void; reject: (cause: unknown) => void } {
  let resolve!: () => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  releases.push(resolve);
  return { promise, resolve, reject };
}

function fixture(onReap: () => Promise<boolean> = async () => true): {
  queen: QueenAnt;
  registry: AntRegistry;
  bus: PheromoneBus;
  taskId: string;
} {
  const bus = new PheromoneBus(systemClock());
  const registry = new AntRegistry();
  const task = bus.submit({ title: "queen-shutdown-fixture", acceptance: "resident" });
  const lease = bus.claim(task.id, "queen");
  const queen = new QueenAnt({
    registry,
    bus,
    mailbox: new Mailbox(),
    modelClient: {} as ModelClient,
    taskId: task.id,
    generation: lease.generation,
    onReap,
  });
  queens.push(queen);
  return { queen, registry, bus, taskId: task.id };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const queen of queens) queen.close();
  await Promise.allSettled(queens.splice(0).map((queen) => queen.drain()));
  vi.useRealTimers();
});

describe("Queen shutdown keeps the original interrupt and lease owners", () => {
  it("quiesces admissions and reaper while renewing until close, including close after quiesce", async () => {
    const { queen, bus, taskId } = fixture();
    queen.startReaperCycle(60_000);
    expect(vi.getTimerCount()).toBe(2);
    const initialExpiry = bus.taskGet(taskId).lease?.expiresAt;
    expect(initialExpiry).toBeDefined();

    queen.quiesce();
    expect(vi.getTimerCount()).toBe(1);
    expect(() => queen.spawn("worker")).toThrow("蚁后已关闭");
    expect(() => queen.sendMessage("missing", "hello")).toThrow("蚁后已关闭");
    expect(() => queen.startReaperCycle()).toThrow("蚁后已关闭");
    expect(() => queen.watch(() => {})).toThrow("蚁后已关闭");
    await expect(queen.interrupt("missing")).rejects.toThrow("蚁后已关闭");
    await expect(queen.interruptAll()).rejects.toThrow("蚁后已关闭");
    vi.advanceTimersByTime(30_000);
    expect(bus.taskGet(taskId).lease?.expiresAt).toBe((initialExpiry ?? 0) + 30);

    queen.close();
    const closedExpiry = bus.taskGet(taskId).lease?.expiresAt;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(bus.taskGet(taskId).lease?.expiresAt).toBe(closedExpiry);
    await expect(queen.drain()).resolves.toBeUndefined();
  });

  it("waits for the accepted forced callback and prevents late status or signal writes", async () => {
    const { queen, registry, bus } = fixture();
    const ant = queen.spawn("worker");
    registry.setStatus(ant.id, "running");
    const physical = gate();
    const forced = vi.fn(async () => physical.promise);
    const original = queen.interrupt(ant.id, "urgent", forced);
    expect(forced).toHaveBeenCalledOnce();
    expect(queen.hasActiveWork).toBe(true);

    queen.quiesce();
    const lastSeq = bus.lastSeq();
    let drained = false;
    const closing = queen.drain();
    void closing.then(
      () => {
        drained = true;
      },
      () => {
        drained = true;
      },
    );
    await Promise.resolve();
    expect(drained).toBe(false);
    physical.resolve();
    expect(await original).toBe("running");
    await closing;
    expect(queen.hasActiveWork).toBe(false);
    expect(registry.get(ant.id)?.status).toBe("running");
    expect(bus.lastSeq()).toBe(lastSeq);
  });

  it("tracks a group once and does not start another target after quiesce", async () => {
    const { queen, registry } = fixture();
    const first = queen.spawn("worker");
    const second = queen.spawn("worker");
    registry.setStatus(first.id, "running");
    registry.setStatus(second.id, "running");
    const physical = gate();
    const forced = vi.fn(async () => physical.promise);
    const original = queen.interruptAll("urgent", forced);
    expect(forced).toHaveBeenCalledTimes(1);
    expect(queen.hasActiveWork).toBe(true);
    queen.quiesce();
    const closing = queen.drain();
    physical.resolve();
    expect(await original).toBe(1);
    await closing;
    expect(forced).toHaveBeenCalledTimes(1);
    expect(first.abortController.signal.aborted).toBe(true);
    expect(second.abortController.signal.aborted).toBe(false);
    expect(queen.hasActiveWork).toBe(false);
  });

  it("does not cancel a replacement turn while an earlier group target settles", async () => {
    const { queen, registry } = fixture();
    const first = queen.spawn("worker");
    const replaced = queen.spawn("worker");
    const last = queen.spawn("worker");
    for (const ant of [first, replaced, last]) registry.setStatus(ant.id, "running");
    const original = replaced.abortController;
    const physical = gate();
    const forced = vi.fn(async (id: string) => {
      if (id === first.id) await physical.promise;
    });
    const group = queen.interruptAll("urgent", forced);
    expect(forced.mock.calls).toEqual([[first.id]]);

    registry.setStatus(replaced.id, "completed");
    registry.resetAbort(replaced.id);
    registry.setStatus(replaced.id, "running");
    physical.resolve();

    expect(await group).toBe(3);
    expect(forced.mock.calls).toEqual([[first.id], [last.id]]);
    expect(original.signal.aborted).toBe(false);
    expect(replaced.abortController.signal.aborted).toBe(false);
    expect(replaced.status).toBe("running");
    expect(first.abortController.signal.aborted).toBe(true);
    expect(last.abortController.signal.aborted).toBe(true);
  });

  it("keeps an in-flight callback rejection for every shutdown drain", async () => {
    const { queen, registry } = fixture();
    const ant = queen.spawn("worker");
    registry.setStatus(ant.id, "running");
    const physical = gate();
    const failure = new Error("original physical result unknown");
    const original = queen.interrupt(ant.id, "urgent", async () => physical.promise);
    const rejected = expect(original).rejects.toBe(failure);
    queen.quiesce();
    const firstDrain = expect(queen.drain()).rejects.toBe(failure);
    physical.reject(failure);
    await rejected;
    await firstDrain;
    await expect(queen.drain()).rejects.toBe(failure);
  });

  it("does not replay a failure already settled and reported before quiesce", async () => {
    const { queen, registry } = fixture();
    const ant = queen.spawn("worker");
    registry.setStatus(ant.id, "running");
    const failure = new Error("already reported");
    await expect(
      queen.interrupt(ant.id, "urgent", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(queen.hasActiveWork).toBe(false);
    queen.quiesce();
    await expect(queen.drain()).resolves.toBeUndefined();
  });

  it("retains an in-flight reaper failure without replaying a previously reported cycle", async () => {
    const physical = gate();
    const failure = new Error("reaper physical close unknown");
    const callback = vi.fn(async () => {
      await physical.promise;
      return true;
    });
    const current = fixture(callback);
    const ant = current.queen.spawn("scout");
    current.registry.setStatus(ant.id, "running");
    ant.lastActiveAt = Date.now() - 180_000;
    current.queen.startReaperCycle(1_000);
    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    expect(callback).toHaveBeenCalledOnce();
    expect(current.queen.hasActiveWork).toBe(true);
    current.queen.quiesce();
    const firstDrain = expect(current.queen.drain()).rejects.toBe(failure);
    physical.reject(failure);
    await firstDrain;
    await expect(current.queen.drain()).rejects.toBe(failure);

    const oldFailure = new Error("old reaper failure already reported");
    const old = fixture(async () => {
      throw oldFailure;
    });
    const oldAnt = old.queen.spawn("scout");
    old.registry.setStatus(oldAnt.id, "running");
    oldAnt.lastActiveAt = Date.now() - 180_000;
    old.queen.startReaperCycle(1_000);
    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    await expect(old.queen.drain()).rejects.toBe(oldFailure);
    old.queen.quiesce();
    await expect(old.queen.drain()).resolves.toBeUndefined();
  });

  it("captures the original owner before an abort listener can quiesce reentrantly", async () => {
    const { queen, registry } = fixture();
    const ant = queen.spawn("worker");
    registry.setStatus(ant.id, "running");
    ant.abortController.signal.addEventListener("abort", () => queen.quiesce(), { once: true });
    const forced = vi.fn(async () => {});
    const original = queen.interrupt(ant.id, "urgent", forced);
    expect(queen.hasActiveWork).toBe(true);
    expect(await original).toBe("running");
    await queen.drain();
    expect(forced).not.toHaveBeenCalled();
  });
});
