/** DDD20：外部观测性信息素（兵蚁审查通道）——终态可写/进行中拒写/限额仍生效。 */
import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/index.js";
import { systemClock } from "../src/bus/index.js";
import { BusError } from "../src/bus/index.js";

function setup(): { bus: PheromoneBus; taskId: string } {
  const bus = new PheromoneBus(systemClock());
  const task = bus.submit({ title: "t", acceptance: "a" });
  return { bus, taskId: task.id };
}

describe("W-X1 depositExternal", () => {
  it("终态任务：外部观测者可写（兵蚁审查语义）", () => {
    const { bus, taskId } = setup();
    const lease = bus.claim(taskId, "w");
    bus.setAcceptance(taskId, "w", lease.generation, "done");
    bus.release(taskId, "w", lease.generation);
    const view = bus.depositExternal(taskId, "soldier", "alarm", 8, "审查发现严重问题");
    expect(view.depositor).toBe("soldier");
    const sniffed = bus.effectiveConcentrations(taskId);
    expect(sniffed.alarm).toBeGreaterThan(0);
  });

  it("进行中任务（claimed/running）拒写——防绕过持租写入纪律", () => {
    const { bus, taskId } = setup();
    bus.claim(taskId, "w");
    expect(() => bus.depositExternal(taskId, "soldier", "success", 3)).toThrow(BusError);
    expect(() => bus.depositExternal(taskId, "soldier", "success", 3)).toThrow(/持租约/);
  });

  it("写入限额仍生效（amount/perWrite）", () => {
    const { bus, taskId } = setup();
    const lease = bus.claim(taskId, "w");
    bus.setAcceptance(taskId, "w", lease.generation, "done");
    bus.release(taskId, "w", lease.generation);
    expect(() => bus.depositExternal(taskId, "soldier", "success", 99)).toThrow(
      /limit|限额|exceeds/,
    );
  });
});
