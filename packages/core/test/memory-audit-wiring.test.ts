/**
 * DDD19 E 组：真实 Store/Pipeline、旧日志兼容与 v2 ADD 撤销。
 * 新 fixture 与删除原卡全部保留；删除原语为保留式移动，非原生 unlink 验收。
 */
import {
  deny,
  memoryRoot,
  ownPipeline,
  ownStore,
  registerDeletion,
  retainedCards,
} from "./fixtures/memory-retained-fixture.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MemoryStore } from "../src/memory/store.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import { projectScope } from "../src/memory/store.js";
import { logChange, readChanges, rollbackMemory } from "../src/memory/workspace.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralResult, WireAdapter } from "../src/model/types.js";

function newStore(): { store: MemoryStore; root: string } {
  const dataDir = memoryRoot();
  const store = ownStore(new MemoryStore(dataDir));
  return { store, root: store.root };
}

function llmModelClient(completeText: string): ModelClient {
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return { text: completeText, toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    stream: () => deny("unexpected model stream"),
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

describe("W-HE1 rollback 语义", () => {
  it("UPDATE 回滚：真实两次原位更新后按同一ID恢复前一正文；rollback入日志", async () => {
    const { store, root } = newStore();
    const original = await store.save({
      scope: "proj-x",
      type: "project",
      title: "构建命令",
      content: "用 pnpm build",
      importance: 8,
      originSession: "chat-original.jsonl",
    });
    const firstSource = await store.show(original.id);
    expect(firstSource).toBeDefined();
    if (firstSource === undefined) throw new Error("Original memory source missing");
    const first = await store.update(firstSource, {
      type: "project",
      title: original.title,
      content: "用 pnpm -r build（更新版）",
    });
    const secondSource = await store.show(original.id);
    expect(secondSource).toBeDefined();
    if (secondSource === undefined) throw new Error("Updated memory source missing");
    const current = await store.update(secondSource, {
      type: "project",
      title: original.title,
      content: "用 pnpm build --filter core（第二次更新）",
    });
    await logChange(root, {
      ts: Date.now(),
      op: "UPDATE",
      id: current.id,
      title: current.title,
      scope: current.scope,
      type: current.type,
      manual: current.manual,
      before_content: first.content,
      after_content: current.content,
    });
    const result = await rollbackMemory(root, store, current.id);
    expect(result).toMatchObject({ ok: true, action: "restored", restoredId: original.id });
    const restored = await store.show(original.id);
    expect(restored).toMatchObject({
      id: original.id,
      content: first.content,
      created: original.created,
      originSession: original.originSession,
      importance: original.importance,
    });
    expect((await readChanges(root)).at(-1)?.op).toBe("ROLLBACK");
  });
  it("完整 v2 ADD 回滚移除该卡；旧 ADD 缺原像仍拒绝", async () => {
    const { store, root } = newStore();
    const card = await store.save({
      scope: "proj-x",
      type: "feedback",
      title: "新偏好",
      content: "喜欢 pnpm",
    });
    await logChange(root, {
      ts: Date.now(),
      op: "ADD",
      id: card.id,
      title: card.title,
      scope: card.scope,
      type: card.type,
      manual: card.manual,
      after_content: card.content,
    });
    const legacy = await rollbackMemory(root, store, card.id);
    expect(legacy.ok).toBe(false);
    expect(await store.show(card.id)).toBeDefined();
    const workspace = memoryRoot();
    const candidate = {
      title: card.title,
      type: "feedback" as const,
      importance: 7,
      content: card.content,
    };
    const pipeline = ownPipeline(
      new MemoryPipeline({
        store,
        modelClient: llmModelClient(JSON.stringify({ ops: [{ op: "ADD", candidate }] })),
      }),
    );
    expect((await pipeline.consolidate(workspace, [candidate])).added).toBe(1);
    const added = (await store.list(projectScope(workspace)))[0];
    expect(added).toBeDefined();
    if (added === undefined) throw new Error("Pipeline ADD card missing");
    const original = registerDeletion(store, added);
    const result = await rollbackMemory(root, store, added.id);
    expect(result).toMatchObject({ ok: true, action: "removed" });
    expect(await store.show(added.id)).toBeUndefined();
    expect(() => readFileSync(original)).toThrow();
    const retained = retainedCards[0];
    if (retained === undefined) throw new Error("Rollback card was not retained");
    expect(readFileSync(retained, "utf8")).toContain(candidate.content);
  });

  it("manual 手写卡拒绝回滚（红线）", async () => {
    const { store, root } = newStore();
    const card = await store.save({
      scope: "proj-x",
      type: "reference",
      title: "手写要点",
      content: "用户手写内容",
      manual: true,
    });
    await logChange(root, {
      ts: Date.now(),
      op: "ADD",
      id: card.id,
      title: card.title,
      scope: card.scope,
      type: card.type,
      manual: true,
      after_content: card.content,
    });
    const result = await rollbackMemory(root, store, card.id);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("保护");
    expect(await store.show(card.id)).toBeDefined();
  });

  it("无日志卡拒绝（早期/未记录变更不可回滚）", async () => {
    const { store, root } = newStore();
    const result = await rollbackMemory(root, store, "mem-unknown");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("日志");
  });
});

describe("W-HE2 pipeline 写路径留痕", () => {
  it("consolidate ADD 经假 LLM 决策落 memory_changes.jsonl（含 after 快照）", async () => {
    const { store } = newStore();
    const ws = memoryRoot();
    const pipeline = ownPipeline(
      new MemoryPipeline({
        store,
        modelClient: llmModelClient(
          JSON.stringify({
            ops: [
              {
                op: "ADD",
                candidate: {
                  title: "偏好：包管理器",
                  type: "feedback",
                  importance: 7,
                  content: "用户偏好 pnpm",
                },
              },
            ],
            summary: "项目摘要",
          }),
        ),
      }),
    );
    const report = await pipeline.consolidate(ws, [
      { title: "偏好：包管理器", type: "feedback", importance: 7, content: "用户偏好 pnpm" },
    ]);
    expect(report.added).toBe(1);
    const changes = await readChanges(store.root);
    const addEntry = changes.find((c) => c.op === "ADD");
    expect(addEntry?.after_content).toContain("pnpm");
    expect(typeof addEntry?.scope).toBe("string");
    // 日志文件真实存在
    const logText = readFileSync(join(store.root, "memory_changes.jsonl"), "utf8");
    expect(logText).toContain('"op":"ADD"');
  });
});
