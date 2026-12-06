/** DDD18 §8.1：collectStream 对 hosted 搜索流事件的累积与会话事件转发（纯函数）。 */
import { describe, expect, it } from "vitest";

import { collectStream } from "../src/ant/scout.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent, TurnEventSink } from "../src/ant/events.js";
import type { NeutralStreamEvent } from "../src/model/types.js";

function sink(): { events: SessionEvent[]; emitter: TurnEmitter } {
  const events: SessionEvent[] = [];
  const target: TurnEventSink = { emit: (event) => events.push(event) };
  return { events, emitter: new TurnEmitter("s1", "t1", target, "worker-1") };
}

async function* streamOf(events: NeutralStreamEvent[]): AsyncIterable<NeutralStreamEvent> {
  for (const event of events) yield event;
}

describe("W60 collectStream 搜索事件", () => {
  it("start/end → NeutralResult.searchCalls 累积 + search/started、search/completed 转发", async () => {
    const { events, emitter } = sink();
    const result = await collectStream(
      streamOf([
        { kind: "text-delta", text: "查一下" },
        {
          kind: "hosted-search-start",
          callId: "ws_1",
          action: { type: "search", query: "glM-4.7 发布时间" },
        },
        {
          kind: "hosted-search-end",
          call: {
            callId: "ws_1",
            wire: "openai-responses",
            status: "completed",
            action: { type: "search", query: "glM-4.7 发布时间" },
            results: [
              { url: "https://a.com", title: "A" },
              { url: "https://b.com", title: "B" },
            ],
          },
        },
        { kind: "finish", reason: "stop" },
      ]),
      emitter,
      "test-model",
    );
    expect(result.searchCalls).toHaveLength(1);
    expect(result.searchCalls?.[0]?.callId).toBe("ws_1");
    const started = events.find((e) => e.type === "search/started");
    expect(started).toMatchObject({ query: "glM-4.7 发布时间", antId: "worker-1" });
    const completed = events.find((e) => e.type === "search/completed");
    expect(completed).toMatchObject({
      query: "glM-4.7 发布时间",
      resultCount: 2,
      searchStatus: "ok",
    });
  });

  it("失败调用 → searchStatus failed + error 文本；open_page 动作的 query=url", async () => {
    const { events, emitter } = sink();
    const result = await collectStream(
      streamOf([
        {
          kind: "hosted-search-start",
          callId: "srv_1",
          action: { type: "open_page", url: "https://docs.example.com/x" },
        },
        {
          kind: "hosted-search-end",
          call: {
            callId: "srv_1",
            wire: "anthropic-messages",
            status: "failed",
            action: { type: "open_page", url: "https://docs.example.com/x" },
            results: [],
            error: "too_many_requests",
          },
        },
        { kind: "finish", reason: "stop" },
      ]),
      emitter,
      "test-model",
    );
    const completed = events.find((e) => e.type === "search/completed");
    expect(completed).toMatchObject({
      query: "https://docs.example.com/x",
      resultCount: 0,
      searchStatus: "failed",
      error: "too_many_requests",
    });
    expect(result.searchCalls?.[0]?.status).toBe("failed");
  });

  it("无搜索事件 → searchCalls 缺省（不产生空数组字段）", async () => {
    const { emitter } = sink();
    const result = await collectStream(
      streamOf([
        { kind: "text-delta", text: "hi" },
        { kind: "finish", reason: "stop" },
      ]),
      emitter,
      "test-model",
    );
    expect(result.searchCalls).toBeUndefined();
  });

  it.each(["in_progress", "searching", "incomplete", "unknown"] as const)(
    "preserves %s without reporting a failed or completed search",
    async (status) => {
      const { events, emitter } = sink();
      const call = {
        callId: "search-1",
        wire: "anthropic-messages" as const,
        status,
        action: { type: "unknown" as const },
        error: "upstream detail",
      };
      const result = await collectStream(
        streamOf([
          { kind: "hosted-search-end", call },
          { kind: "finish", reason: "stop" },
        ]),
        emitter,
        "fixture",
      );
      const end = events.find((event) => event.type === "search/completed");
      expect(end).toMatchObject({
        searchUnconfirmed: true,
        error: expect.stringContaining("勿自动重试"),
      });
      expect(end).not.toHaveProperty("searchStatus");
      expect(end).not.toHaveProperty("resultCount");
      expect(result.searchCalls).toEqual([call]);
    },
  );
});
