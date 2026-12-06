/** Original DDD14 retained-view contracts, using the repository's normal test runner. */
import assert from "node:assert/strict";
import type * as Files from "node:fs";
import type * as AsyncFiles from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, it, vi } from "vitest";
import { buildRetainedTail64K, executeCompact } from "../src/ant/compact-enhanced.js";
import type { CompactHook, CompactStrategy } from "../src/ant/compact-enhanced.js";
import { envelopesOf, estimateHistoryTokens } from "../src/ant/history-manager.js";
import type { HistoryEnvelope, HistorySource } from "../src/ant/history-manager.js";
import { RetainedContext } from "../src/ant/retained-context.js";
import { estimateMessage } from "../src/context/estimate.js";
import type { NeutralMessage } from "../src/model/types.js";

const ports = vi.hoisted(() => ({
  deny: vi.fn((): never => {
    throw new Error("External IO is forbidden in retained-view RAM contracts");
  }),
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Files>();
  const safe = {
    ...actual,
    ...Object.fromEntries(
      Object.entries(actual)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => [name, ports.deny]),
    ),
    promises: new Proxy({}, { get: () => ports.deny }),
  };
  return { ...safe, default: safe };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof AsyncFiles>();
  const safe = {
    ...actual,
    ...Object.fromEntries(
      Object.entries(actual)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => [name, ports.deny]),
    ),
  };
  return { ...safe, default: safe };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  const safe = {
    ...actual,
    ...Object.fromEntries(
      Object.entries(actual)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => [name, ports.deny]),
    ),
  };
  return { ...safe, default: safe };
});
beforeEach(() => vi.stubGlobal("fetch", ports.deny));
afterEach(() => {
  assert.equal(ports.deny.mock.calls.length, 0);
  vi.unstubAllGlobals();
  ports.deny.mockClear();
});

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function item(
  id: string,
  message: NeutralMessage,
  source: HistorySource = message.role,
): HistoryEnvelope {
  return { id, message, source, createdAt: 123 };
}
function sized(id: string, role: "user" | "assistant", tokens: number): HistoryEnvelope {
  return item(id, { role, content: "x".repeat((tokens - 8) * 3) });
}
function batch(id: string, argumentsText = "{}", output = "读取结果"): HistoryEnvelope[] {
  return [
    item(id + "-call", {
      role: "assistant",
      content: "",
      toolCalls: [{ callId: id, name: "read_file", arguments: argumentsText }],
    }),
    item(id + "-result", {
      role: "tool",
      toolCallId: id,
      name: "read_file",
      content: output,
    }),
  ];
}
function originalView(history: HistoryEnvelope[], expected: HistoryEnvelope[]) {
  const before = structuredClone(history);
  freeze(history);
  const tail = buildRetainedTail64K(history);
  assert.deepEqual(
    tail.map(({ id }) => id),
    expected.map(({ id }) => id),
  );
  for (const [index, actual] of tail.entries()) {
    assert.equal(actual, expected[index], "Keep the original envelope, never a synthetic result");
    assert.equal(actual.message, expected[index]?.message);
    assert.ok(estimateMessage(actual.message) <= 10000);
  }
  assert.ok(estimateHistoryTokens(tail) <= 64000);
  assert.deepEqual(history, before);
  return tail;
}

it("DDD14 retained view preserves the latest user and whole original tool batches within canonical limits", () => {
  const chinese = item("chinese", { role: "user", content: "中文记忆" });
  const image = item("image", {
    role: "user",
    content: [
      { type: "text", text: "图中要求" },
      { type: "image", mime: "image/png", dataB64: "AA==" },
    ],
  });
  const assistant: Extract<NeutralMessage, { role: "assistant" }> = {
    role: "assistant",
    content: "搜索结果",
    searchCalls: [
      {
        callId: "hosted",
        wire: "openai-responses",
        status: "completed",
        action: { type: "search", query: "官方资料" },
        results: [{ url: "https://example.test/source", title: "资料", snippet: "中文摘录" }],
      },
    ],
  };
  const search = item("search", assistant);
  const counted = freeze([chinese, image, search]);
  assert.equal(estimateHistoryTokens([chinese]), 12);
  assert.equal(estimateHistoryTokens([image]), 4108);
  const withoutSearch = { role: assistant.role, content: assistant.content };
  assert.ok(estimateHistoryTokens([search]) > estimateMessage(withoutSearch));
  assert.equal(
    estimateHistoryTokens(counted),
    counted.reduce((sum, value) => sum + estimateMessage(value.message), 0),
  );

  const earlier = batch("earlier"),
    later = batch("later");
  const separated = batch("separated"),
    excluded = batch("excluded");
  const [separatedCall, separatedResult] = separated;
  const [excludedCall, excludedResult] = excluded;
  assert.ok(separatedCall && separatedResult && excludedCall && excludedResult);
  const anchor = item("anchor", {
    role: "user",
    content: "[上下文压缩] 这是用户要求逐字保留的真实正文",
  });
  originalView(
    [
      ...earlier,
      ...batch("big-call", "x".repeat(30000)),
      ...batch("big-result", "{}", "中".repeat(10000)),
      separatedCall,
      item("host-boundary", { role: "system", content: "宿主消息" }),
      separatedResult,
      excludedCall,
      { ...excludedResult, source: "compaction-summary" },
      anchor,
      ...later,
      item("summary", { role: "user", content: "宿主摘要" }, "compaction-summary"),
      item("retained", { role: "user", content: "宿主保留" }, "retained-injection"),
    ],
    [...earlier, anchor, ...later],
  );
  const exact = sized("exact-10k", "user", 10000);
  assert.equal(estimateMessage(exact.message), 10000);
  originalView([exact], [exact]);
  const six = Array.from({ length: 6 }, (_, index) => sized(`recent-${index}`, "assistant", 10000));
  const reserved = sized("reserved-4k", "user", 4000);
  const tail = originalView(
    [sized("older-over-total", "assistant", 9), reserved, ...six],
    [reserved, ...six],
  );
  assert.equal(estimateHistoryTokens(tail), 64000);
});

