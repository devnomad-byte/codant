/** DDD18 §7：会话边界脱壳——压缩边界剥离、JSONL roundtrip、wire 守卫（纯函数+临时目录，零网络）。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runCompact } from "../src/ant/compact-session.js";
import { microcompact } from "../src/ant/microcompact.js";
import { replayableSearchCalls, stripSearchCalls } from "../src/model/types.js";
import type { HostedSearchCall, NeutralMessage } from "../src/model/types.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

function call(id: string, wire: HostedSearchCall["wire"] = "anthropic-messages"): HostedSearchCall {
  return {
    callId: id,
    wire,
    status: "completed",
    action: { type: "search", query: "q" },
    results: [{ url: "https://a.com", title: "A", encryptedContent: "enc-" + id }],
  };
}

describe("W80 压缩边界脱壳", () => {
  it("stripSearchCalls：assistant 剥离保留正文；非 assistant 原样", () => {
    const message: NeutralMessage = {
      role: "assistant",
      content: "答案 [来源：ref_1]",
      searchCalls: [call("srv-1")],
    };
    const stripped = stripSearchCalls(message);
    expect("searchCalls" in stripped).toBe(false);
    expect(stripped.content).toBe("答案 [来源：ref_1]");
    const user: NeutralMessage = { role: "user", content: "u" };
    expect(stripSearchCalls(user)).toBe(user);
  });

  it("runCompact：keptTail 全脱壳（encryptedContent 不越压缩边界）", async () => {
    const root = mkdtempSync(join(tmpdir(), "codant-ws-compact-"));
    cleanup.push(root);
    const adapter = {
      async complete() {
        return {
          text: "## 任务意图\n无\n## 生效约束\n无\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n无",
          toolCalls: [],
          usage: {},
          finishReason: "stop" as const,
          model: "m",
        };
      },
    };
    const modelClient = {
      async bind() {
        return { alias: "m", contextWindow: 128_000 };
      },
      adapterFor() {
        return adapter;
      },
    };
    const history: NeutralMessage[] = [
      { role: "user", content: "问1" },
      { role: "assistant", content: "答1", searchCalls: [call("srv-old")] },
      { role: "user", content: "问2".repeat(2000) },
      { role: "assistant", content: "答2", searchCalls: [call("srv-new")] },
    ];
    const outcome = await runCompact(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { modelClient: modelClient as any, snapshot: async () => undefined },
      history,
    );
    expect(outcome.summary).toContain("## 下一步计划");
    for (const message of outcome.keptTail) {
      if (message.role === "assistant") expect("searchCalls" in message).toBe(false);
    }
    // 原历史不动（脱壳只发生在 keptTail 返回值上）
    expect(history[1]?.role === "assistant" && history[1].searchCalls?.[0]?.callId).toBe("srv-old");
  });

  it("microcompact：保护轮外的 assistant 脱壳、保护轮内保留", () => {
    const longTool = "x".repeat(2000);
    const history: NeutralMessage[] = [
      { role: "assistant", content: "a0", searchCalls: [call("srv-0")] },
      { role: "tool", toolCallId: "c0", name: "read_file", content: longTool },
      { role: "assistant", content: "a1", searchCalls: [call("srv-1")] },
      { role: "tool", toolCallId: "c1", name: "read_file", content: longTool },
      { role: "assistant", content: "a2", searchCalls: [call("srv-2")] },
      { role: "tool", toolCallId: "c2", name: "read_file", content: longTool },
    ];
    const result = microcompact(history, 0.95, 1);
    expect(result).toBeDefined();
    const messages = result?.history ?? [];
    const a0 = messages[0];
    const a2 = messages[4];
    expect(a0?.role === "assistant" && "searchCalls" in a0).toBe(false);
    expect(a2?.role === "assistant" && a2.searchCalls?.[0]?.callId).toBe("srv-2");
    // 中间轮（保护轮外）也脱壳
    const a1 = messages[2];
    expect(a1?.role === "assistant" && "searchCalls" in a1).toBe(false);
  });
});

describe("W81 wire 守卫与 JSONL 形状", () => {
  it("replayableSearchCalls：只取同 wire 调用", () => {
    const message = {
      searchCalls: [call("a", "openai-responses"), call("b", "anthropic-messages")],
    };
    expect(replayableSearchCalls(message, "anthropic-messages").map((c) => c.callId)).toEqual([
      "b",
    ]);
    expect(replayableSearchCalls(message, "openai-responses").map((c) => c.callId)).toEqual(["a"]);
    expect(replayableSearchCalls({}, "openai-responses")).toEqual([]);
  });

  it("SessionRecord 兼容：searchCalls 可 JSON 序列化 roundtrip（旧记录无字段容忍）", () => {
    const record = {
      ts: Date.now(),
      role: "assistant",
      content: "答",
      searchCalls: [call("srv-1")],
    };
    const parsed = JSON.parse(JSON.stringify(record)) as { searchCalls?: HostedSearchCall[] };
    expect(parsed.searchCalls?.[0]?.results[0]?.encryptedContent).toBe("enc-srv-1");
    const legacy = JSON.parse('{"ts":1,"role":"assistant","content":"旧"}') as {
      searchCalls?: HostedSearchCall[];
    };
    expect(legacy.searchCalls).toBeUndefined();
  });
});
