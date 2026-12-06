/** In-memory adapter/collector fixtures: no real model, network, file IO or child processes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TurnEmitter } from "../src/ant/events.js";
import { McpOutputGuard } from "../src/ant/mcp-output-guard.js";
import { collectStream } from "../src/ant/model-stream.js";
import { zhipuSearchObservationOf } from "../src/ant/zhipu-search-audit.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import { ChatCompletionsAdapter } from "../src/model/chat.js";
import type { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type {
  BoundModel,
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
} from "../src/model/types.js";
import {
  ZhipuSearchObservationTracker,
  zhipuSearchObservationSchema,
} from "../src/model/zhipu-search-observation.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const failure = new Error("Unexpected external IO in Zhipu observation fixture");
      failures.push(failure);
      throw failure;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));

const owners = new Set<ModelCapacityOwner>();
beforeEach(() => {
  expect(owners.size).toBe(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  for (const owner of owners) {
    owner.close();
    await owner.drain();
    expect(owner.hasActiveWork).toBe(false);
    owners.delete(owner);
  }
  expect(external.failures).toEqual([]);
  vi.unstubAllGlobals();
});

const bound: BoundModel = {
  alias: "glm-fixture",
  provider: "bigmodel",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v4",
  model: "glm-fixture",
  apiKey: "fixture-only",
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  contextWindow: 128_000,
};
const hosted: NonNullable<ModelRequest["tools"]> = [
  { type: "web_search", vendor: "zhipu", settings: { engine: "search_std" } },
];

function fixture(response: Response | Error): {
  adapter: ChatCompletionsAdapter;
  bodies: unknown[];
} {
  const capacity = fixtureCapacity()(bound);
  owners.add(capacity.owner);
  const bodies: unknown[] = [];
  const adapter = new ChatCompletionsAdapter(
    async (input, init) => {
      if (
        String(input) !== "https://fixture.invalid/v4/chat/completions" ||
        init?.method !== "POST"
      )
        return external.deny();
      bodies.push(JSON.parse(String(init.body)) as unknown);
      if (response instanceof Error) throw response;
      return response;
    },
    () => capacity,
  );
  return { adapter, bodies };
}

function completed(extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      ...extra,
      choices: [{ message: { content: "原样回答" }, finish_reason: "stop" }],
    }),
    { status: 200 },
  );
}

function events(chunks: unknown[], done = true): Response {
  const wire = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(wire + (done ? "data: [DONE]\n\n" : ""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function emitter(): { sink: unknown[]; value: TurnEmitter } {
  const sink: unknown[] = [];
  return {
    sink,
    value: new TurnEmitter("fixture-session", "fixture-turn", { emit: (e) => sink.push(e) }),
  };
}

describe("智谱来源响应观察（零真实模型）", () => {
  it.each(["complete", "stream"] as const)("%s 未派发被拒绝时不产生来源观察", async (mode) => {
    const { adapter, bodies } = fixture(completed());
    const partial = vi.fn();
    const physical = vi.fn();
    const request: ModelRequest = {
      messages: [],
      tools: hosted,
      assertBeforeSend: () => {
        throw new Error("fixture denied");
      },
      onPhysicalSend: physical,
      onNativeSearchFailure: partial,
    };
    if (mode === "complete") {
      await expect(adapter.complete(bound, request)).rejects.toThrow();
    } else {
      const received: NeutralStreamEvent[] = [];
      const consume = async (): Promise<void> => {
        for await (const event of adapter.stream(bound, request)) received.push(event);
      };
      await expect(consume()).rejects.toThrow();
      expect(received).toEqual([]);
    }
    expect(bodies).toEqual([]);
    expect(physical).not.toHaveBeenCalled();
    expect(partial).not.toHaveBeenCalled();
  });

  it.each(["complete", "stream"] as const)(
    "%s 已派发后网络失败保留未确认事实与原 observer",
    async (mode) => {
      const { adapter, bodies } = fixture(new Error("fixture transport"));
      const partial = vi.fn();
      const physical = vi.fn();
      const request: ModelRequest = {
        messages: [],
        tools: hosted,
        onPhysicalSend: physical,
        onNativeSearchFailure: partial,
      };
      if (mode === "complete") {
        await expect(adapter.complete(bound, request)).rejects.toThrow();
      } else {
        await expect(
          collectStream(
            adapter.stream(bound, request),
            emitter().value,
            bound.model,
            undefined,
            undefined,
            undefined,
            { wire: "openai-responses", assertCurrent: () => {}, onPartialFailure: partial },
          ),
        ).rejects.toThrow();
      }
      expect(bodies).toHaveLength(1);
      expect(physical).toHaveBeenCalledOnce();
      expect(partial).toHaveBeenCalledOnce();
      expect(partial.mock.calls[0]?.[0].zhipuSearchObservation).toMatchObject({
        state: "unconfirmed",
        responseComplete: false,
        batches: [],
      });
    },
  );

  it("突发来源超出上限仅发轻量省略计数，结束与中断都保留真实计数", async () => {
    const chunks = Array.from({ length: 40 }, (_, i) => ({ web_search: [{ refer: `r${i}` }] }));
    const complete = fixture(
      events([...chunks, { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
    );
    const seen: NeutralStreamEvent[] = [];
    async function* captured(): AsyncGenerator<NeutralStreamEvent> {
      for await (const event of complete.adapter.stream(bound, { messages: [], tools: hosted })) {
        seen.push(event);
        yield event;
      }
    }
    const result = await collectStream(captured(), emitter().value, bound.model);
    expect(result.zhipuSearchObservation?.omittedBatches).toBe(32);
    expect(result.zhipuSearchObservation?.batches).toHaveLength(8);
    expect(seen.filter((event) => event.kind === "zhipu-search-observation")).toHaveLength(10);
    expect(seen.filter((event) => event.kind === "zhipu-search-omitted")).toHaveLength(1);
    const interrupted = fixture(events(chunks, false));
    const partial = vi.fn();
    await expect(
      collectStream(
        interrupted.adapter.stream(bound, { messages: [], tools: hosted }),
        emitter().value,
        bound.model,
        undefined,
        undefined,
        undefined,
        { wire: "openai-responses", assertCurrent: () => {}, onPartialFailure: partial },
      ),
    ).rejects.toThrow();
    expect(partial.mock.calls[0]?.[0].zhipuSearchObservation).toMatchObject({
      omittedBatches: 32,
      responseComplete: false,
    });
  });

  it("Chat 流使用调用方已设置的读取上限", async () => {
    const { adapter } = fixture(
      events([{ choices: [{ delta: { content: "超限" }, finish_reason: "stop" }] }]),
    );
    const partial = vi.fn();
    await expect(
      collectStream(
        adapter.stream(bound, { messages: [], tools: hosted, maxStreamBytes: 8 }),
        emitter().value,
        bound.model,
        undefined,
        undefined,
        undefined,
        { wire: "openai-responses", assertCurrent: () => {}, onPartialFailure: partial },
      ),
    ).rejects.toThrow();
    expect(partial.mock.calls[0]?.[0].zhipuSearchObservation).toMatchObject({
      state: "unconfirmed",
      responseComplete: false,
    });
  });
  it("complete 按字段保留原始来源，缺失与非法明确标记，正文和 wire 不变", async () => {
    const source = {
      refer: "ref_1",
      link: "https://example.invalid/a?x=1&y=2",
      title: "标题 [ref_1]",
      media: "来源",
      publish_date: "2026-11-06",
      content: "中文摘要",
      icon: "https://example.invalid/icon.png",
    };
    const { adapter, bodies } = fixture(completed({ web_search: [source, { refer: 7 }] }));
    const result = await adapter.complete(bound, {
      messages: [{ role: "user", content: "q" }],
      tools: hosted,
    });
    expect(result.text).toBe("原样回答");
    expect(result.searchCalls).toBeUndefined();
    expect(result.zhipuSearchObservation).toMatchObject({
      version: 1,
      state: "observed",
      responseComplete: true,
    });
    const entries = result.zhipuSearchObservation?.batches[0]?.entries;
    expect(entries?.[0]).toEqual({ kind: "source", fields: source, issues: [] });
    expect(entries?.[1]).toMatchObject({
      fields: {},
      issues: expect.arrayContaining([
        { field: "refer", reason: "invalid" },
        { field: "link", reason: "missing" },
      ]),
    });
    expect(zhipuSearchObservationSchema.safeParse(result.zhipuSearchObservation).success).toBe(
      true,
    );
    expect(JSON.stringify(bodies)).not.toContain("zhipuSearchObservation");
    expect(bodies).toHaveLength(1);
  });

  it("未声明智谱托管工具时忽略同名响应；缺字段与空数组保持不同事实", async () => {
    const without = fixture(completed({ web_search: [{ refer: "unexpected" }] }));
    const ignored = await without.adapter.complete(bound, { messages: [], tools: [] });
    expect(ignored.zhipuSearchObservation).toBeUndefined();
    const absent = fixture(completed());
    const missing = await absent.adapter.complete(bound, { messages: [], tools: hosted });
    expect(missing.zhipuSearchObservation).toMatchObject({
      state: "unconfirmed",
      responseComplete: true,
      batches: [],
    });
    const empty = fixture(completed({ web_search: [] }));
    const emptyResult = await empty.adapter.complete(bound, { messages: [], tools: hosted });
    expect(emptyResult.zhipuSearchObservation).toMatchObject({
      state: "observed",
      responseComplete: true,
      batches: [{ kind: "array", entries: [], omittedEntries: 0 }],
    });
    expect(emptyResult.searchCalls).toBeUndefined();
  });

  it("流按帧保留重复和冲突，collectStream 收束观察而不伪造调用或修改正文", async () => {
    const one = { refer: "ref_1", title: "一", link: "https://one.invalid" };
    const two = { refer: "ref_1", title: "二", link: "https://two.invalid" };
    const { adapter } = fixture(
      events([
        { web_search: [one], choices: [{ delta: { content: "回答" } }] },
        { web_search: [one], choices: [{ delta: {} }] },
        { web_search: [two], choices: [{ delta: {}, finish_reason: "stop" }] },
      ]),
    );
    const target = emitter();
    const result = await collectStream(
      adapter.stream(bound, { messages: [], tools: hosted }),
      target.value,
      bound.model,
    );
    expect(result.text).toBe("回答");
    expect(result.zhipuSearchObservation?.batches.map((batch) => batch.entries[0]?.fields)).toEqual(
      [one, one, two],
    );
    expect(result.zhipuSearchObservation?.responseComplete).toBe(true);
    expect(result.searchCalls).toBeUndefined();
    expect(target.sink).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "search/completed" })]),
    );
    expect(zhipuSearchObservationSchema.safeParse(result.zhipuSearchObservation).success).toBe(
      true,
    );
  });

  it("未经声明的流式同名字段不会产生来源观察", async () => {
    const { adapter } = fixture(
      events([
        {
          web_search: [{ refer: "unexpected" }],
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        },
      ]),
    );
    const result = await collectStream(
      adapter.stream(bound, { messages: [], tools: [] }),
      emitter().value,
      bound.model,
    );
    expect(result.text).toBe("ok");
    expect(result.zhipuSearchObservation).toBeUndefined();
  });

  it("complete 与流式的长度截断均保留未完成来源状态", async () => {
    const source = [{ refer: "partial_ref" }];
    const direct = fixture(
      new Response(
        JSON.stringify({
          web_search: source,
          choices: [{ message: { content: "部分" }, finish_reason: "length" }],
        }),
      ),
    );
    const directResult = await direct.adapter.complete(bound, { messages: [], tools: hosted });
    expect(directResult.zhipuSearchObservation).toMatchObject({
      state: "observed",
      responseComplete: false,
    });
    const streamed = fixture(
      events([
        { web_search: source, choices: [{ delta: { content: "部分" }, finish_reason: "length" }] },
      ]),
    );
    const streamResult = await collectStream(
      streamed.adapter.stream(bound, { messages: [], tools: hosted }),
      emitter().value,
      bound.model,
    );
    expect(streamResult.zhipuSearchObservation).toMatchObject({
      state: "observed",
      responseComplete: false,
    });
  });

  it("部分流失败向原 task 回调交付未完成观察，不把未结束的回复算成功", async () => {
    const { adapter } = fixture(
      events(
        [
          {
            web_search: [{ refer: "ref_1", link: "https://one.invalid" }],
            choices: [{ delta: { content: "部分" } }],
          },
        ],
        false,
      ),
    );
    const partial =
      vi.fn<
        (
          value: Pick<
            NeutralResult,
            "text" | "toolCalls" | "searchCalls" | "nativeSearch" | "zhipuSearchObservation"
          >,
        ) => void
      >();
    await expect(
      collectStream(
        adapter.stream(bound, { messages: [], tools: hosted }),
        emitter().value,
        bound.model,
        undefined,
        undefined,
        undefined,
        { wire: "openai-responses", assertCurrent: () => {}, onPartialFailure: partial },
      ),
    ).rejects.toThrow();
    expect(partial).toHaveBeenCalledOnce();
    expect(partial.mock.calls[0]?.[0]).toMatchObject({
      text: "部分",
      zhipuSearchObservation: {
        state: "observed",
        responseComplete: false,
        batches: [{ entries: [{ fields: { refer: "ref_1" } }] }],
      },
    });
  });

  it("complete 解码后失败也保留未完成观察，并保持原异常", async () => {
    const { adapter } = fixture(
      new Response(JSON.stringify({ web_search: [{ refer: "partial" }] }), { status: 200 }),
    );
    const partial = vi.fn();
    await expect(
      adapter.complete(bound, { messages: [], tools: hosted, onNativeSearchFailure: partial }),
    ).rejects.toThrow();
    expect(partial).toHaveBeenCalledOnce();
    expect(partial.mock.calls[0]?.[0].zhipuSearchObservation).toMatchObject({
      state: "observed",
      responseComplete: false,
      batches: [{ entries: [{ fields: { refer: "partial" } }] }],
    });
  });

  it("MCP 输出保护激活时失败回调只获无来源值的未确认占位", async () => {
    const secret = "fixture_mcp_source_value_7265";
    const tracker = new ZhipuSearchObservationTracker();
    tracker.observe([{ refer: "ref_1", content: secret }]);
    async function* stream(): AsyncGenerator<NeutralStreamEvent> {
      yield { kind: "zhipu-search-observation", observation: tracker.snapshot(false) };
      throw new Error("fixture interrupted");
    }
    const partial = vi.fn();
    const guard = new McpOutputGuard([createMcpProjection([secret])]);
    await expect(
      collectStream(
        stream(),
        emitter().value,
        bound.model,
        undefined,
        undefined,
        { guard },
        {
          wire: "openai-responses",
          assertCurrent: () => {},
          onPartialFailure: partial,
        },
      ),
    ).rejects.toThrow();
    expect(partial).toHaveBeenCalledOnce();
    expect(partial.mock.calls[0]?.[0].zhipuSearchObservation).toMatchObject({
      state: "unconfirmed",
      responseComplete: false,
      batches: [],
      omittedBatches: 1,
    });
    expect(JSON.stringify(partial.mock.calls)).not.toContain(secret);
  });

  it("MCP 会话失败保留 system 失败消息的无值来源占位，不写正文或空 assistant", async () => {
    const secret = "fixture_mcp_system_value_7629";
    const tracker = new ZhipuSearchObservationTracker();
    tracker.observe([{ refer: "ref_1", content: secret }]);
    async function* stream(): AsyncGenerator<NeutralStreamEvent> {
      yield { kind: "zhipu-search-observation", observation: tracker.snapshot(false) };
      throw new Error("fixture interrupted");
    }
    const history: NeutralMessage[] = [];
    const guard = new McpOutputGuard([createMcpProjection([secret])]);
    await expect(
      collectStream(stream(), emitter().value, bound.model, history, undefined, { guard }),
    ).rejects.toThrow();
    expect(history).toHaveLength(1);
    expect(history[0]?.role).toBe("system");
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(history[0] && zhipuSearchObservationOf(history[0])).toMatchObject({
      state: "unconfirmed",
      responseComplete: false,
      batches: [],
      omittedBatches: 1,
    });
  });

  it("限制字段、条目和帧数量并清楚标记省略，不做猜测性合并", () => {
    const tracker = new ZhipuSearchObservationTracker();
    tracker.observe([
      { refer: "ref_1", content: "x".repeat(16 * 1024 + 1) },
      ...Array.from({ length: 60 }, () => null),
    ]);
    for (let i = 0; i < 9; i++) tracker.observe([{ refer: `ref_${i}` }]);
    const observation = tracker.snapshot(false);
    expect(observation.batches).toHaveLength(8);
    expect(observation.omittedBatches).toBe(2);
    expect(observation.batches[0]?.omittedEntries).toBe(11);
    expect(observation.batches[0]?.entries[0]?.issues).toContainEqual({
      field: "content",
      reason: "size_limit",
    });
    expect(observation.batches[0]?.entries[1]?.kind).toBe("malformed");
    expect(zhipuSearchObservationSchema.safeParse(observation).success).toBe(true);
    expect(zhipuSearchObservationSchema.safeParse({ ...observation, unexpected: 1 }).success).toBe(
      false,
    );
  });
});
