import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { BusEvent } from "../src/bus/events.js";

describe("DDD04 A1/A2a bus module extraction", () => {
  it("keeps the bus aggregate below the 700-line extraction boundary", () => {
    const source = readFileSync(new URL("../src/bus/bus.ts", import.meta.url), "utf8");
    expect(source.trimEnd().split(/\r?\n/).length).toBeLessThan(700);
  });

  it("preserves the current root-scoped state projection and detached task/agent views", () => {
    const bus = new PheromoneBus(new FakeClock());
    bus.registerAgent({ id: "ant-1", caste: "worker" });
    const root = bus.submit({ title: "root" });
    const lease = bus.claim(root.id, "ant-1");
    const [child] = bus.decompose(root.id, "ant-1", lease.generation, [{ title: "child" }]);
    const unrelated = bus.submit({ title: "unrelated" });
    bus.deposit(root.id, "ant-1", lease.generation, "trail", 3, "trail note");
    bus.setAgentStatus("ant-1", "busy", root.id);
    const view = bus.state(child?.id);

    expect(view.tasks.map((task) => task.id)).toEqual([root.id, child?.id]);
    expect(view.tasks.some((task) => task.id === unrelated.id)).toBe(false);
    expect(view.signals).toEqual([
      { taskId: root.id, type: "intent", effective: 1, count: 1 },
      { taskId: root.id, type: "trail", effective: 3, count: 1 },
    ]);
    expect(view.lastSeq).toBe(bus.lastSeq());
    expect(view.agents[0]).toMatchObject({ status: "busy", currentTaskId: root.id });
    view.tasks[0]?.dependencies.push("not a real dependency");
    if (view.agents[0]) view.agents[0].status = "stopped";
    expect(bus.taskGet(root.id).task.dependencies).toEqual([child?.id]);
    expect(bus.state().agents[0]?.status).toBe("busy");
  });

  it("keeps lazy lease expiry before taskGet projection without duplicate query events", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    const events: BusEvent[] = [];
    bus.subscribe(undefined, (event) => events.push(event));
    const task = bus.submit({ title: "expires" });
    bus.claim(task.id, "ant-1");
    clock.advance(120);
    const view = bus.taskGet(task.id);

    expect(view.task.status).toBe("pending");
    expect(view.lease).toBeUndefined();
    expect(events.map((event) => event.kind)).toEqual([
      "task/created",
      "lease/claimed",
      "signal/deposited",
      "lease/expired",
    ]);
    expect(bus.sniff()[0]).toMatchObject({ taskId: task.id, score: 0 });
    expect(bus.taskList().data[0]?.status).toBe("pending");
    expect(bus.state().signals).toEqual([]);
    expect(events).toHaveLength(4);
    expect(bus.depositedTotals(task.id).intent).toBe(1);
  });

  it("preserves unknown cursor behavior and historical signal views after resolution", () => {
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    const task = bus.submit({ title: "alarm" });
    const lease = bus.claim(task.id, "ant-1");
    const alarm = bus.deposit(task.id, "ant-1", lease.generation, "alarm", 2, "broken");
    bus.resolveAlarm(alarm.id, "ant-1", lease.generation);

    expect(bus.taskList("unknown")).toEqual({ data: [] });
    expect(bus.taskGet(task.id).signals.find((signal) => signal.id === alarm.id)).toEqual({
      ...alarm,
      resolved: { by: "ant-1", at: clock.now() },
    });
    expect(bus.effectiveConcentrations(task.id).alarm).toBe(0);
    expect(bus.depositedTotals(task.id).alarm).toBe(2);
    expect(bus.unresolvedAlarms(task.id)).toEqual([]);
  });

  it("uses public concentration overrides and the current sniffTopK when sniffing", () => {
    class WeightedBus extends PheromoneBus {
      preferredTaskId: string | undefined;

      override effectiveConcentrations(
        taskId: string,
      ): ReturnType<PheromoneBus["effectiveConcentrations"]> {
        const concentrations = super.effectiveConcentrations(taskId);
        if (taskId === this.preferredTaskId) concentrations.trail += 7;
        return concentrations;
      }
    }
    const bus = new WeightedBus(new FakeClock(), { limits: { sniffTopK: 2 } });
    const first = bus.submit({ title: "first" });
    const second = bus.submit({ title: "second" });
    bus.preferredTaskId = second.id;

    expect(bus.sniff()).toHaveLength(2);
    expect(bus.sniff()[0]).toMatchObject({ taskId: second.id, score: 14 });
    Object.assign(bus.limits, { sniffTopK: 1 });
    bus.preferredTaskId = first.id;
    expect(bus.sniff().map((task) => task.taskId)).toEqual([first.id]);
  });
});
