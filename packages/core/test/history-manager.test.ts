import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  appendPersist,
  atomicRewrite,
  ensurePairing,
  envelope,
  estimateHistoryTokens,
  loadFromFile,
  toModelMessages,
} from "../src/ant/history-manager.js";
import { RetainedContext } from "../src/ant/retained-context.js";
import {
  HistorySource,
  historySegmentPath,
  historySegmentsDirectory,
} from "../src/ant/history-source.js";

async function fresh(): Promise<string> {
  return mkdtemp(join(tmpdir(), "codant-hm-"));
}

describe("DDD14 HistoryManager (F1-F3)", () => {
  it("toModelMessages filters retained-injection, converts compaction-summary to user", () => {
    const items = [
      envelope({ role: "user", content: "你好" }, "user"),
      envelope({ role: "assistant", content: "回复" }, "assistant"),
      envelope({ role: "system", content: "宿主保留" }, "retained-injection"),
      envelope({ role: "system", content: "压缩摘要" }, "compaction-summary"),
    ];
    const model = toModelMessages(items);
    expect(model).toHaveLength(3);
    expect(model[2]?.role).toBe("user"); // compaction-summary → user
    expect(model.some((m) => m.content === "宿主保留")).toBe(false); // retained 被滤
  });

  it("ensurePairing repairs orphan toolCalls (F2/U02)", () => {
    const items = [
      envelope({ role: "user", content: "读文件" }, "user"),
      envelope(
        {
          role: "assistant",
          content: "好的",
          toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
        },
        "assistant",
      ),
      // 缺 c1 的 tool 结果——孤儿
      envelope({ role: "user", content: "然后呢" }, "user"),
      envelope(
        {
          role: "assistant",
          content: "另一个",
          toolCalls: [
            { callId: "c2", name: "grep", arguments: '{"pattern":"x"}' },
            { callId: "c3", name: "glob", arguments: '{"pattern":"*.ts"}' },
          ],
        },
        "assistant",
      ),
      envelope({ role: "tool", toolCallId: "c2", name: "grep", content: "结果" }, "tool"),
      // 缺 c3
    ];
    const { repaired } = ensurePairing(items);
    expect(repaired).toBe(2); // c1 和 c3 各补一条
    // 配对完整：每个 toolCalls 的 callId 都有对应 tool 消息
    const callIds = new Set<string>();
    for (const item of items) {
      if (item.message.role === "assistant" && "toolCalls" in item.message) {
        for (const c of (item.message as { toolCalls: { callId: string }[] }).toolCalls) {
          callIds.add(c.callId);
        }
      }
    }
    const resultIds = new Set(
      items
        .filter((i) => i.message.role === "tool")
        .map((i) => (i.message as { toolCallId: string }).toolCallId),
    );
    for (const id of callIds) expect(resultIds.has(id)).toBe(true);
    // 已修复的不再重复修复（幂等）
    const again = ensurePairing(items);
    expect(again.repaired).toBe(0);
  });

  it("appendPersist preserves segmented originals; atomicRewrite only changes a separate derived export (F3/U01)", async () => {
    const root = await fresh();
    const dir = join(root, "sessions");
    const first = envelope({ role: "user", content: "第一条" }, "user");
    const second = envelope({ role: "assistant", content: "第二条" }, "assistant");
    await appendPersist(dir, "chat-test", first);
    const path = join(dir, "chat-test.jsonl");
    const index = join(historySegmentsDirectory(path), "index.jsonl");
    const originals = new Map<string, Buffer>([[index, await readFile(index)]]);
    expect(originals.get(index)?.length).toBeGreaterThan(0);
    const source = await HistorySource.open(path);
    let failure: unknown;
    try {
      for await (const segment of source.segments()) {
        const physical = historySegmentPath(path, segment);
        const bytes = await readFile(physical);
        if (segment.sequence > 0) expect(bytes.length).toBeGreaterThan(0);
        originals.set(physical, bytes);
      }
      expect(originals.size).toBeGreaterThanOrEqual(3); // Index, compatibility base, nonempty segment.
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      try {
        await source.close();
      } catch (close) {
        throw Object.assign(
          new AggregateError(
            failure === undefined ? [close] : [failure, close],
            "Original history reader retained",
            { cause: failure ?? close },
          ),
          { historySource: source },
        );
      }
    }
    await appendPersist(dir, "chat-test", second);
    const loaded = await loadFromFile(dir, "chat-test");
    expect(loaded.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(loaded.map((item) => item.message.content)).toEqual(["第一条", "第二条"]);

    // The retired repair helper is exercised only on a fresh derived export, never audit history.
    const derived = join(root, "derived-export");
    await atomicRewrite(derived, "projection", [first, second]);
    await atomicRewrite(derived, "projection", [
      envelope({ role: "user", content: "新派生视图" }, "user"),
    ]);
    const output = await readFile(join(derived, "projection.jsonl"), "utf8");
    expect(output).toContain("新派生视图");
    expect(output).not.toContain("第一条");
    for (const [physical, bytes] of originals) {
      const after = await readFile(physical);
      expect(after.subarray(0, bytes.length)).toEqual(bytes);
    }
    expect((await loadFromFile(dir, "chat-test")).map((item) => item.id)).toEqual([
      first.id,
      second.id,
    ]);
    // Dedicated fixture files and original audit bytes remain available for inspection.
  });

  it("loadFromFile tolerates corrupt trailing line", async () => {
    const root = await fresh();
    const dir = join(root, "sessions");
    const { mkdir, writeFile: wf } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    await wf(
      join(dir, "chat-broken.jsonl"),
      '{"role":"user","content":"好行"}\n{"role":"user","content":"坏行前半',
      "utf8",
    );
    const items = await loadFromFile(dir, "chat-broken");
    expect(items).toHaveLength(1);
    expect(items[0]?.message.content).toBe("好行");
  });

  it("estimateHistoryTokens counts by content not JSON overhead", () => {
    const items = [envelope({ role: "user", content: "a".repeat(400) }, "user")];
    const tokens = estimateHistoryTokens(items);
    // Shared local estimate: ceil(400 UTF-8 bytes / 3) + 8 role overhead.
    expect(tokens).toBe(142);
  });
});

describe("DDD14 RetainedContext (F4/U04/U05)", () => {
  it("records approval and injects after compact", () => {
    const ctx = new RetainedContext();
    ctx.recordApproval("edit_file", "src/app.ts", "chat-1");
    expect(ctx.size).toBe(1);
    const injection = ctx.toInjectionMessages();
    expect(injection).toHaveLength(1);
    expect(injection[0]?.content).toContain("edit_file");
    expect(injection[0]?.content).toContain("src/app.ts");
  });

  it("bounded at 8 records (U05)", () => {
    const ctx = new RetainedContext();
    for (let i = 0; i < 12; i += 1) {
      ctx.add({
        kind: "approval-grant",
        content: `授权 ${i}`,
        acceptedAt: Date.now(),
        sourceSessionId: "s",
      });
    }
    expect(ctx.size).toBe(8);
    // 最旧的被淘汰
    expect(ctx.facts[0]?.content).toBe("授权 4");
  });

  it("total bytes bounded", () => {
    const ctx = new RetainedContext();
    for (let i = 0; i < 8; i += 1) {
      ctx.add({
        kind: "user-directive",
        content: "x".repeat(10_000), // 每条 10KB，8 条=80KB > 64KB 限制
        acceptedAt: Date.now(),
        sourceSessionId: "s",
      });
    }
    const total = ctx.facts.reduce((sum, f) => sum + f.content.length, 0);
    expect(total).toBeLessThanOrEqual(65_536);
  });
});
