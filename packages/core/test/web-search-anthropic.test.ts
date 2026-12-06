import { capacityAdapter, fixtureCapacity } from "./model-capacity-fixture.js";
/** DDD18 §15：Anthropic搜索契约夹具维护；本轮只执行独立新增的限定回放。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adapterForWire } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import type {
  BoundModel,
  HostedSearchCall,
  HostedToolSpec,
  NativeSearchPayload,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolSpec,
} from "../src/model/types.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in Anthropic replay fixture");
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
interface OriginalReplayCall {
  owner: ModelCapacityReference["owner"];
  reference: ModelCapacityReference;
  outcome?: Promise<NeutralResult>;
  body?: string;
  response?: Response;
  cause?: unknown;
}
const originals = new Set<OriginalReplayCall>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(originals.size).toBe(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  expect(originals.size).toBe(0);
  if (external.failures.length > 0) {
    retained = new AggregateError(external.failures, "Original replay IO failures retained", {
      cause: external.failures[0],
    });
    throw retained;
  }
  vi.unstubAllGlobals();
});

function bound(): BoundModel {
  return {
    alias: "cl",
    provider: "anthropic",
    wire: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4",
    apiKey: "test-key",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 200_000,
  };
}

const fnTool: ToolSpec = {
  name: "read_file",
  parameters: { type: "object", properties: {}, required: [] },
};

function sse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`${frame}\n\n`));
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

describe("W40 工具声明", () => {
  it("hosted/anthropic → web_search_20250305（max_uses/allowed/user_location）", async () => {
    let captured: Record<string, unknown> = {};
    const adapter = capacityAdapter("anthropic-messages", async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ content: [], usage: {}, stop_reason: "end_turn" }), {
        status: 200,
      });
    });
    const hosted: HostedToolSpec = {
      type: "web_search",
      vendor: "anthropic",
      settings: {
        maxUses: 6,
        allowedDomains: ["a.com"],
        userLocation: { country: "CN" },
      },
    };
    await adapter.complete(bound(), {
      messages: [{ role: "user", content: "q" }],
      tools: [fnTool, hosted, { type: "web_search", vendor: "openai", settings: {} }],
    });
    const tools = captured.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    expect(tools[1]).toEqual({
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 6,
      allowed_domains: ["a.com"],
      user_location: { type: "approximate", country: "CN" },
    });
  });

  it("无 allowed 时完整使用 blocked", async () => {
    let captured: Record<string, unknown> = {};
    const adapter = capacityAdapter("anthropic-messages", async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ content: [], usage: {}, stop_reason: "end_turn" }), {
        status: 200,
      });
    });
    await adapter.complete(bound(), {
      messages: [{ role: "user", content: "q" }],
      tools: [{ type: "web_search", vendor: "anthropic", settings: { blockedDomains: ["b.com"] } }],
    });
    const tools = captured.tools as Record<string, unknown>[];
    expect(tools[0]).toMatchObject({ blocked_domains: ["b.com"] });
  });
});

describe("W41 回放与收割", () => {
  it("实际 nativeSearch 同源成对回放；跨 wire 仅保留普通文本", async () => {
    const captured: Record<string, unknown>[] = [];
    const model = bound();
    const foreign: BoundModel = {
      ...model,
      alias: "gpt",
      provider: "openai",
      wire: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.2",
    };
    const hosted: HostedToolSpec = { type: "web_search", vendor: "anthropic", settings: {} };
    const foreignTool: HostedToolSpec = { type: "web_search", vendor: "openai", settings: {} };
    const raw = [
      { type: "text", text: "答" },
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "codant" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_1",
        content: [
          {
            type: "web_search_result",
            url: "https://a.com",
            title: "A",
            page_age: "2026-09-01",
            encrypted_content: "enc-1",
          },
        ],
      },
    ];
    const call: HostedSearchCall = {
      callId: "srvtoolu_1",
      wire: "anthropic-messages",
      status: "completed",
      action: { type: "search", query: "codant" },
      results: [
        { url: "https://a.com", title: "A", pageAge: "2026-09-01", encryptedContent: "enc-1" },
      ],
    };
    let carrier: NativeSearchPayload | undefined;
    for (const step of [0, 1, 2]) {
      const originalModel = step === 2 ? foreign : model;
      const endpoint =
        step === 2
          ? "https://api.openai.com/v1/responses"
          : "https://api.anthropic.com/v1/messages";
      const reference = fixtureCapacity()(originalModel);
      const original: OriginalReplayCall = {
        owner: reference.owner,
        reference,
      };
      originals.add(original);
      let failed = false;
      try {
        const messages: NeutralMessage[] = [{ role: "user", content: "q" }];
        if (step !== 0) {
          if (carrier === undefined) throw new Error("Original native carrier was not acquired");
          messages.push({
            role: "assistant",
            content: "答",
            searchCalls: [call, { ...call, callId: "ws_x", wire: "openai-responses" }],
            nativeSearch: carrier,
          });
        }
        const adapter = adapterForWire(
          originalModel.wire,
          async (input, init) => {
            if (String(input) !== endpoint || init?.method !== "POST") return external.deny();
            original.body = String(init.body);
            captured.push(JSON.parse(original.body) as Record<string, unknown>);
            original.response = Response.json(
              step === 2
                ? { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } }
                : {
                    content: step === 0 ? raw : [{ type: "text", text: "ok" }],
                    usage: { input_tokens: 1, output_tokens: 1 },
                    stop_reason: "end_turn",
                  },
            );
            return Promise.resolve(original.response);
          },
          (actual) => {
            expect(actual).toBe(originalModel);
            return reference;
          },
        );
        original.outcome = adapter.complete(originalModel, {
          messages,
          tools: [step === 2 ? foreignTool : hosted],
        });
        const result = await original.outcome;
        expect(result.finishReason).toBe("stop");
        expect(captured).toHaveLength(step + 1);
        if (step === 0) {
          carrier = result.nativeSearch;
          expect(carrier).toMatchObject({
            version: 1,
            wire: "anthropic-messages",
            replayable: true,
            blocks: raw,
            source: { provider: model.provider, endpoint, model: model.model },
          });
        }
      } catch (cause) {
        failed = true;
        original.cause = cause;
      } finally {
        try {
          original.owner.close();
          await original.owner.drain();
          expect(original.owner.hasActiveWork).toBe(false);
          expect(original.owner.snapshot().status).toBe("closed");
          if (original.response !== undefined) {
            expect(original.response.bodyUsed).toBe(true);
            expect(original.response.body?.locked).toBe(false);
          }
          originals.delete(original);
        } catch (cause) {
          retained = new AggregateError(
            failed ? [original.cause, cause] : [cause],
            "Original replay owner retained",
            {
              cause: failed ? original.cause : cause,
            },
          );
        }
      }
      if (retained !== undefined) throw retained;
      if (failed) throw original.cause;
    }
    const messages = captured[1]?.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    const blocks = messages[1]?.content ?? [];
    expect(blocks).toHaveLength(3); // text + server_tool_use + web_search_tool_result（跨 wire 剥离）
    expect(blocks).toEqual(raw);
    expect(blocks[1]).toEqual({
      type: "server_tool_use",
      id: "srvtoolu_1",
      name: "web_search",
      input: { query: "codant" },
    });
    expect(blocks[2]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: [
        {
          type: "web_search_result",
          url: "https://a.com",
          title: "A",
          page_age: "2026-09-01",
          encrypted_content: "enc-1",
        },
      ],
    });
    expect(captured[2]?.input).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: "答" },
    ]);
  });

  it("complete() 收割 server_tool_use+web_search_tool_result（encryptedContent 保留）", async () => {
    const adapter = capacityAdapter(
      "anthropic-messages",
      async () =>
        new Response(
          JSON.stringify({
            content: [
              { type: "text", text: "答" },
              {
                type: "server_tool_use",
                id: "srvtoolu_2",
                name: "web_search",
                input: { query: "q2" },
              },
              {
                type: "web_search_tool_result",
                tool_use_id: "srvtoolu_2",
                content: [
                  {
                    type: "web_search_result",
                    url: "https://x.com",
                    title: "X",
                    encrypted_content: "enc-2",
                  },
                ],
              },
            ],
            usage: {},
            stop_reason: "end_turn",
          }),
          { status: 200 },
        ),
    );
    const result = await adapter.complete(bound(), { messages: [{ role: "user", content: "q" }] });
    expect(result.searchCalls).toHaveLength(1);
    expect(result.searchCalls?.[0]).toMatchObject({
      callId: "srvtoolu_2",
      status: "completed",
      action: { type: "search", query: "q2" },
    });
    expect(result.searchCalls?.[0]?.results?.[0]?.encryptedContent).toBe("enc-2");
  });
});

describe("W42 流式配对", () => {
  it("server_tool_use(input_json_delta) + web_search_tool_result(content) → start/end 事件对", async () => {
    const adapter = capacityAdapter("anthropic-messages", async () =>
      sse([
        "event: message_start\ndata: " +
          JSON.stringify({
            type: "message_start",
            message: { usage: { input_tokens: 1, output_tokens: 0 } },
          }),
        "event: content_block_start\ndata: " +
          JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "server_tool_use", id: "srvtoolu_3", name: "web_search" },
          }),
        "event: content_block_delta\ndata: " +
          JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"que' },
          }),
        "event: content_block_delta\ndata: " +
          JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: 'ry":"kimi k3"}' },
          }),
        "event: content_block_stop\ndata: " +
          JSON.stringify({ type: "content_block_stop", index: 0 }),
        "event: content_block_start\ndata: " +
          JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "web_search_tool_result",
              tool_use_id: "srvtoolu_3",
              content: [
                {
                  type: "web_search_result",
                  url: "https://k.com",
                  title: "K",
                  page_age: "2026-08-01",
                },
              ],
            },
          }),
        "event: content_block_stop\ndata: " +
          JSON.stringify({ type: "content_block_stop", index: 1 }),
        "event: message_delta\ndata: " +
          JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        "event: message_stop\ndata: " + JSON.stringify({ type: "message_stop" }),
      ]),
    );
    const events = await collect(
      adapter.stream(bound(), { messages: [{ role: "user", content: "q" }] }),
    );
    const start = events.find((e) => e.kind === "hosted-search-start");
    expect(start).toMatchObject({
      callId: "srvtoolu_3",
      action: { type: "search", query: "kimi k3" },
    });
    const end = events.find((e) => e.kind === "hosted-search-end");
    if (end?.kind !== "hosted-search-end") throw new Error("expect end");
    expect(end.call.status).toBe("completed");
    expect(end.call.results?.[0]).toMatchObject({ url: "https://k.com", pageAge: "2026-08-01" });
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "stop" });
  });

  it("错误单对象（HTTP 200 内）→ failed、未知数量与固定错误提示", async () => {
    const adapter = capacityAdapter("anthropic-messages", async () =>
      sse([
        "event: content_block_start\ndata: " +
          JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "server_tool_use", id: "srvtoolu_4", name: "web_search" },
          }),
        "event: content_block_delta\ndata: " +
          JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"query":"x"}' },
          }),
        "event: content_block_stop\ndata: " +
          JSON.stringify({ type: "content_block_stop", index: 0 }),
        "event: content_block_start\ndata: " +
          JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "web_search_tool_result",
              tool_use_id: "srvtoolu_4",
              content: { type: "web_search_tool_result_error", error_code: "too_many_requests" },
            },
          }),
        "event: content_block_stop\ndata: " +
          JSON.stringify({ type: "content_block_stop", index: 1 }),
        "event: message_delta\ndata: " +
          JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        "event: message_stop\ndata: " + JSON.stringify({ type: "message_stop" }),
      ]),
    );
    const events = await collect(
      adapter.stream(bound(), { messages: [{ role: "user", content: "q" }] }),
    );
    const end = events.find((e) => e.kind === "hosted-search-end");
    if (end?.kind !== "hosted-search-end") throw new Error("expect end");
    expect(end.call.status).toBe("failed");
    expect(end.call.error).toContain("限流");
    expect(end.call.results).toBeUndefined();
  });
});
