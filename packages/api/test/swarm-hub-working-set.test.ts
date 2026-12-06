import { afterEach, describe, expect, it, vi } from "vitest";

import { AntRegistry } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { SwarmHub } from "../src/swarm-hub.js";

const hubs: SwarmHub[] = [];

afterEach(() => {
  for (const hub of hubs) hub.dispose();
  hubs.length = 0;
  vi.restoreAllMocks();
});

function makeHub() {
  const clock = new FakeClock();
  const bus = new PheromoneBus(clock);
  const registry = new AntRegistry();
  const hub = new SwarmHub({ bus, registry });
  hubs.push(hub);
  return { clock, bus, registry, hub };
}

describe("SwarmHub 当前工作集快照", () => {
  it("冷历史仍可列表查询时，面板只展示当前工作集", () => {
    const { clock, bus, hub } = makeHub();
    const oldTask = bus.submit({ title: "历史任务" });
    bus.cancel(oldTask.id);
    const cold = bus.taskGet(oldTask.id);
    clock.advance(601);
    bus.sweep();
    const active = bus.submit({ title: "当前任务" });
    // B3 的持久查询保留冷历史；当前内存总线已实际回收该任务。
    const list = vi.spyOn(bus, "taskList").mockReturnValue({ data: [cold.task, active] });
    const get = bus.taskGet.bind(bus);
    const taskGet = vi
      .spyOn(bus, "taskGet")
      .mockImplementation((id) => (id === cold.task.id ? cold : get(id)));
    const concentrations = vi.spyOn(bus, "effectiveConcentrations");

    const snapshot = hub.snapshot();

    expect(snapshot.tasks).toEqual([{ id: active.id, title: active.title, status: "pending" }]);
    expect(snapshot.pheromones).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(taskGet).not.toHaveBeenCalledWith(cold.task.id);
    expect(concentrations).not.toHaveBeenCalledWith(cold.task.id);
  });

  it("超过旧单页的工作集保留时间/ID 排序、租约字段和信息素", () => {
    const { clock, bus, registry, hub } = makeHub();
    const submitted = Array.from({ length: 63 }, (_, index) => {
      if (index % 21 === 0) clock.advance(1);
      return bus.submit({ title: `任务 ${index}` });
    });
    const ordered = submitted.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const first = ordered[0];
    const last = ordered.at(-1);
    if (first === undefined || last === undefined) throw new Error("工作集 fixture 不能为空");
    const firstLease = bus.claim(first.id, "worker-first");
    bus.claim(last.id, "worker-last");
    bus.deposit(first.id, "worker-first", firstLease.generation, "trail", 3, "one");
    bus.deposit(first.id, "worker-first", firstLease.generation, "trail", 2, "two");
    const ant = registry.register("worker");
    registry.setDetail(ant.id, "检查工作集");
    const list = vi.spyOn(bus, "taskList");

    const snapshot = hub.snapshot();

    expect(snapshot.tasks).toEqual(
      ordered.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.id === first.id ? "running" : task.id === last.id ? "claimed" : "pending",
        ...(task.id === first.id ? { claimedBy: "worker-first" } : {}),
        ...(task.id === last.id ? { claimedBy: "worker-last" } : {}),
      })),
    );
    expect(snapshot.pheromones).toEqual([
      { taskId: first.id, type: "intent", effective: 1, count: 1 },
      { taskId: first.id, type: "trail", effective: 5, count: 2 },
      { taskId: last.id, type: "intent", effective: 1, count: 1 },
    ]);
    expect(snapshot.ants).toEqual([
      {
        id: ant.id,
        caste: ant.caste,
        status: ant.status,
        depth: ant.depth,
        agentPath: ant.agentPath,
        spawnedAt: ant.spawnedAt,
        lastActiveAt: ant.lastActiveAt,
        detail: "检查工作集",
      },
    ]);
    expect(snapshot.seq).toBeGreaterThan(0);
    expect(list).not.toHaveBeenCalled();
  });

  it("快照仍触发当前租约过期更新，且不把旧认领者带入面板", () => {
    const { clock, bus, hub } = makeHub();
    const task = bus.submit({ title: "租约边界" });
    const lease = bus.claim(task.id, "worker-1");
    clock.advance(lease.expiresAt - clock.now());

    expect(hub.snapshot().tasks).toEqual([{ id: task.id, title: task.title, status: "pending" }]);
  });
});
