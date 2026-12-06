/**
 * DDD19 D 组：MemoryScheduler——发现/执行分离全链、失败 retry 3 次→failed、
 * lease 过期复跑、processed 防重、prune 挂尾（真 SQLite 队列+注入处理器，零 LLM）。
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JobQueue } from "../src/memory/jobs.js";
import { MemoryScheduler } from "../src/memory/scheduler.js";
import type { MemoryProcessor } from "../src/memory/scheduler.js";
import { MemoryStore } from "../src/memory/store.js";

let dataDir: string;
let sessionsDir: string;
const roots: string[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "codant-jw-data-"));
  sessionsDir = join(dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  roots.push(dataDir);
});

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // WAL 句柄未释放（node:sqlite 无 close）——留给系统临时目录
    }
  }
});

function fakeProcessor(
  behavior: Partial<Record<string, "ok" | "fail">>,
): MemoryProcessor & { calls: string[] } {
  const calls: string[] = [];
  const processed = new Set<string>();
  return {
    calls,
    async listPending(): Promise<string[]> {
      // 真实语义=store.listUnprocessed（processed 表过滤）；fake 以 Set 模拟
      const { readdir } = await import("node:fs/promises");
      return (await readdir(sessionsDir).catch(() => [] as string[])).filter(
        (n) => n.endsWith(".jsonl") && !processed.has(n),
      );
    },
    async processOne(name: string): Promise<number> {
      calls.push(name);
      if (behavior[name] === "fail") throw new Error("处理失败");
      processed.add(name); // 成功才登记（markProcessed 同款语义）
      return 1;
    },
  };
}

function sessionFile(name: string): void {
  writeFileSync(
    join(sessionsDir, name),
    JSON.stringify({ ts: 1, role: "user", content: "q" }) + "\n",
    "utf8",
  );
}

describe("W-HD1 发现/执行全链", () => {
  it("tick：enqueue→claim→processOne→complete；processed 文件不再入队", async () => {
    sessionFile("chat-a.jsonl");
    sessionFile("chat-b.jsonl");
    const queue = JobQueue.open(dataDir);
    const processor = fakeProcessor({ "chat-a.jsonl": "ok", "chat-b.jsonl": "ok" });
    const store = new MemoryStore(dataDir);
    const scheduler = new MemoryScheduler({ queue, processor, store });
    const first = await scheduler.tick(sessionsDir);
    expect(first.enqueued).toBe(2);
    expect(first.done).toBe(2);
    expect(first.failed).toBe(0);
    expect(processor.calls.sort()).toEqual(["chat-a.jsonl", "chat-b.jsonl"]);
    // 第二 tick：无新文件→零入队零执行
    const second = await scheduler.tick(sessionsDir);
    expect(second.enqueued).toBe(0);
    expect(second.done).toBe(0);
  });

  it("失败 retry：到期后逐次重试，3 次后 failed 永停", async () => {
    // Keep this root unless every acquired owner is confirmed closed, even if setup fails.
    const rootIndex = roots.indexOf(dataDir);
    if (rootIndex >= 0) roots.splice(rootIndex, 1);
    sessionFile("chat-bad.jsonl");
    const queue = JobQueue.open(dataDir);
    const processor = fakeProcessor({ "chat-bad.jsonl": "fail" });
    const store = new MemoryStore(dataDir);
    const scheduler = new MemoryScheduler({
      queue,
      processor,
      store,
      registry: {
        register: () => ({ id: "retry-test-nurse" }),
        setStatus: () => {},
        setDetail: () => {},
        unregister: () => {},
      },
    });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const first = await scheduler.tick(sessionsDir);
      expect(first).toMatchObject({ done: 0, failed: 1 });
      await scheduler.tick(sessionsDir);
      expect(processor.calls).toHaveLength(1);
      now += 40_000;
      expect((await scheduler.tick(sessionsDir)).failed).toBe(1);
      now += 80_000;
      expect((await scheduler.tick(sessionsDir)).failed).toBe(1);
      expect(processor.calls).toHaveLength(3);
      await scheduler.tick(sessionsDir);
      expect(processor.calls).toHaveLength(3);
    } finally {
      let closed = false;
      try {
        await scheduler.drain();
        store.close();
        queue.close();
        closed = true;
      } finally {
        if (closed) roots.push(dataDir);
        vi.restoreAllMocks();
      }
    }
  });

  it("崩溃复跑：running+lease 过期（模拟已过 lease 的 running 行）下个 tick 自动认领", async () => {
    sessionFile("chat-c.jsonl");
    const queue = JobQueue.open(dataDir);
    // 手造崩溃现场：入队→claim（=running+600s lease）→不 complete（模拟处理中挂掉）
    queue.enqueue("memory-phase1", "chat-c.jsonl");
    const claimed = queue.claim("memory-phase1");
    expect(claimed).not.toBeNull();
    // 直接用 SQLite 把 lease 改到过去（复刻崩溃后时间流逝）
    const { DatabaseSync } = await import("node:sqlite");
    const handle = new DatabaseSync(join(dataDir, "memory.db"));
    handle
      .prepare(
        "UPDATE jobs SET lease_until = ? WHERE kind = 'memory-phase1' AND job_key = 'chat-c.jsonl'",
      )
      .run(Date.now() - 1_000);
    handle.close();
    const processor = fakeProcessor({ "chat-c.jsonl": "ok" });
    const store = new MemoryStore(dataDir);
    const scheduler = new MemoryScheduler({ queue, processor, store });
    const report = await scheduler.tick(sessionsDir);
    expect(processor.calls).toContain("chat-c.jsonl");
    expect(report.done).toBe(1);
  });

  it("prune 挂尾：tick 调 store.pruneByUsage（返回值透传，异常不阻塞）", async () => {
    const queue = JobQueue.open(dataDir);
    const processor = fakeProcessor({});
    const store = new MemoryStore(dataDir);
    const scheduler = new MemoryScheduler({ queue, processor, store });
    const report = await scheduler.tick(sessionsDir);
    expect(report.pruned).toBe(0); // 空库 prune=0（已调用且成功）
  });
});
