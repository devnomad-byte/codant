import {
  closeStore,
  copyCardToFreshRoot,
  memoryRoot,
  ownPipeline,
  ownStore,
  registerDeletion,
  retainedCards,
} from "./fixtures/memory-retained-fixture.js";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  MemoryStore,
  MEMORY_TYPES,
  MemoryPipeline,
  projectScope,
  redactSecrets,
} from "../src/memory/index.js";
import type { ModelClient } from "../src/model/client.js";
import { executeMemoryTool } from "../src/ant/tools.js";
import {
  deposit,
  effectiveStrength,
  ratchet,
  recencyFactor,
  retrievalScore,
} from "../src/memory/index.js";

function fresh(): { root: string; store: MemoryStore } {
  const root = memoryRoot();
  return { root, store: ownStore(new MemoryStore(root)) };
}

function pipelineFor(store: MemoryStore, text: string): MemoryPipeline {
  return ownPipeline(new MemoryPipeline({ store, modelClient: scriptedModel(text) }));
}

const DAY = 86_400_000;

describe("DDD12 scoring pure functions", () => {
  it("effectiveStrength decays exponentially with idle days (U05 math)", () => {
    const now = Date.now();
    expect(effectiveStrength(3, now, now)).toBeCloseTo(3, 5);
    expect(effectiveStrength(3, now - 30 * DAY, now)).toBeCloseTo(3 / Math.E, 5);
    expect(effectiveStrength(3, now - 90 * DAY, now)).toBeLessThan(0.3);
  });

  it("recency/retrieval/deposit behave per formula", () => {
    const now = Date.now();
    expect(recencyFactor(now, now)).toBeCloseTo(1, 5);
    expect(recencyFactor(now - 168 * 3_600_000, now)).toBeCloseTo(0.5, 3);
    expect(retrievalScore({ lastUsedAt: now, importance: 10, relevance: 1, now })).toBeCloseTo(
      10,
      5,
    );
    expect(deposit(9)).toBe(10);
    expect(deposit(10)).toBe(10);
  });

  it("ratchet: manual exempt, archive idle or weak cards without deletion (U05)", () => {
    expect(
      ratchet({ effectiveStrength: 0.1, idleDays: 400, manual: true, consecutiveMisses: 5 }),
    ).toBe("keep");
    expect(
      ratchet({ effectiveStrength: 2, idleDays: 100, manual: false, consecutiveMisses: 3 }),
    ).toBe("archive");
    expect(
      ratchet({ effectiveStrength: 0.3, idleDays: 10, manual: false, consecutiveMisses: 0 }),
    ).toBe("archive");
    expect(
      ratchet({ effectiveStrength: 2, idleDays: 5, manual: false, consecutiveMisses: 0 }),
    ).toBe("keep");
  });
});

