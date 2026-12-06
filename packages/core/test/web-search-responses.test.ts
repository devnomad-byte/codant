import { capacityAdapter, fixtureCapacity } from "./model-capacity-fixture.js";
/** DDD18 §6.2：openai-responses 适配器的 web_search 声明/流事件/收割/回放（注入 fetch，零网络）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adapterForWire } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";

import type {
  BoundModel,
  HostedSearchCall,
  HostedToolSpec,
  ModelRequest,
  NeutralStreamEvent,
  ToolSpec,
} from "../src/model/types.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in Responses replay fixture");
      failures.push(cause);
      throw cause;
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
const owners = new Set<ModelCapacityReference["owner"]>();
const references = new Set<ModelCapacityReference>();
const runs = new Set<Promise<unknown>>();
const bodies = new Set<ReadableStream<Uint8Array>>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size + references.size + runs.size + bodies.size + external.failures.length).toBe(
    0,
  );
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      owner.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const result of await Promise.allSettled([
    ...runs,
    ...[...owners].map((owner) => owner.drain()),
  ]))
    if (result.status === "rejected") failures.push(result.reason);
  try {
    for (const owner of owners) {
      expect(owner.hasActiveWork).toBe(false);
      expect(owner.snapshot().status).toBe("closed");
    }
    for (const body of bodies) expect(body.locked).toBe(false);
  } catch (cause) {
    failures.push(cause);
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original Responses replay resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  owners.clear();
  references.clear();
  runs.clear();
  bodies.clear();
  vi.unstubAllGlobals();
});

function bound(): BoundModel {
  return {
    alias: "gpt",
    provider: "openai",
    wire: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5.2",
    apiKey: "test-key",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 200_000,
  };
}

const fnTool: ToolSpec = {
  name: "read_file",
  parameters: { type: "object", properties: {}, required: [] },
};

const hostedOpenai: HostedToolSpec = {
  type: "web_search",
  vendor: "openai",
  settings: {
    contextSize: "high",
    allowedDomains: ["docs.a.com"],
    blockedDomains: ["spam.b.com"],
    userLocation: { country: "CN", city: "上海", timezone: "Asia/Shanghai" },
  },
};

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function collect(events: AsyncIterable<NeutralStreamEvent>): Promise<NeutralStreamEvent[]> {
  const out: NeutralStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("W30 工具声明与回放", () => {
  it("hosted/openai → {type:web_search, search_context_size, user_location, filters}；anthropic 条目剥离", async () => {
    let captured: Record<string, unknown> = {};
    const adapter = capacityAdapter("openai-responses", async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ status: "completed", output: [], usage: {} }), {
        status: 200,
      });
    });
    await adapter.complete(bound(), {
      messages: [{ role: "user", content: "q" }],
      tools: [fnTool, hostedOpenai, { type: "web_search", vendor: "anthropic", settings: {} }],
    });
    const tools = captured.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    const hosted = tools[1] as Record<string, unknown>;
    expect(hosted.type).toBe("web_search");
    expect(hosted.search_context_size).toBe("high");
    expect(hosted.user_location).toEqual({
      type: "approximate",
      country: "CN",
      city: "上海",
      timezone: "Asia/Shanghai",
    });
    expect(hosted.filters).toEqual({
      allowed_domains: ["docs.a.com"],
      blocked_domains: ["spam.b.com"],
    });
  });

  it("实际 nativeSearch 同源回放 web_search_call；跨 wire 剥离", async () => {
    async function run(
      model: BoundModel,
      request: ModelRequest,
      payload: unknown,
      endpoint: string,
    ) {
      const reference = fixtureCapacity()(model);
      references.add(reference);
      owners.add(reference.owner);
      let captured: Record<string, unknown> = {},
        hits = 0;
      const adapter = adapterForWire(
        model.wire,
        async (input, init) => {
          expect(String(input)).toBe(endpoint);
          expect(init?.method).toBe("POST");
          hits += 1;
          captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
          const response = Response.json(payload);
          if (response.body !== null) bodies.add(response.body);
          return response;
        },
        (original) => {
          expect(original).toBe(model);
          return reference;
        },
      );
      const pending = adapter.complete(model, request);
      runs.add(pending);
      const result = await pending;
      expect(hits).toBe(1);
      return { result, captured };
    }
    const model = bound();
    const raw = [
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "答", annotations: [] }],
      },
      {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "glm-4.7 发布" },
      },
    ];
    const acquired = await run(
      model,
      {
        messages: [{ role: "user", content: "q" }],
        tools: [hostedOpenai],
      },
      { status: "completed", output: raw, usage: { input_tokens: 1, output_tokens: 1 } },
      "https://api.openai.com/v1/responses",
    );
    const native = acquired.result.nativeSearch;
    expect(native).toMatchObject({
      version: 1,
      wire: "openai-responses",
      replayable: true,
      source: {
        provider: "openai",
        endpoint: "https://api.openai.com/v1/responses",
        model: model.model,
      },
      blocks: raw,
    });
    if (native === undefined) throw new Error("Expected acquired native replay carrier");
    const call: HostedSearchCall = {
      callId: "ws_1",
      wire: "openai-responses",
      status: "completed",
      action: { type: "search", query: "glm-4.7 发布" },
      results: [],
    };
    const replayed = await run(
      model,
      {
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "答",
            searchCalls: [call, { ...call, callId: "srv-1", wire: "anthropic-messages" }],
            nativeSearch: native,
          },
        ],
        tools: [hostedOpenai],
      },
      { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } },
      "https://api.openai.com/v1/responses",
    );
    const input = replayed.captured.input as Record<string, unknown>[];
    const replay = input.find((item) => item.type === "web_search_call") as
      Record<string, unknown> | undefined;
    expect(replay).toMatchObject({
      id: "ws_1",
      status: "completed",
      action: { type: "search", query: "glm-4.7 发布" },
    });
    expect(input.filter((item) => item.type === "web_search_call")).toHaveLength(1);
    expect(input.slice(1)).toEqual(raw);
    const foreign = await run(
      {
        ...model,
        provider: "anthropic",
        wire: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4",
      },
      {
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "答",
            searchCalls: [call],
            nativeSearch: native,
          },
        ],
        tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
      },
      { content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
      "https://api.anthropic.com/v1/messages",
    );
    const messages = foreign.captured.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    expect(messages[1]?.content).toEqual([{ type: "text", text: "答" }]);
    expect(native.blocks).toEqual(raw);
  });
});

describe("W31 流事件与收割", () => {
  it("in_progress/completed → hosted-search start/end；response.completed 收割去重", async () => {
    const adapter = capacityAdapter("openai-responses", async () =>
      sseResponse([
        JSON.stringify({
          type: "response.output_text.delta",
          delta: "正在查",
        }),
        JSON.stringify({
          type: "response.output_item.added",
          output_index: 1,
          item: {
            id: "ws_9",
            type: "web_search_call",
            status: "in_progress",
            action: { type: "search", query: "q" },
          },
        }),
        JSON.stringify({
          type: "response.web_search_call.in_progress",
          item_id: "ws_9",
          output_index: 1,
        }),
        JSON.stringify({
          type: "response.web_search_call.completed",
          item_id: "ws_9",
          output_index: 1,
        }),
        JSON.stringify({
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "ws_9",
            type: "web_search_call",
            status: "completed",
            action: { type: "search", query: "q" },
          },
        }),
        JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 10, output_tokens: 5 },
            output: [
              { type: "message", content: [{ type: "output_text", text: "正在查" }] },
              {
                id: "ws_9",
                type: "web_search_call",
                status: "completed",
                action: { type: "search", query: "q" },
              },
            ],
          },
        }),
      ]),
    );
    const events = await collect(
      adapter.stream(bound(), { messages: [{ role: "user", content: "q" }] }),
    );
    const start = events.find((e) => e.kind === "hosted-search-start");
    expect(start).toMatchObject({ callId: "ws_9", action: { type: "search", query: "q" } });
    const ends = events.filter((e) => e.kind === "hosted-search-end");
    expect(ends).toHaveLength(1); // 去重：completed 事件 + output 兜底同 id 只发一次
    const finish = events.find((e) => e.kind === "finish");
    expect(finish).toMatchObject({ reason: "stop" });
  });

  it("complete() 收割 output 里的 web_search_call（含未知 action 兜底与 failed）", async () => {
    const adapter = capacityAdapter(
      "openai-responses",
      async () =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              { type: "message", content: [{ type: "output_text", text: "答案" }] },
              {
                id: "ws_a",
                type: "web_search_call",
                status: "completed",
                action: { type: "search", query: "a" },
              },
              {
                id: "ws_b",
                type: "web_search_call",
                status: "failed",
                action: { type: "mystery" },
              },
            ],
            usage: {},
          }),
          { status: 200 },
        ),
    );
    const result = await adapter.complete(bound(), { messages: [{ role: "user", content: "q" }] });
    expect(result.text).toBe("答案");
    expect(result.searchCalls).toHaveLength(2);
    const [ok, failed] = result.searchCalls ?? [];
    expect(ok).toMatchObject({
      callId: "ws_a",
      status: "completed",
      action: { query: "a" },
      wire: "openai-responses",
    });
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toContain("failed");
  });
});
