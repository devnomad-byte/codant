import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AntRegistry } from "@codant/core/ant";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutReview } from "../src/scout-review.js";

const mocks = vi.hoisted(() => ({ diff: vi.fn(), model: vi.fn() }));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  buildChangeDiff: mocks.diff,
  reviewDiff: mocks.model,
}));
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.diff.mockResolvedValue("+ fixture");
  mocks.model.mockResolvedValue({ verdict: "pass", findings: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function fixture() {
  const bus = new PheromoneBus(new FakeClock()),
    registry = new AntRegistry();
  const task = bus.submit({ title: "review cancellation" });
  bus.claim(task.id, "worker");
  bus.complete(task.id, "worker", 1);
  return {
    bus,
    registry,
    task,
    review: new ScoutReview(bus, {} as ModelClient, registry),
    worker: { takeChanged: () => new Map() } as Ant.WorkerAnt,
  };
}

it.each(["early", "diff"] as const)(
  "does not begin a model review after %s task cancellation",
  async (at) => {
    const f = fixture(),
      controller = new AbortController(),
      diff = Promise.withResolvers<string>();
    const reason = new Error("review task cancelled");
    if (at === "early") controller.abort(reason);
    else mocks.diff.mockReturnValue(diff.promise);
    const outcome = f.review
      .review(f.task.id, "unused", f.worker, controller.signal)
      .catch((error: unknown) => error);
    if (at === "diff") {
      controller.abort(reason);
      diff.resolve("+ late fixture");
    }
    expect(await outcome).toBe(reason);
    expect(mocks.model).not.toHaveBeenCalled();
    expect(f.registry.list()).toEqual([]);
  },
);

it.each(["task", "soldier", "stop"] as const)(
  "owns an ignored %s abort until the real review returns without passing late evidence",
  async (who) => {
    const f = fixture(),
      controller = new AbortController(),
      response = Promise.withResolvers<unknown>();
    mocks.model.mockReturnValue(response.promise);
    let settled = false;
    const outcome = f.review
      .review(f.task.id, "unused", f.worker, controller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    const soldier = f.registry.list().find((handle) => handle.caste === "soldier");
    if (!soldier) throw new Error("Expected a live soldier");
    const reason = new Error("owned review aborted");
    if (who === "task") controller.abort(reason);
    else if (who === "soldier") f.registry.get(soldier.id)?.abortController.abort(reason);
    else f.review.stop();
    expect((mocks.model.mock.calls[0]?.[3] as AbortSignal | undefined)?.aborted).toBe(true);
    expect(settled).toBe(false);
    response.resolve({ verdict: "pass", findings: [] });
    if (who === "stop") await outcome;
    else expect(await outcome).toBe(reason);
    expect(f.bus.depositedTotals(f.task.id).success).toBe(0);
    expect(f.registry.list()).toEqual([]);
  },
);