describe("DDD12 MemoryStore", () => {
  it("saves card to file with frontmatter and indexes it (U01)", async () => {
    const { root, store } = fresh();
    const card = await store.save({
      scope: "user",
      type: "feedback",
      title: "用户偏好：先讨论后动手",
      content: "重大改动先讨论方案再写代码。",
      importance: 8,
      manual: true,
    });
    const raw = await readFile(
      join(root, "memory", "user", "topics", `${card.topic}-${card.id.slice(4)}.md`),
      "utf8",
    );
    expect(raw).toContain("type: feedback");
    expect(raw).toContain("origin: manual");
    expect(raw).toContain("先讨论后动手");
    const listed = await store.list("user");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.title).toContain("先讨论后动手");
  });

  it("searches Chinese and English via trigram FTS5 and ranks (U03)", async () => {
    const { store } = fresh();
    await store.save({
      scope: "user",
      type: "project",
      title: "包管理器",
      content: "这个项目用 pnpm 不用 npm",
    });
    await store.save({
      scope: "user",
      type: "project",
      title: "测试框架",
      content: "测试跑 vitest 别跑 jest",
    });
    const en = await store.search("pnpm");
    expect(en).toHaveLength(1);
    expect(en[0]?.card.content).toContain("pnpm");
    const zh = await store.search("测试跑");
    expect(zh.length).toBeGreaterThanOrEqual(1);
    expect(zh[0]?.card.content).toContain("vitest");
  });

  it("deposit on hit: search marks strength+1 and last_used (U04)", async () => {
    const { store } = fresh();
    const card = await store.save({
      scope: "user",
      type: "reference",
      title: "部署命令",
      content: "deploy 用 pnpm build 产物",
    });
    await store.search("deploy");
    const after = await store.show(card.id);
    expect(after?.strength).toBe(4); // 3 + 1
  });

  it("forget removes file and index (U01 delete)", async () => {
    const { store } = fresh();
    const card = await store.save({
      scope: "user",
      type: "project",
      title: "临时",
      content: "会被删掉的知识",
    });
    const original = registerDeletion(store, card);
    expect(await store.forget(card.id)).toBe(true);
    await expect(readFile(original)).rejects.toMatchObject({ code: "ENOENT" });
    const retained = retainedCards[0];
    if (retained === undefined) throw new Error("Deleted card was not retained");
    expect(await readFile(retained, "utf8")).toContain(card.content);
    expect(await store.list("user")).toHaveLength(0);
    expect(await store.forget("mem-nonexistent")).toBe(false);
  });

  it("rebuilds index from files after db loss (U12)", async () => {
    const { store } = fresh();
    const card = await store.save({
      scope: "user",
      type: "feedback",
      title: "重建测试",
      content: "删库后要能找回",
    });
    await closeStore(store);
    const reborn = ownStore(new MemoryStore(copyCardToFreshRoot(store, card)));
    const listed = await reborn.list("user");
    expect(listed.some((c) => c.id === card.id && c.title === "重建测试")).toBe(true);
  });

  it("hand-edited frontmatter survives rebuild (U13)", async () => {
    const { root, store } = fresh();
    const card = await store.save({
      scope: "user",
      type: "project",
      title: "手编保留",
      content: "原始内容",
    });
    const files = await readdir(join(root, "memory", "user", "topics"));
    const file = files.find((f) => f.endsWith(`${card.id.slice(4)}.md`));
    expect(file).toBeDefined();
    const path = join(root, "memory", "user", "topics", file ?? "");
    const raw = await readFile(path, "utf8");
    await writeFile(path, raw.replace("importance: 5", "importance: 9"), "utf8");
    await closeStore(store);
    const reborn = ownStore(new MemoryStore(copyCardToFreshRoot(store, card)));
    const after = await reborn.show(card.id);
    expect(after?.importance).toBe(9);
  });

  it("ratchet archives with manual exemption and no deletion (U05 store)", async () => {
    const { store } = fresh();
    const manualCard = await store.save({
      scope: "user",
      type: "feedback",
      title: "手编豁免",
      content: "不删我",
      manual: true,
    });
    const staleCard = await store.save({
      scope: "user",
      type: "reference",
      title: "过期",
      content: "太久没用",
    });
    // 用"未来时刻"驱动 ratchet：两张卡相对未来都是 100+ 天闲置
    const result = await store.ratchet(Date.now() + 100 * DAY);
    expect(result.deleted + result.archived).toBeGreaterThanOrEqual(1);
    expect(result.deleted).toBe(0);
    const survived = await store.show(manualCard.id);
    expect(survived?.title).toBe("手编豁免");
    const gone = await store.show(staleCard.id);
    expect(gone).toBeUndefined();
    void staleCard;
  });

  it("summaryFor projects selected live card bodies into four sections", async () => {
    const { store } = fresh();
    const ws = join(tmpdir(), "fake-ws");
    const scope = projectScope(ws);
    await store.save({
      scope,
      type: "project",
      title: "构建命令",
      content: "先 pnpm -r gen 再 build",
      importance: 9,
    });
    const summary = await store.summaryFor(ws);
    expect(summary).toContain("## 项目约定");
    expect(summary).toContain("构建命令");
    expect(summary).toContain("先 pnpm -r gen 再 build");
  });

  it("redactSecrets masks common key patterns (U06 backstop)", () => {
    expect(redactSecrets("key is sk-abcdefghijklmnopqrst")).not.toContain(
      "sk-abcdefghijklmnopqrst",
    );
    expect(redactSecrets("api_key: abc123xyz")).toContain("[REDACTED_SECRET]");
    expect(redactSecrets("普通内容不变")).toBe("普通内容不变");
  });

  it("projectScope is stable and hashed", () => {
    const a = projectScope("D:\\work\\codant");
    const b = projectScope("D:\\work\\codant");
    const c = projectScope("D:\\work\\other");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^v2-codant-[0-9a-f]{64}$/);
    expect(MEMORY_TYPES).toHaveLength(6);
  });
});