it("DDD14 retained view always summarizes short input and rejects oversized anchors before strategy", async () => {
  const instructions = "  请保留所有已完成结论\n不要遗漏未知项，也不要重复执行工具。  ";
  const summary =
    "## 任务意图\n继续工作\n## 生效约束\n无\n## 已完成\n已核对\n## 未知与风险\n无\n## 下一步计划\n继续";
  for (const trigger of ["user-requested", "low-value-reset"] as const) {
    const raw = freeze<NeutralMessage[]>([
      { role: "user", content: "[上下文压缩] 用户亲自输入的需求，不是可丢弃的宿主摘要" },
      { role: "assistant", content: "已收到" },
    ]);
    const history = freeze(envelopesOf(raw)),
      before = structuredClone(history);
    const retained = new RetainedContext();
    retained.add({
      kind: "user-directive",
      content: "只保留授权范围内的工作",
      acceptedAt: 1,
      sourceSessionId: "fixture",
    });
    const compact = vi.fn<CompactStrategy["compact"]>(async () => ({ summary }));
    const pre = vi.fn<CompactHook["onPreCompact"]>(async () => undefined);
    const post = vi.fn<CompactHook["onPostCompact"]>(async () => undefined);
    const output = await executeCompact(
      {
        retainedContext: retained,
        hooks: [{ onPreCompact: pre, onPostCompact: post }],
        strategy: { name: "controlled-summary", compact },
      },
      { sessionId: "fixture", history, trigger, phase: "pre-turn", instructions },
    );
    assert.equal(compact.mock.calls.length, 1, trigger);
    assert.equal(compact.mock.calls[0]?.[0], history);
    assert.equal(compact.mock.calls[0]?.[1], instructions);
    assert.equal(output.summary, summary);
    assert.equal(output.newHistory[0]?.source, "compaction-summary");
    assert.equal(output.newHistory[1]?.source, "retained-injection");
    assert.equal(output.newHistory[2], history[0]);
    assert.equal(output.newHistory[3], history[1]);
    assert.equal(output.newHistory[2]?.message, raw[0]);
    assert.equal(
      output.originalTokens,
      raw.reduce((sum, message) => sum + estimateMessage(message), 0),
    );
    assert.equal(output.compactedTokens, estimateHistoryTokens(output.newHistory));
    assert.equal(pre.mock.calls.length, 1);
    assert.equal(pre.mock.calls[0]?.[0].tokenEstimate, output.originalTokens);
    // Post belongs to SessionCompaction after adoption; this pure preparation has not adopted.
    assert.equal(post.mock.calls.length, 0);
    assert.deepEqual(history, before);
  }
  for (const tokens of [10001, 64001]) {
    const raw = freeze<NeutralMessage[]>([
      sized("huge", "user", tokens).message,
      { role: "assistant", content: "较新的答复不能挤掉用户输入" },
    ]);
    const history = freeze(envelopesOf(raw)),
      before = structuredClone(history);
    const compact = vi.fn<CompactStrategy["compact"]>(async () => ({ summary }));
    await assert.rejects(
      executeCompact(
        {
          retainedContext: new RetainedContext(),
          hooks: [],
          strategy: { name: "must-not-run", compact },
        },
        {
          sessionId: "fixture",
          history,
          trigger: "user-requested",
          phase: "pre-turn",
          instructions,
        },
      ),
      /最新用户消息.*预算/,
    );
    assert.equal(compact.mock.calls.length, 0);
    assert.deepEqual(history, before);
  }
});
