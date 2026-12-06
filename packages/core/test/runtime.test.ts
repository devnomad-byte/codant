import { describe, expect, it } from "vitest";

import { FakeClock } from "../src/bus/clock.js";
import { PheromoneBus } from "../src/bus/bus.js";
import type { BusEvent } from "../src/bus/events.js";
import { MockRuntime } from "../src/bus/runtime.js";

function setup(options?: { maxConcurrentAnts?: number }) {
  const clock = new FakeClock();
  const bus = new PheromoneBus(clock);
  const runtime = new MockRuntime({
    bus,
    clock,
    maxConcurrentAnts: options?.maxConcurrentAnts,
  });
  const events: BusEvent[] = [];
  bus.subscribe(undefined, (event) => events.push(event));
  return { clock, bus, runtime, events };
}

async function pumpUntil(
  runtime: MockRuntime,
  bus: PheromoneBus,
  taskId: string,
  maxPumps = 30,
): Promise<number> {
  for (let pump = 0; pump < maxPumps; pump += 1) {
    if (["completed", "failed", "cancelled"].includes(bus.taskGet(taskId).task.status)) {
      return pump;
    }
    await runtime.pump();
  }
  return maxPumps;
}

describe("M1 simple hunt closes the loop with a single ant", () => {
  it("claims, deposits trails, and completes terminally", async () => {
    const { bus, runtime, events } = setup();
    const taskId = runtime.submit({ title: "fix readme", scenario: "simple" });
    expect(runtime.antCount).toBe(1); // 密度默认独居
    const pumps = await pumpUntil(runtime, bus, taskId);
    expect(pumps).toBeLessThan(30);
    const task = bus.taskGet(taskId).task;
    expect(task.status).toBe("completed");
    expect(task.acceptanceMet).toBe(true);
    const trails = events.filter(
      (event) => event.kind === "signal/deposited" && event.signalType === "trail",
    );
    expect(trails).toHaveLength(3);
    const claimants = events.filter((event) => event.kind === "lease/claimed");
    expect(claimants).toHaveLength(1);
  });
});

describe("M2 fork decomposes and completes children before the root", () => {
  it("creates two children, finishes both, then completes the root", async () => {
    const { bus, runtime, events } = setup();
    const rootId = runtime.submit({ title: "migrate sdk", scenario: "fork" });
    await pumpUntil(runtime, bus, rootId);
    expect(bus.taskGet(rootId).task.status).toBe("completed");
    const children = bus.taskGet(rootId).task.dependencies;
    expect(children).toHaveLength(2);
    for (const childId of children) {
      expect(bus.taskGet(childId).task.status).toBe("completed");
    }
    const childCreated = events.filter(
      (event) => event.kind === "task/created" && event.taskId !== rootId,
    );
    expect(childCreated).toHaveLength(2);
  });
});

describe("M4 stale worker recovers through generation fencing", () => {
  it("expires the lease, re-claims at a higher generation, and still completes", async () => {
    const { clock, bus, runtime, events } = setup();
    const taskId = runtime.submit({ title: "stalled worker", scenario: "stale" });
    await runtime.pump(); // claim
    await runtime.pump(); // turn 1 trail
    clock.advance(121); // lease TTL elapsed while the ant stalls
    await pumpUntil(runtime, bus, taskId);
    expect(bus.taskGet(taskId).task.status).toBe("completed");
    const claims = events.filter((event) => event.kind === "lease/claimed");
    expect(claims.length).toBeGreaterThanOrEqual(2);
    const generations = claims.map((event) => event.generation ?? 0);
    expect(Math.max(...generations)).toBeGreaterThan(Math.min(...generations));
    expect(events.some((event) => event.kind === "lease/expired")).toBe(true);
  });
});

describe("M5 alarm blocks the root until explicitly resolved", () => {
  it("deposits, resolves, then completes child and root", async () => {
    const { bus, runtime, events } = setup();
    const rootId = runtime.submit({ title: "flaky build", scenario: "alarm" });
    let midRunBlocked = false;
    for (let pump = 0; pump < 6; pump += 1) {
      await runtime.pump();
      const root = bus.taskGet(rootId).task;
      const children = root.dependencies;
      if (
        children.length > 0 &&
        children.some((id) => bus.taskGet(id).task.status !== "completed")
      ) {
        if (root.status !== "completed") midRunBlocked = true;
      }
    }
    expect(midRunBlocked).toBe(true);
    await pumpUntil(runtime, bus, rootId);
    expect(bus.taskGet(rootId).task.status).toBe("completed");
    expect(events.some((event) => event.kind === "signal/resolved")).toBe(true);
    const alarms = events.filter(
      (event) => event.kind === "signal/deposited" && event.signalType === "alarm",
    );
    expect(alarms).toHaveLength(2); // two children each raise and resolve one alarm
    expect(events.filter((event) => event.kind === "signal/resolved")).toHaveLength(2);
  });
});

describe("M6 over-limit deposit is rejected and retried smaller", () => {
  it("emits signal/rejected then completes with a legal deposit", async () => {
    const { bus, runtime, events } = setup();
    const taskId = runtime.submit({ title: "noisy ant", scenario: "cap" });
    await pumpUntil(runtime, bus, taskId);
    expect(bus.taskGet(taskId).task.status).toBe("completed");
    const rejected = events.filter((event) => event.kind === "signal/rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBe("depositLimit");
    expect(rejected[0]?.amount).toBe(15);
    const trails = events.filter(
      (event) => event.kind === "signal/deposited" && event.signalType === "trail",
    );
    expect(trails).toHaveLength(1); // retry deposit of 3 succeeded
  });
});

describe("T14 density guardrail", () => {
  it("caps concurrent ants at the configured maximum under a fork scenario", async () => {
    const { bus, runtime } = setup({ maxConcurrentAnts: 2 });
    const rootId = runtime.submit({ title: "bounded fork", scenario: "fork" });
    for (let pump = 0; pump < 10; pump += 1) {
      await runtime.pump();
      expect(runtime.antCount).toBeLessThanOrEqual(2);
    }
    await pumpUntil(runtime, bus, rootId);
    expect(runtime.antCount).toBe(2);
    expect(bus.taskGet(rootId).task.status).toBe("completed");
  });

  it("keeps a simple hunt at exactly one ant", async () => {
    const { bus, runtime } = setup();
    const taskId = runtime.submit({ title: "solo", scenario: "simple" });
    await pumpUntil(runtime, bus, taskId);
    expect(runtime.antCount).toBe(1);
  });
});