// —— DDD12 阶段 B：抽取巩固管线（mock LLM）。 ——
function scriptedModel(completeText: string): ModelClient {
  const bound = {
    alias: "mock",
    provider: "mock",
    wire: "openai-chat-completions" as const,
    baseUrl: "x",
    model: "m",
    apiKey: "k",
    retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 32_000,
  };
  return {
    async bind() {
      return bound;
    },
    adapterFor() {
      return {
        wire: "openai-chat-completions" as const,
        async complete() {
          return {
            text: completeText,
            toolCalls: [],
            usage: {},
            finishReason: "stop" as const,
            model: "m",
          };
        },
        async *stream() {
          yield { kind: "finish" as const, reason: "stop" as const };
        },
      };
    },
  } as unknown as ModelClient;
}

async function writeSession(root: string, id: string, lines: string[]): Promise<string> {
  const dir = join(root, "sessions");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, lines.join("\n") + "\n", "utf8");
  return path;
}

describe("DDD12 MemoryPipeline Phase1 quality gates (U06)", () => {
  it("skips no-op session (too few user words)", async () => {
    const { root, store } = fresh();
    const pipeline = pipelineFor(store, "[]");
    const path = await writeSession(root, "chat-a", [
      JSON.stringify({ role: "user", content: "你好" }),
      JSON.stringify({ role: "assistant", content: "你好！" }),
    ]);
    expect(await pipeline.extract(path)).toBeUndefined();
  });

  it("skips sessions that used web_fetch (external isolation)", async () => {
    const { root, store } = fresh();
    const pipeline = pipelineFor(store, "[]");
    const path = await writeSession(root, "chat-b", [
      JSON.stringify({ role: "user", content: "帮我查一下这个文档说了什么详细内容谢谢" }),
      JSON.stringify({ role: "assistant", content: "", toolCalls: [{ name: "web_fetch" }] }),
      JSON.stringify({ role: "tool", name: "web_fetch", content: "网页内容" }),
    ]);
    expect(await pipeline.extract(path)).toBeUndefined();
  });

  it("extracts candidates via scripted LLM and redacts secrets on save", async () => {
    const { root, store } = fresh();
    const scripted = JSON.stringify([
      {
        title: "密钥事故",
        type: "reference",
        importance: 5,
        content: "key sk-abcdefghijklmnopqrst 泄露过",
      },
    ]);
    const pipeline = pipelineFor(store, scripted);
    const path = await writeSession(root, "chat-c", [
      JSON.stringify({ role: "user", content: "记住这个密钥事故的教训以后注意安全" }),
      JSON.stringify({ role: "assistant", content: "好的已注意" }),
    ]);
    const candidates = await pipeline.extract(path);
    expect(candidates).toHaveLength(1);
    const scope = projectScope("/ws");
    // The original extraction-only script is not a valid consolidation response.
    // Keep that rejection explicit; redaction is checked through the real store.
    await expect(pipeline.consolidate("/ws", candidates ?? [])).rejects.toThrow("模型响应无效");
    const saved = await store.save({
      scope,
      type: "reference",
      title: "密钥事故",
      content: "key sk-abcdefghijklmnopqrst 泄露过",
    });
    expect(saved.content).not.toContain("sk-abcdefghijklmnopqrst");
  });
});

