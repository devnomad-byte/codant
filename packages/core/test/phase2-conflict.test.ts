/**
 * DDD19 F 组：Phase2 冲突状态机（UPDATE 遇非 active 卡→supersede 链不覆盖）+
 * V2 记忆工具接线（memory_list 可用/缺面降级）（注入 LLM，零真实模型）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryStore } from "../src/memory/store.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import { readChanges } from "../src/memory/workspace.js";
import { executeMemoryToolV2 } from "../src/ant/memory-tools.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralResult, WireAdapter } from "../src/model/types.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // WAL 句柄——留给系统临时目录
    }
  }
});

function llmModelClient(completeText: string): ModelClient {
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return { text: completeText, toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
  };
  return {
    async bind() {
      return {
        alias: "m",
        provider: "mock",
        wire: "openai-chat-completions",
        baseUrl: "http://mock",
        model: "mock-model",
        apiKey: "k",
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
        contextWindow: 32_000,
      };
    },
    adapterFor() {
      return adapter;
    },
  } as unknown as ModelClient;
}

describe("W-HF1 Phase2 冲突状态机", () => {
  it("UPDATE 目标卡已 superseded → 不 forget：新卡顶替+旧卡进 supersede 链+审计 SUPERSEDE", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-f1-"));
    roots.push(dataDir);
    const store = new MemoryStore(dataDir);
    const ws = mkdtempSync(join(tmpdir(), "codant-f1-ws-"));
    roots.push(ws);
    // 预置：旧卡 A（active）→ 被 supersede（模拟既有冲突链）
    const cardA = await store.save({
      scope: "proj-f",
      type: "fact",
      title: "部署要点",
      content: "旧版部署要点",
    });
    await store.resolveConflict(cardA.id, "supersede", "mem-other");
    const superseded = await store.show(cardA.id);
    expect(superseded?.status).toBe("superseded");
    // LLM 决策：UPDATE 卡 A
    const pipeline = new MemoryPipeline({
      store,
      modelClient: llmModelClient(
        JSON.stringify({
          ops: [
            {
              op: "UPDATE",
              id: cardA.id,
              candidate: {
                title: "部署要点",
                type: "fact",
                importance: 6,
                content: "新版部署要点（supersede 后的更新）",
              },
            },
          ],
          summary: "s",
        }),
      ),
    });
    const report = await pipeline.consolidate(ws, [
      { title: "部署要点", type: "fact", importance: 6, content: "新版部署要点" },
    ]);
    expect(report.updated).toBe(1);
    // 旧卡未被 forget（supersede 链保留，指向新卡）
    const stillThere = await store.show(cardA.id);
    expect(stillThere).toBeDefined();
    // 审计记 SUPERSEDE（非 UPDATE）
    const ops = (await readChanges(store.root)).map((c) => c.op);
    expect(ops).toContain("SUPERSEDE");
    expect(ops).not.toContain("UPDATE");
  });

  it("UPDATE 目标卡 active → 原路径（forget+save，审计 UPDATE）", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-f2-"));
    roots.push(dataDir);
    const store = new MemoryStore(dataDir);
    const ws = mkdtempSync(join(tmpdir(), "codant-f2-ws-"));
    roots.push(ws);
    const cardA = await store.save({
      scope: "proj-f",
      type: "fact",
      title: "常规要点",
      content: "旧内容",
    });
    const pipeline = new MemoryPipeline({
      store,
      modelClient: llmModelClient(
        JSON.stringify({
          ops: [
            {
              op: "UPDATE",
              id: cardA.id,
              candidate: { title: "常规要点", type: "fact", importance: 5, content: "新内容" },
            },
          ],
          summary: "s",
        }),
      ),
    });
    await pipeline.consolidate(ws, [
      { title: "常规要点", type: "fact", importance: 5, content: "新内容" },
    ]);
    const ops = (await readChanges(store.root)).map((c) => c.op);
    expect(ops).toContain("UPDATE");
    expect(ops).not.toContain("SUPERSEDE");
  });
});

describe("W-HF2 V2 记忆工具面", () => {
  it("memory_list：真实 store 输出标题行；缺 list 面降级为错误提示", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codant-f3-"));
    roots.push(dataDir);
    const store = new MemoryStore(dataDir);
    await store.save({
      scope: "proj-f",
      type: "preference",
      title: "偏好 pnpm",
      content: "用户偏好 pnpm",
    });
    const output = await executeMemoryToolV2("memory_list", "{}", store, undefined);
    expect(output).toContain("偏好 pnpm");
    // 缺面降级（注入窄提供者只带 search）
    const narrow = {
      async search() {
        return [];
      },
    };
    const degraded = await executeMemoryToolV2("memory_list", "{}", narrow, undefined);
    expect(degraded).toContain("不可用");
  });

  it("memory_search 缺 search 面降级", async () => {
    const narrow = {
      async list() {
        return [];
      },
    };
    const degraded = await executeMemoryToolV2("memory_search", '{"query":"x"}', narrow, undefined);
    expect(degraded).toContain("不可用");
  });
});
