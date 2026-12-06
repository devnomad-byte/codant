/** DDD24 B：保育蚁（nurse）蚁化——scheduler tick 登记/计数 detail/异常注销/无 registry 降级。 */
import { describe, expect, it, vi } from "vitest";

import { JobQueue } from "../src/memory/jobs.js";
import { MemoryScheduler } from "../src/memory/scheduler.js";
import { MemoryStore } from "../src/memory/store.js";
import { BUILTIN_CASTES } from "../src/ant/caste.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
function cleanup(): void {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 句柄
    }
  }
}
process.on("exit", cleanup);

function fakeRegistry(): {
  register(caste: string): { id: string };
  setStatus(id: string, status: string): void;
  setDetail(id: string, detail: string): void;
  unregister(id: string, reason?: string): void;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    register(caste: string): { id: string } {
      calls.push(`register:${caste}`);
      return { id: "nurse-1" };
    },
    setStatus(id: string, status: string): void {
      calls.push(`status:${id}:${status}`);
    },
    setDetail(id: string, detail: string): void {
      calls.push(`detail:${id}:${detail.slice(0, 20)}`);
    },
    unregister(id: string, reason?: string): void {
      calls.push(`unregister:${id}:${reason ?? ""}`);
    },
  };
}

describe("W-N1 五蚁种与 nurse 配置", () => {
  it("BUILTIN_CASTES 五蚁种齐（queen/scout/worker/soldier/nurse）", () => {
    expect(Object.keys(BUILTIN_CASTES).sort()).toEqual([
      "nurse",
      "queen",
      "scout",
      "soldier",
      "worker",
    ]);
    const nurse = BUILTIN_CASTES.nurse;
    expect(nurse?.tools).toContain("memory_search");
    expect(nurse?.tools).toContain("compact");
    expect(nurse?.maxConcurrency).toBe(1);
  });
});

describe("W-N2 scheduler 蚁化", () => {
  it("tick：nurse 登记→running→detail 完成计数→注销", async () => {
    vi.useFakeTimers();
    const dataDir = mkdtempSync(join(tmpdir(), "codant-nurse-"));
    roots.push(dataDir);
    const queue = JobQueue.open(dataDir);
    const store = new MemoryStore(dataDir);
    const processor = {
      async listPending(): Promise<string[]> {
        return [];
      },
      async processOne(): Promise<number> {
        return 0;
      },
    };
    const registry = fakeRegistry();
    const scheduler = new MemoryScheduler({ queue, processor, store, registry });
    await scheduler.tick(join(dataDir, "sessions"));
    expect(registry.calls).toContain("register:nurse");
    expect(registry.calls).toContain("status:nurse-1:running");
    expect(registry.calls.some((c) => c.startsWith("detail:nurse-1:整理完成"))).toBe(true);
    expect(registry.calls).toContain("unregister:nurse-1:completed");
    vi.useRealTimers();
  });

  it("无 registry：裸函数降级（tick 正常返回不抛）", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-nurse2-"));
    roots.push(dataDir);
    const queue = JobQueue.open(dataDir);
    const store = new MemoryStore(dataDir);
    const processor = {
      async listPending(): Promise<string[]> {
        return [];
      },
      async processOne(): Promise<number> {
        return 0;
      },
    };
    const scheduler = new MemoryScheduler({ queue, processor, store });
    const report = await scheduler.tick(join(dataDir, "sessions"));
    expect(report.enqueued).toBe(0);
  });

  it("processor 抛错：finally 注销仍执行（槽位不泄漏）", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-nurse3-"));
    roots.push(dataDir);
    const queue = JobQueue.open(dataDir);
    const store = new MemoryStore(dataDir);
    const processor = {
      async listPending(): Promise<string[]> {
        throw new Error("扫描失败");
      },
      async processOne(): Promise<number> {
        return 0;
      },
    };
    const registry = fakeRegistry();
    const scheduler = new MemoryScheduler({ queue, processor, store, registry });
    await expect(scheduler.tick(join(dataDir, "sessions"))).rejects.toThrow("扫描失败");
    expect(registry.calls).toContain("unregister:nurse-1:completed");
  });
});