describe("DDD12 MemoryPipeline Phase2 consolidate (U07)", () => {
  it("applies ADD/DELETE/NOOP with a live summary projection", async () => {
    const { store } = fresh();
    const ws = "/ws/proj";
    const scope = projectScope(ws);
    const seed = await store.save({
      scope,
      type: "project",
      title: "旧构建",
      content: "用 npm run build",
      importance: 6,
    });
    registerDeletion(store, seed);
    // 旧模型返回的 summary 仍兼容忽略；知识以实际卡为准。
    const ops = {
      ops: [
        { op: "DELETE", id: seed.id },
        {
          op: "ADD",
          candidate: {
            title: "构建顺序",
            type: "project",
            importance: 8,
            content: "先 pnpm -r gen 再 pnpm build",
          },
        },
        { op: "NOOP" },
      ],
      summary:
        "## 用户偏好\n无\n## 项目约定\n先 gen 再 build\n## 经验教训\n无\n## 记忆清单\n构建顺序",
    };
    const pipeline = pipelineFor(store, JSON.stringify(ops));
    const result = await pipeline.consolidate(ws, [
      {
        title: "构建顺序",
        type: "project",
        importance: 8,
        content: "先 pnpm -r gen 再 pnpm build",
      },
    ]);
    expect(result.deleted).toBe(1);
    expect(result.added).toBe(1);
    const cards = await store.list(scope);
    expect(cards.some((c) => c.title === "构建顺序")).toBe(true);
    expect(cards.some((c) => c.id === seed.id)).toBe(false);
    const summary = await store.summaryFor(ws);
    expect(summary).toContain("先 pnpm -r gen 再 pnpm build");
    expect(summary).not.toContain("旧构建");
    expect(Buffer.byteLength(summary ?? "")).toBeLessThanOrEqual(8_192);
  });

  it("repeated empty consolidation remains a no-op", async () => {
    const { store } = fresh();
    const pipeline = pipelineFor(store, '{"ops":[],"summary":"x"}');
    const first = await pipeline.consolidate("/ws/d", []);
    const second = await pipeline.consolidate("/ws/d", []);
    expect(first).toBeDefined();
    expect(second).toEqual({ added: 0, updated: 0, deleted: 0 });
  });
});

describe("DDD12 antibody + memory tools (U09/阶段 C)", () => {
  it("extractAntibody saves symptom→cause→fix card (U09)", async () => {
    const { store } = fresh();
    const scripted = JSON.stringify([
      {
        title: "edit_file 未先读导致失败",
        type: "antibody",
        importance: 8,
        content: "症状：edit_file 五级匹配失败\n原因：未先 read_file\n解法：先读再改",
      },
    ]);
    const pipeline = pipelineFor(store, scripted);
    await pipeline.extractAntibody({
      title: "修复构建脚本",
      failure: "超过最大轮次 30",
      workspaceRoot: "/ws/x",
    });
    const scope = projectScope("/ws/x");
    const cards = await store.list(scope);
    const antibody = cards.find((card) => card.type === "antibody");
    expect(antibody?.content).toContain("解法：先读再改");
  });

  it("extractAntibody skips empty failure or no-op output", async () => {
    const { store } = fresh();
    const pipeline = pipelineFor(store, "[]");
    await pipeline.extractAntibody({ title: "t", failure: "", workspaceRoot: "/ws/y" });
    expect(await store.list(projectScope("/ws/y"))).toHaveLength(0);
  });

  it("memory tools: search and read execute against store", async () => {
    const { root, store } = fresh();
    await store.save({
      scope: "user",
      type: "project",
      title: "部署要点",
      content: "部署前必须先跑测试再 build。".repeat(3),
    });
    const search = await executeMemoryTool(
      "memory_search",
      JSON.stringify({ query: "部署要点" }),
      store,
    );
    expect(search).toContain("部署要点");
    const read = await executeMemoryTool(
      "memory_read",
      JSON.stringify({ title: "部署要点" }),
      store,
    );
    expect(read).toContain("跑测试");
    const empty = await executeMemoryTool("memory_search", JSON.stringify({ query: "" }), store);
    expect(empty).toContain("错误");
    void root;
  });
});
