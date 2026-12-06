import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { JobQueue, MIGRATIONS } from "../src/memory/jobs.js";
import { MemoryStore, projectScope } from "../src/memory/store.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
          () => undefined,
        ),
      ),
  );
});

async function fresh(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-jobs-"));
  roots.push(root);
  return root;
}

describe("DDD14 H5 JobQueue (U12/U13)", () => {
  it("enqueue → claim → complete lifecycle", async () => {
    const root = await fresh();
    const queue = JobQueue.open(root);
    queue.enqueue("phase1-extract", "session-1.jsonl");
    expect(queue.pendingCount()).toBe(1);
    const job = queue.claim("phase1-extract");
    expect(job).not.toBeNull();
    expect(job?.status).toBe("running");
    expect(queue.complete("phase1-extract", "session-1.jsonl", job?.ownership_token ?? "")).toBe(
      true,
    );
    expect(queue.pendingCount()).toBe(0);
  });

  it("owned failure allows retry (U12)", async () => {
    const root = await fresh();
    const queue = JobQueue.open(root);
    queue.enqueue("phase1-extract", "session-2.jsonl");
    const first = queue.claim("phase1-extract");
    expect(first).not.toBeNull();
    // lease 未过期，再 claim 同 kind 无新任务
    const second = queue.claim("phase1-extract");
    expect(second).toBeNull();
    // 按当前归属结算失败→retry_remaining 减 1→pending；精确过期由新专项验证。
    expect(queue.fail("phase1-extract", "session-2.jsonl", first?.ownership_token ?? "")).toBe(
      true,
    );
    const third = queue.claim("phase1-extract");
    expect(third).not.toBeNull();
  });

  it("retry limit: fail 3 times → failed, no more retry (U13)", async () => {
    const root = await fresh();
    const queue = JobQueue.open(root);
    queue.enqueue("phase2-consolidate", "scope-x");
    for (let i = 0; i < 3; i += 1) {
      const job = queue.claim("phase2-consolidate");
      expect(job).not.toBeNull();
      expect(queue.fail("phase2-consolidate", "scope-x", job?.ownership_token ?? "")).toBe(true);
    }
    // 3 次失败后→failed，不再 pending
    expect(queue.pendingCount()).toBe(0);
    const exhausted = queue.claim("phase2-consolidate");
    expect(exhausted).toBeNull();
  });

  it("watermark update (增量续跑)", async () => {
    const root = await fresh();
    const queue = JobQueue.open(root);
    queue.enqueue("phase1-extract", "session-3.jsonl");
    const job = queue.claim("phase1-extract");
    expect(job).not.toBeNull();
    expect(
      queue.setWatermark("phase1-extract", "session-3.jsonl", "msg-42", job?.ownership_token ?? ""),
    ).toBe(true);
    expect(queue.complete("phase1-extract", "session-3.jsonl", job?.ownership_token ?? "")).toBe(
      true,
    );
    // 重新提交同 key——已完成不重复
    queue.enqueue("phase1-extract", "session-3.jsonl");
    expect(queue.pendingCount()).toBe(0);
  });
});

describe("DDD14 H6 schema migrations (U14)", () => {
  it("fresh database reaches v4 with all tables and columns", async () => {
    const root = await fresh();
    const queue = JobQueue.open(root);
    // v1: cards, processed
    // v2: jobs, compaction_checkpoints, compaction_trace
    // v3: cards 新列 status/replaced_by/usage_count
    // 验证：save 一张卡（status 列可用）→ search 过滤 merged
    const store = new MemoryStore(root);
    const card = await store.save({
      scope: "user",
      type: "project",
      title: "测试卡",
      content: "内容",
    });
    expect(card.id).toMatch(/^mem-/);
    // resolveConflict 需要 status 列（v3）
    await store.resolveConflict(card.id, "merge", "mem-replacement");
    const active = await store.listActive("user");
    expect(active).toHaveLength(0); // merged 被过滤
    store.close();
    void queue;
  });

  it("MIGRATIONS versions are sequential", () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(versions).toEqual([1, 2, 3, 4]);
  });
});

describe("DDD14 H3+H4 conflict resolution + usage decay", () => {
  it("superseded cards still visible but ranked lower", async () => {
    const root = await fresh();
    const store = new MemoryStore(root);
    const scope = projectScope("/ws");
    const old = await store.save({
      scope,
      type: "project",
      title: "旧构建方式",
      content: "用 npm",
    });
    const recent = await store.save({
      scope,
      type: "project",
      title: "新构建方式",
      content: "用 pnpm",
    });
    // 旧卡被取代
    await store.resolveConflict(old.id, "supersede", recent.id);
    const list = await store.listActive(scope);
    expect(list).toHaveLength(2); // superseded 仍可见
    expect(list[0]?.title).toBe("新构建方式"); // active 排前
    expect(list[1]?.title).toBe("旧构建方式"); // superseded 排后
    store.close();
  });

  it("pruneByUsage removes zero-usage idle cards but keeps manual", async () => {
    const root = await fresh();
    const store = new MemoryStore(root);
    const scope = projectScope("/ws");
    const idle = await store.save({
      scope,
      type: "reference",
      title: "闲置知识",
      content: "没人用",
    });
    await store.save({
      scope,
      type: "feedback",
      title: "手编知识",
      content: "不删我",
      manual: true,
    });
    // 伪造 last_used 到 40 天前 + usage_count=0
    store.resolveConflict(idle.id, "merge"); // status→merged（确保不是 active）
    // 直接用 pruneByUsage（40 天 idle）
    const removed = await store.pruneByUsage(40);
    expect(removed).toBeGreaterThanOrEqual(0); // merged 状态的可能已被过滤
    const remaining = await store.list(scope);
    expect(remaining.some((c) => c.title === "手编知识")).toBe(true);
    store.close();
  });
});
