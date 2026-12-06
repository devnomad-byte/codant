/**
 * DDD21 A 组：阈值调度引擎——四门判定/刺激值/强化回路/落盘 roundtrip/熔断窗口
 * （纯函数+临时目录，零网络零模型）。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ANT_KINDS,
  CIRCUIT_ALARM_THRESHOLD,
  DEFAULT_SCHEDULER_CONFIG,
  ThresholdTable,
  circuitBreakerUntil,
  filesIntersect,
  schedule,
  schedulerStatePath,
  stimulusOf,
} from "../src/ant/scheduler.js";
import type { ScheduleInput } from "../src/ant/scheduler.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
});

function input(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    caste: "worker",
    kind: "code",
    files: ["src/a.ts"],
    turns: 10,
    threshold: 5,
    capacity: { slotsFree: true, totalFree: true, depthOk: true },
    running: [],
    runningSubAnts: 0,
    stimulus: 5,
    circuitOpenUntil: undefined,
    config: DEFAULT_SCHEDULER_CONFIG,
    now: 1_000_000,
    ...overrides,
  };
}

describe("W-S1 刺激值", () => {
  it("基线 5；trail 加成封顶 3；doubt 折减；下限 1", () => {
    expect(stimulusOf({ trailConcentration: 0, doubtConcentration: 0 })).toBe(5);
    expect(stimulusOf({ trailConcentration: 100, doubtConcentration: 0 })).toBe(8); // 5+3 封顶
    expect(stimulusOf({ trailConcentration: 20, doubtConcentration: 0 })).toBe(7); // +2
    expect(stimulusOf({ trailConcentration: 0, doubtConcentration: 30 })).toBe(2); // -3
    expect(stimulusOf({ trailConcentration: 0, doubtConcentration: 100 })).toBe(1); // 下限
  });
});

describe("W-S2 四门调度", () => {
  it("全通过 → dispatch（note 含四门与阈值数值）", () => {
    const decision = schedule(input());
    expect(decision.decision).toBe("dispatch");
    expect(decision.note).toContain("阈值 5≥5✓");
    expect(decision.note).toContain("派发");
  });

  it("熔断窗口内 → queue 且留痕剩余分钟", () => {
    const decision = schedule(input({ circuitOpenUntil: input().now + 120_000 }));
    expect(decision.decision).toBe("queue");
    expect(decision.reason).toContain("熔断");
    expect(decision.note).toContain("alarm≥12");
  });

  it("容量满（任一）→ queue", () => {
    for (const key of ["slotsFree", "totalFree", "depthOk"] as const) {
      const decision = schedule(
        input({ capacity: { slotsFree: true, totalFree: true, depthOk: true, [key]: false } }),
      );
      expect(decision.decision).toBe("queue");
      expect(decision.reason).toContain("容量");
    }
  });

  it("文件互斥：与运行中任务相交（含反向斜杠归一）→ queue 串行化", () => {
    const decision = schedule(
      input({
        running: [{ taskId: "t-running", files: ["src\\A.ts"] }],
      }),
    );
    expect(decision.decision).toBe("queue");
    expect(decision.reason).toContain("t-running");
  });

  it("files 缺失声明=写全库（保守）→ 与任何运行中任务相交", () => {
    expect(filesIntersect([], ["src/a.ts"])).toBe(true);
    expect(filesIntersect(["x.ts"], [])).toBe(true);
    expect(filesIntersect(["src/a.ts"], ["src/b.ts"])).toBe(false);
    const decision = schedule(
      input({ files: [], running: [{ taskId: "t1", files: ["任意.ts"] }] }),
    );
    expect(decision.decision).toBe("queue");
  });

  it("预算门：轮次超限 reject；并行满 queue", () => {
    expect(schedule(input({ turns: 21 })).decision).toBe("reject");
    expect(schedule(input({ runningSubAnts: 3 })).decision).toBe("queue");
    expect(schedule(input({ runningSubAnts: 2 })).decision).toBe("dispatch");
  });

  it("阈值门：刺激值不足 → queue", () => {
    const decision = schedule(input({ stimulus: 4.9, threshold: 5 }));
    expect(decision.decision).toBe("queue");
    expect(decision.reason).toContain("未达阈值");
  });
});

describe("W-S3 强化回路与落盘", () => {
  it("成功×0.9 / 失败×1.1，夹在 [2,9]", () => {
    const table = new ThresholdTable();
    expect(table.threshold("worker", "code")).toBe(5);
    expect(table.reinforce("worker", "code", true)).toBe(4.5);
    expect(table.reinforce("worker", "code", false)).toBe(5); // 4.5*1.1≈4.95→5.0
    // 边界夹紧
    for (let i = 0; i < 30; i += 1) table.reinforce("worker", "code", true);
    expect(table.threshold("worker", "code")).toBe(2);
    for (let i = 0; i < 40; i += 1) table.reinforce("worker", "code", false);
    expect(table.threshold("worker", "code")).toBe(9);
    // 未知蚁种/类型有默认
    expect(table.threshold("nanny", "code")).toBe(5);
    expect(ANT_KINDS).toContain("review");
  });

  it("落盘 roundtrip；损坏文件交状态 owner 明确回退", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-sched-"));
    roots.push(dataDir);
    const path = join(dataDir, "scheduler.json");
    const table = new ThresholdTable();
    table.reinforce("worker", "code", true);
    table.reinforce("worker", "code", true);
    await table.save(path);
    const reloaded = await ThresholdTable.load(path);
    expect(reloaded.threshold("worker", "code")).toBe(table.threshold("worker", "code"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      worker: { code: expect.any(Number) },
    });
    // 损坏
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, "{broken", "utf8");
    await expect(ThresholdTable.load(path)).rejects.toThrow("调度阈值文件不是有效 JSON");
  });

  it("schedulerStatePath 随 CODANT_DATA_DIR", () => {
    process.env.CODANT_DATA_DIR = "D:\\tmp-codant";
    expect(schedulerStatePath()).toContain("tmp-codant");
    expect(schedulerStatePath()).toContain("scheduler.json");
    delete process.env.CODANT_DATA_DIR;
  });
});

describe("W-S4 全局熔断", () => {
  it("alarm≥12 → 熔断 5 分钟；<12 不熔断", () => {
    expect(circuitBreakerUntil(CIRCUIT_ALARM_THRESHOLD, 1_000)).toBe(1_000 + 300_000);
    expect(circuitBreakerUntil(CIRCUIT_ALARM_THRESHOLD - 1, 1_000)).toBeUndefined();
  });
});
