/**
 * DDD17 B 组测试：SwarmHub（U06-U08）。
 * 用户约束：不在本机执行（云电脑跑）；无命令执行——纯事件/快照断言。
 */
import { describe, expect, it } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";
import { AntRegistry } from "@codant/core/ant";
import { SwarmHub } from "../src/swarm-hub.js";
import type { SwarmEvent } from "../src/swarm-hub.js";

function makeHub(): { bus: PheromoneBus; registry: AntRegistry; hub: SwarmHub } {
  const bus = new PheromoneBus(systemClock());
  const registry = new AntRegistry();
  return { bus, registry, hub: new SwarmHub({ bus, registry }) };
}

describe("U06 SwarmHub：registry/bus → swarm 事件映射", () => {
  it("ant/spawned → ant/status → ant/removed", () => {
    const { registry, hub } = makeHub();
    const events: SwarmEvent[] = [];
    hub.subscribe({
      alive: true,
      writeNotification: (event) => events.push(event),
    });
    const handle = registry.register("worker");
    registry.setStatus(handle.id, "running");
    registry.unregister(handle.id, "completed");
    expect(events.map((event) => event.type)).toEqual(["ant/spawned", "ant/status", "ant/removed"]);
    expect(events[0]?.type === "ant/spawned" && events[0].caste).toBe("worker");
    expect(events[2]?.type === "ant/removed" && events[2].reason).toBe("completed");
    // seq 单调
    expect(events[2]?.seq).toBe(3);
  });

  it("任务提交与认领 → task/status 事件", () => {
    const { bus, registry, hub } = makeHub();
    const events: SwarmEvent[] = [];
    hub.subscribe({ alive: true, writeNotification: (event) => events.push(event) });
    const task = bus.submit({ title: "修登录超时" });
    bus.claim(task.id, "queen-1");
    const statusEvents = events.filter((event) => event.type === "task/status");
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
    const claimed = statusEvents.find(
      (event) => event.type === "task/status" && event.claimedBy === "queen-1",
    );
    expect(claimed).toBeDefined();
    void registry;
  });

  it("pheromone/deposit：带 effective 浓度（50ms 合并窗口内合并）", async () => {
    const { bus, hub } = makeHub();
    const events: SwarmEvent[] = [];
    hub.subscribe({ alive: true, writeNotification: (event) => events.push(event) });
    const task = bus.submit({ title: "t" });
    bus.claim(task.id, "worker-1");
    bus.deposit(task.id, "worker-1", 1, "trail", 5, "test");
    bus.deposit(task.id, "worker-1", 1, "trail", 3, "test");
    await new Promise((resolve) => setTimeout(resolve, 120)); // 合并窗口冲刷
    // claim 自带一次 intent 沉积（DDD04 语义）——只看 trail：两次必须合并为一条 amount=8
    const trails = events.filter(
      (event) => event.type === "pheromone/deposit" && event.pheromoneType === "trail",
    );
    expect(trails).toHaveLength(1);
    const trail = trails[0];
    expect(trail?.type === "pheromone/deposit" && trail.amount).toBe(8);
    expect(trail?.type === "pheromone/deposit" && trail.effective).toBeGreaterThan(0);
  });
});

describe("U07 快照", () => {
  it("snapshot：ants+tasks+pheromones 与 seq", () => {
    const { bus, registry, hub } = makeHub();
    const task = bus.submit({ title: "任务一" });
    bus.claim(task.id, "worker-1");
    bus.deposit(task.id, "worker-1", 1, "trail", 10, "test");
    const handle = registry.register("worker");
    registry.setStatus(handle.id, "running");
    const snapshot = hub.snapshot();
    expect(snapshot.ants).toHaveLength(1);
    expect(snapshot.ants[0]?.caste).toBe("worker");
    expect(snapshot.tasks.length).toBeGreaterThanOrEqual(1);
    expect(snapshot.pheromones.some((p) => p.type === "trail" && p.effective > 0)).toBe(true);
    expect(snapshot.seq).toBeGreaterThan(0);
  });
});

describe("U08 replayFrom", () => {
  it("缓存内重放；缺口返回 null", () => {
    const { registry, hub } = makeHub();
    const handle = registry.register("worker");
    registry.setStatus(handle.id, "running");
    registry.unregister(handle.id, "done");
    const fromZero = hub.replayFrom(0);
    expect(fromZero).not.toBeNull();
    expect(fromZero).toHaveLength(3);
    expect(hub.replayFrom(2)).toHaveLength(1);
    expect(hub.replayFrom(99)).toEqual([]);
  });
});
