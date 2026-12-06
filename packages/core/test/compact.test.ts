import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionManager } from "../src/ant/session.js";
import { buildKeptTail, runCompact, snapshotSession } from "../src/ant/compact-session.js";
import { microcompact } from "../src/ant/microcompact.js";
import { COMPACT_MARKER } from "../src/ant/compact-session.js";
import type { NeutralMessage } from "../src/model/types.js";
import type { ModelClient } from "../src/model/client.js";
import { FakeClock, PheromoneBus } from "../src/bus/index.js";
import { HistorySource } from "../src/ant/history-source.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { modelViewReferenceSchema, modelViewSchema } from "../src/context/model-view-schema.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { WireAdapter } from "../src/model/types.js";

const roots: string[] = [];
const managers = new Set<SessionManager>();
const readerCloses = new Set<() => Promise<void>>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in compact fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const manager of managers) {
    try {
      manager.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const manager of managers) {
    try {
      await manager.drain();
      if (manager.hasActiveWork) throw new Error("Original compact manager remains active");
    } catch (error) {
      failures.push(error);
    }
  }
  for (const close of readerCloses) {
    try {
      await close();
      readerCloses.delete(close);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original compact owners retained");
    throw blockedCleanup;
  }
  managers.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // The two Session fixtures never enter this legacy cleanup list.
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function rawHistory(path: string): Promise<string> {
  const source = await HistorySource.open(path, undefined, undefined, (close) =>
    readerCloses.add(close),
  );
  const close = (): Promise<void> => source.close();
  readerCloses.add(close);
  let failure: unknown;
  try {
    let raw = "";
    for await (const line of source.lines()) {
      raw += line.raw;
      if (Buffer.byteLength(raw) > 256 * 1024) throw new Error("Fixture audit size exceeded");
    }
    return raw;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await close();
      readerCloses.delete(close);
    } catch (error) {
      throw new AggregateError(
        failure === undefined ? [error] : [failure, error],
        "Original compact reader retained",
      );
    }
  }
}

/** 可编程 mock 模型：按调用序回放（complete 返回脚本文本）。 */
function scriptedModel(completeText: string, calls: string[] = []): ModelClient {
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
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    async bind() {
      return bound;
    },
    adapterFor(): WireAdapter {
      return {
        wire: "openai-chat-completions" as const,
        async complete(_b, request) {
          calls.push(request.messages.map((m) => m.content).join("|"));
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
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
}

function historyFixture(rounds: number): NeutralMessage[] {
  const history: NeutralMessage[] = [];
  for (let r = 0; r < rounds; r += 1) {
    history.push({ role: "user", content: `第 ${r} 轮请求：帮我处理任务编号 ${r}` });
    history.push({
      role: "assistant",
      content: `第 ${r} 轮开始`,
      toolCalls: [{ callId: `c${r}`, name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    history.push({
      role: "tool",
      toolCallId: `c${r}`,
      name: "read_file",
      content: `x`.repeat(2_000),
    });
  }
  return history;
}

describe("DDD13 microcompact (U04)", () => {
  it("clears old tool results beyond 5 recent rounds, keeps pairing, exempts errors, idempotent", () => {
    const history = historyFixture(8);
    const result = microcompact(history, 0.8);
    expect(result).toBeDefined();
    expect(result?.clearedResults).toBeGreaterThan(0);
    const next = result?.history ?? [];
    // 配对结构不动：消息数不变
    expect(next.length).toBe(history.length);
    // 最近 5 轮的 tool content 未清
    const recentTool = next.filter((m) => m.role === "tool").slice(-5);
    for (const m of recentTool) expect(m.content).not.toContain("已清理");
    // 清理的是占位
    const cleared = next.filter((m) => m.role === "tool" && m.content.includes("已清理"));
    expect(cleared.length).toBe(result?.clearedResults);
    // 幂等：再跑一次无新清理
    const again = microcompact(next, 0.8);
    expect(again?.clearedResults ?? 0).toBe(0);
  });

  it("does nothing below threshold or with insufficient savings", () => {
    expect(microcompact(historyFixture(8), 0.5)).toBeUndefined();
    const small: NeutralMessage[] = [
      { role: "assistant", content: "a", toolCalls: [{ callId: "c", name: "t", arguments: "{}" }] },
      { role: "tool", toolCallId: "c", name: "t", content: "x".repeat(300) },
    ];
    // 轮数不足
    expect(microcompact(small, 0.9)).toBeUndefined();
  });

  it("exempts error results", () => {
    const history: NeutralMessage[] = [];
    for (let r = 0; r < 7; r += 1) {
      history.push({
        role: "assistant",
        content: `r${r}`,
        toolCalls: [{ callId: `c${r}`, name: "t", arguments: "{}" }],
      });
      history.push({
        role: "tool",
        toolCallId: `c${r}`,
        name: "t",
        content: r === 0 ? `错误：失败详情`.padEnd(1_500, "x") : "y".repeat(1_500),
      });
    }
    const result = microcompact(history, 0.9);
    const first = result?.history[1];
    expect(first?.content).toContain("错误：失败详情");
  });
});

describe("DDD13 buildKeptTail (U08)", () => {
  it("keeps recent messages within budget, anchored on latest user message", () => {
    const history = historyFixture(10);
    const tail = buildKeptTail(history);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThan(history.length);
    // 尾部最后一条=原历史最后一条
    expect(tail.at(-1)).toEqual(history.at(-1));
  });
});

describe("DDD13 runCompact + SessionManager.compact (U06/U07/U09)", () => {
  it("runCompact produces five-section summary and injects user instructions (U07)", async () => {
    const calls: string[] = [];
    const model = scriptedModel(
      "## 任务意图\n修复构建\n## 生效约束\npnpm\n## 已完成\n读文件\n## 未知与风险\n无\n## 下一步计划\n跑测试",
      calls,
    );
    const history = historyFixture(4);
    let snapshotted = false;
    const outcome = await runCompact(
      {
        modelClient: model,
        snapshot: async () => {
          snapshotted = true;
        },
      },
      history,
      "重点保留认证修复",
    );
    expect(snapshotted).toBe(true);
    expect(outcome.summary).toContain("任务意图");
    // 请求里含五段 prompt 与用户指令
    expect(calls[0]).toContain("任务意图");
    expect(calls[0]).toContain("重点保留认证修复");
  });

  it("runCompact propagates provider failures without shrinking history (U09 部分)", async () => {
    const failModel: ModelClient = {
      async bind() {
        return {
          alias: "x",
          provider: "x",
          wire: "chat-completions" as const,
          baseUrl: "x",
          model: "m",
          apiKey: "k",
          retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
          contextWindow: 32_000,
        };
      },
      adapterFor() {
        return {
          wire: "chat-completions" as const,
          async complete() {
            throw new Error("window exceeded");
          },
          async *stream() {
            yield { kind: "finish" as const, reason: "stop" as const };
          },
        };
      },
      beginForeground: () => ({ attach() {}, release() {} }),
    } as unknown as ModelClient;
    await expect(
      runCompact({ modelClient: failModel, snapshot: async () => undefined }, historyFixture(3)),
    ).rejects.toThrow("window exceeded");
  });

  it("SessionManager.compact snapshots arc and rebuilds history (U06)", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-cmp-"));
    vi.stubEnv("CODANT_DATA_DIR", root);
    vi.stubGlobal("fetch", io.denied);
    await mkdir(join(root, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    const model = scriptedModel(
      "## 任务意图\n测试\n## 生效约束\n无\n## 已完成\n对话\n## 未知与风险\n无\n## 下一步计划\n继续",
    );
    const manager = new SessionManager({
      bus,
      modelClient: model,
      hooks: new HookEngine(undefined),
    });
    managers.add(manager);
    const session = await manager.start(root);
    // 造一段历史（直接操纵）
    for (const message of historyFixture(3)) session.history.push(message);
    const original = [...session.history];
    // compact 本身先把完整原始消息追加，再从同来源快照。
    const sessDir = join(root, "sessions");
    expect((await manager.compact(session.id, undefined, { manual: true })).compacted).toBe(true);
    const files = await readdir(join(root, "sessions"));
    expect(files.some((f) => f.startsWith(`${session.id}.arc-`))).toBe(true);
    expect(session.history[0]?.content).toContain(COMPACT_MARKER);
    const persisted = await rawHistory(join(sessDir, `${session.id}.jsonl`));
    const rows = persisted
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const references = rows.filter((row) => row.name === "codant_model_view");
    expect(references).toHaveLength(1);
    const reference = modelViewReferenceSchema.parse(
      Object.fromEntries(
        Object.entries(references[0] ?? {}).filter(
          ([key]) => !["ts", "role", "name"].includes(key),
        ),
      ),
    );
    expect(reference.sessionId).toBe(session.id);
    expect(reference.version).toBe(2);
    if (reference.version !== 2) throw new Error("Expected current model-view adoption");
    const arc = await rawHistory(join(sessDir, reference.adoption.sourceSnapshot));
    const acquired = arc
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.role !== "system");
    expect(acquired).toHaveLength(original.length);
    acquired.forEach((row, index) => expect(row).toMatchObject(original[index] ?? {}));
    expect(
      Buffer.from(persisted).subarray(0, Buffer.byteLength(arc)).equals(Buffer.from(arc)),
    ).toBe(true);
    expect(rows.some((row) => row.compacted === true)).toBe(false);
    const bytes = await readFile(join(sessDir, "views", reference.file));
    expect(bytes.length).toBe(reference.bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(reference.hash);
    const view = modelViewSchema.parse(JSON.parse(bytes.toString("utf8")));
    expect(view.sessionId).toBe(session.id);
    expect(view.version).toBe(2);
    expect(view.sourceSnapshot).toBe(reference.adoption.sourceSnapshot);
    expect(view.input.messageCount).toBe(original.length);
    expect(view.input.hash).toBe(
      createHash("sha256").update(JSON.stringify(original)).digest("hex"),
    );
    expect(view.history[0]?.message.content).toContain("任务意图");
    expect(view.history.map((item) => item.message)).toEqual(session.history);
    await manager.exit(session.id);
  }, 20_000);

  it("circuit breaker disables auto compact after 3 failures (U09)", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-cmp2-"));
    vi.stubEnv("CODANT_DATA_DIR", root);
    vi.stubGlobal("fetch", io.denied);
    await mkdir(join(root, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const clock = new FakeClock();
    const bus = new PheromoneBus(clock);
    let completeCalls = 0;
    const failModel: ModelClient = {
      readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
      async bind() {
        return {
          alias: "x",
          provider: "x",
          wire: "openai-chat-completions" as const,
          baseUrl: "x",
          model: "m",
          apiKey: "k",
          retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
          contextWindow: 32_000,
        };
      },
      adapterFor(): WireAdapter {
        return {
          wire: "openai-chat-completions" as const,
          async complete() {
            completeCalls += 1;
            throw new Error("boom");
          },
          async *stream() {
            yield { kind: "finish" as const, reason: "stop" as const };
          },
        };
      },
      beginForeground: () => ({ attach() {}, release() {} }),
    } as unknown as ModelClient;
    const manager = new SessionManager({
      bus,
      modelClient: failModel,
      hooks: new HookEngine(undefined),
    });
    managers.add(manager);
    const session = await manager.start(root);
    // DDD19：G8 零摘要重置会跳过 LLM——夹具带 tool 消息确保走策略路径
    for (const message of historyFixture(1)) session.history.push(message);
    const original = structuredClone(session.history);
    for (let i = 0; i < 3; i += 1) {
      await expect(manager.compact(session.id)).rejects.toThrow("boom");
      expect(session.history).toEqual(original);
    }
    expect(completeCalls).toBe(3);
    const blocked = await manager.compact(session.id);
    expect(blocked.compacted).toBe(false);
    expect(blocked.warning).toContain("禁用");
    expect(completeCalls).toBe(3);
    // 手动仍可尝试（会再失败但不被拦截）
    await expect(manager.compact(session.id, undefined, { manual: true })).rejects.toThrow("boom");
    expect(completeCalls).toBe(4);
    expect(session.history).toEqual(original);
    await manager.exit(session.id);
  }, 20_000);
});

describe("DDD13 snapshotSession arc semantics (B7)", () => {
  it("snapshots increment arc sequence", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-arc-"));
    roots.push(root);
    const dir = join(root, "sessions");
    await import("node:fs/promises").then((m) => m.mkdir(dir, { recursive: true }));
    await writeFile(join(dir, "chat-x.jsonl"), "line1\n", "utf8");
    await snapshotSession(dir, "chat-x");
    await snapshotSession(dir, "chat-x");
    const files = await readdir(dir);
    expect(files.filter((f) => f.includes(".arc-")).length).toBe(2);
  });
});
