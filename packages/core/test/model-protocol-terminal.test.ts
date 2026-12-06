import { capacityAdapter as adapterForWire, fixtureCapacity } from "./model-capacity-fixture.js";
import { describe, expect, it, vi } from "vitest";

import { assertModelStep } from "../src/ant/model-step.js";
import { adapterForWire as originalAdapterForWire } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelFailure } from "../src/model/types.js";
import type {
  BoundModel,
  NeutralMessage,
  NeutralStreamEvent,
  WireType,
} from "../src/model/types.js";

// Intentional RAM cleanup failures retain their original resources; they are not closed receipts.
const retainedTerminalFailures: {
  owner: ModelCapacityReference["owner"];
  reference: ModelCapacityReference;
  body: ReadableStream<Uint8Array>;
  failure: Error;
  outcome?: Promise<void>;
  aggregate?: AggregateError;
}[] = [];

const wires: WireType[] = ["openai-chat-completions", "anthropic-messages", "openai-responses"];
const request = { messages: [{ role: "user" as const, content: "fixture" }] };
const bound = (wire: WireType): BoundModel => ({
  alias: "fixture",
  provider: "fixture",
  wire,
  baseUrl: "https://fixture.invalid/v1",
  model: "fixture",
  apiKey: "",
  contextWindow: 128_000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
});
const fn = { type: "function_call", call_id: "c1", name: "echo", arguments: "{}" };
const data = (payloads: unknown[]) =>
  payloads
    .map((value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`)
    .join("");
const chatCall = {
  choices: [
    {
      delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "echo", arguments: "{}" } }] },
    },
  ],
};
const toolFrames = (wire: WireType): unknown[] =>
  wire === "openai-chat-completions"
    ? [chatCall, { choices: [{ finish_reason: "tool_calls" }] }, "[DONE]"]
    : wire === "anthropic-messages"
      ? [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "c1", name: "echo", input: {} },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use" } },
          { type: "message_stop" },
        ]
      : [
          { type: "response.output_item.done", item: fn },
          { type: "response.completed", response: { status: "completed", output: [fn] } },
        ];
async function collect(wire: WireType, payloads: unknown[]) {
  const events: NeutralStreamEvent[] = [];
  const adapter = adapterForWire(wire, async () => new Response(data(payloads)));
  for await (const event of adapter.stream(bound(wire), request)) events.push(event);
  return events;
}

const refusalText = "synthetic private refusal detail";
const chatUsage = { prompt_tokens: 7, completion_tokens: 3 };
const responsesUsage = { input_tokens: 7, output_tokens: 3 };
const anthropicUsage = {
  ...responsesUsage,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};
const anthropicRefusalFrames = [
  { type: "message_start", message: { usage: { ...anthropicUsage, output_tokens: 0 } } },
  ...toolFrames("anthropic-messages").slice(0, 2),
  { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 3 } },
];
const responseCall = { type: "response.output_item.done", item: fn };
const chatRefusalCall = { id: "c1", type: "function", function: { name: "echo", arguments: "{}" } };
const providerRefusals = [
  {
    label: "Chat refusal with pending tools",
    wire: "openai-chat-completions",
    response: {
      choices: [
        {
          finish_reason: "tool_calls",
          message: { refusal: refusalText, tool_calls: [chatRefusalCall] },
        },
      ],
      usage: chatUsage,
    },
    stream: [
      chatCall,
      { choices: [{ delta: { refusal: refusalText }, finish_reason: "tool_calls" }] },
      { choices: [], usage: chatUsage },
      "[DONE]",
    ],
  },
  {
    label: "Chat content filtering",
    wire: "openai-chat-completions",
    response: { choices: [{ finish_reason: "content_filter", message: {} }], usage: chatUsage },
    stream: [
      chatCall,
      { choices: [{ finish_reason: "content_filter" }] },
      { choices: [], usage: chatUsage },
      "[DONE]",
    ],
  },
  {
    label: "Anthropic refusal",
    wire: "anthropic-messages",
    response: { stop_reason: "refusal", content: [], usage: anthropicUsage },
    stream: [...anthropicRefusalFrames, { type: "message_stop" }],
  },
  {
    label: "Responses refusal with pending tools",
    wire: "openai-responses",
    response: {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: refusalText }],
        },
        fn,
      ],
      usage: responsesUsage,
    },
    stream: [
      {
        type: "response.refusal.delta",
        item_id: "msg-refusal",
        output_index: 0,
        content_index: 0,
        delta: refusalText,
      },
      responseCall,
      { type: "response.completed", response: { status: "completed", usage: responsesUsage } },
    ],
  },
  {
    label: "Responses content filtering",
    wire: "openai-responses",
    response: {
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      output: [fn],
      usage: responsesUsage,
    },
    stream: [
      responseCall,
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          usage: responsesUsage,
        },
      },
    ],
  },
] as const satisfies readonly {
  label: string;
  wire: WireType;
  response: unknown;
  stream: readonly unknown[];
}[];

describe("DDD05 real protocol terminal facts", () => {
  it.each([
    ["openai-chat-completions", true],
    ["anthropic-messages", true],
    ["openai-chat-completions", false],
    ["anthropic-messages", false],
  ] as const)("%s terminal reason consistency (conflict: %s)", async (wire, conflict) => {
    const framePayloads =
      wire === "openai-chat-completions"
        ? [
            { choices: [{ delta: { content: "OK" }, finish_reason: null }] },
            { choices: [{ finish_reason: conflict ? "length" : "stop" }] },
            { choices: [{ finish_reason: "stop" }] },
            { choices: [], usage: chatUsage },
            "[DONE]",
          ]
        : [
            { type: "message_start", message: { usage: { ...anthropicUsage, output_tokens: 0 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 3 },
            },
            {
              type: "message_delta",
              delta: { stop_reason: conflict ? "stop_sequence" : "end_turn" },
            },
            { type: "message_stop" },
          ];
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data(framePayloads)));
      },
      cancel: cancelled,
    });
    const fetchResponse = vi.fn(async () => new Response(body));
    const model = { ...bound(wire), retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 } };
    const capacity = fixtureCapacity();
    const finished = vi.spyOn(capacity(model).owner, "finish");
    const adapter = originalAdapterForWire(wire, fetchResponse, capacity);
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(model, request)) {
      if (event.kind === "finish") expect(body.locked).toBe(false);
      events.push(event);
    }
    expect(events.filter(({ kind }) => kind === "finish")).toEqual([
      conflict
        ? {
            kind: "finish",
            reason: "error",
            failure: expect.objectContaining({
              code: "INVALID",
              message: "模型流包含互相冲突的结束原因，本轮未完成。",
            }),
          }
        : { kind: "finish", reason: "stop" },
    ]);
    expect(events).toContainEqual({ kind: "text-delta", text: "OK" });
    expect(events.filter(({ kind }) => kind === "tool-call")).toEqual([]);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { input: 7, output: 3 },
      !conflict,
    );
  });

  it.each(providerRefusals)("provider policy: $label in complete responses", async (fixture) => {
    const response = Response.json(fixture.response);
    const fetchResponse = vi.fn(async () => response);
    const adapter = adapterForWire(fixture.wire, fetchResponse);
    await expect(adapter.complete(bound(fixture.wire), request)).rejects.toMatchObject({
      code: "INVALID",
      message: "模型服务拒绝生成或过滤了回复，本轮未完成。",
    });
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(response.bodyUsed).toBe(true);
    expect(response.body?.locked).toBe(false);
  });

  it.each([
    ...providerRefusals,
    {
      label: "Anthropic refusal followed by contradictory tool use",
      wire: "anthropic-messages" as const,
      stream: [
        ...anthropicRefusalFrames,
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ],
    },
  ])("provider policy: $label in streamed responses", async (fixture) => {
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data([...fixture.stream])));
      },
      cancel: cancelled,
    });
    const fetchResponse = vi.fn(async () => new Response(body));
    const model = bound(fixture.wire);
    const capacity = fixtureCapacity();
    const finished = vi.spyOn(capacity(model).owner, "finish");
    const adapter = originalAdapterForWire(fixture.wire, fetchResponse, capacity);
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(model, request)) {
      if (event.kind === "finish") expect(body.locked).toBe(false);
      events.push(event);
    }
    expect(events.filter((event) => event.kind === "finish")).toEqual([
      {
        kind: "finish",
        reason: "error",
        failure: expect.objectContaining({
          code: "INVALID",
          message: "模型服务拒绝生成或过滤了回复，本轮未完成。",
        }),
      },
    ]);
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(refusalText);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { input: 7, output: 3 },
      false,
    );
  });

  it("Chat requests and reads usage after finish_reason before DONE", async () => {
    let body: Record<string, unknown> = {};
    const adapter = adapterForWire("openai-chat-completions", async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        data([
          { choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 7, completion_tokens: 8 } },
          "[DONE]",
        ]),
      );
    });
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(bound("openai-chat-completions"), request))
      events.push(event);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(events).toContainEqual({ kind: "usage", usage: { inputTokens: 7, outputTokens: 8 } });
    expect(events.at(-1)).toEqual({ kind: "finish", reason: "stop" });
  });

  it.each([
    ["missing DONE", [{ choices: [{ finish_reason: "stop" }] }]],
    ["bare DONE", ["[DONE]"]],
    [
      "in-band error",
      [{ error: { code: "invalid_request_error", message: "fixture rejected" } }, "[DONE]"],
    ],
  ] as const)("Chat rejects %s", async (_name, payloads) => {
    const events = await collect("openai-chat-completions", [...payloads]);
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "error" });
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  });

  it.each([
    ["openai-chat-completions", "stop", "Chat"],
    ["anthropic-messages", "end_turn", "Anthropic"],
    ["anthropic-messages", "stop_sequence", "Anthropic"],
  ] as const)(
    "stream rejects %s %s with buffered local tool calls",
    async (wire, reason, label) => {
      const id = "fixture-private-call";
      const name = "fixture_private_tool";
      const input = { text: "fixture-private-input" };
      const frames = toolFrames(wire);
      if (wire === "openai-chat-completions") {
        frames[0] = {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id, function: { name, arguments: JSON.stringify(input) } },
                ],
              },
            },
          ],
        };
        frames[1] = { choices: [{ finish_reason: reason }] };
      } else {
        frames[0] = {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id, name, input },
        };
        frames[2] = { type: "message_delta", delta: { stop_reason: reason } };
      }

      let cancellations = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(data(frames)));
        },
        cancel() {
          cancellations++;
        },
      });
      const events: NeutralStreamEvent[] = [];
      const adapter = adapterForWire(wire, async () => new Response(body));
      for await (const event of adapter.stream(bound(wire), request)) {
        if (event.kind === "finish") expect(body.locked).toBe(false);
        events.push(event);
      }
      expect(cancellations).toBe(1);
      expect(events).toEqual([
        {
          kind: "finish",
          reason: "error",
          failure: expect.objectContaining({
            code: "INVALID",
            message: `${label} 响应的结束原因与工具调用不一致`,
          }),
        },
      ]);
    },
  );

  it("Chat length exhaustion does not publish executable calls", async () => {
    const events = await collect("openai-chat-completions", [
      chatCall,
      { choices: [{ finish_reason: "length" }] },
      "[DONE]",
    ]);
    expect(events.at(-1)).toEqual({ kind: "finish", reason: "length" });
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  });

  it.each([{ error: { message: "fixture rejected" } }, { choices: [] }])(
    "Chat complete rejects invalid success payload %#",
    async (payload) => {
      const adapter = adapterForWire("openai-chat-completions", async () => Response.json(payload));
      await expect(
        adapter.complete(bound("openai-chat-completions"), request),
      ).rejects.toMatchObject({ code: "INVALID" });
    },
  );

  it.each(["max_tokens", "tool_use"])(
    "Anthropic preserves %s and actual empty input",
    async (reason) => {
      const frames = toolFrames("anthropic-messages");
      frames[2] = { type: "message_delta", delta: { stop_reason: reason } };
      const events = await collect("anthropic-messages", frames);
      expect(events.at(-1)).toEqual({
        kind: "finish",
        reason: reason === "max_tokens" ? "length" : "tool_use",
      });
      expect(events.filter((event) => event.kind === "tool-call")).toEqual(
        reason === "max_tokens"
          ? []
          : [{ kind: "tool-call", call: { callId: "c1", name: "echo", arguments: "{}" } }],
      );
    },
  );

  it("Anthropic complete preserves context-window exhaustion without completing the model step", async () => {
    const response = Response.json({
      content: [
        { type: "text", text: "Partial reply" },
        { type: "tool_use", id: "c1", name: "echo", input: {} },
      ],
      stop_reason: "model_context_window_exceeded",
      usage: { input_tokens: 13, output_tokens: 5 },
    });
    let fetches = 0;
    const adapter = adapterForWire("anthropic-messages", async () => {
      fetches++;
      return response;
    });
    const result = await adapter.complete(bound("anthropic-messages"), request);
    expect(result).toMatchObject({
      text: "Partial reply",
      toolCalls: [],
      finishReason: "length",
      usage: { inputTokens: 13, outputTokens: 5 },
    });
    expect(response.bodyUsed).toBe(true);
    expect(response.body?.locked).toBe(false);
    expect(fetches).toBe(1);
    const history: NeutralMessage[] = [];
    const message = "模型回复因输出额度或上下文窗口耗尽而截断。请缩小问题或减少上下文后重试。";
    expect(() => assertModelStep(result, history)).toThrow(message);
    expect(history).toEqual([
      { role: "assistant", content: "Partial reply" },
      { role: "system", content: `本轮未完成：${message}` },
    ]);
  });

  it.each([
    ["partial", '{"query":'],
    ["empty", ""],
  ])(
    "Anthropic stream preserves context-window exhaustion with %s replacement input",
    async (_name, replacement) => {
      const frames = [
        { type: "message_start", message: { usage: { input_tokens: 13, output_tokens: 0 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "server_tool_use",
            id: "search-1",
            name: "web_search",
            input: { query: "fixture" },
          },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "web_search_tool_result", tool_use_id: "search-1", content: [] },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "text", text: "Partial reply" },
        },
        { type: "content_block_stop", index: 2 },
        {
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "c1", name: "echo", input: {} },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '{"text":' },
        },
        { type: "content_block_stop", index: 3 },
        {
          type: "content_block_start",
          index: 4,
          content_block: {
            type: "server_tool_use",
            id: "search-2",
            name: "web_search",
            input: { query: "unconfirmed initial query" },
          },
        },
        {
          type: "content_block_delta",
          index: 4,
          delta: { type: "input_json_delta", partial_json: replacement },
        },
        { type: "content_block_stop", index: 4 },
        {
          type: "message_delta",
          delta: { stop_reason: "model_context_window_exceeded" },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ];
      let cancellations = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(data(frames)));
        },
        cancel() {
          cancellations++;
        },
      });
      let fetches = 0;
      const adapter = adapterForWire("anthropic-messages", async () => {
        fetches++;
        return new Response(body);
      });
      const events: NeutralStreamEvent[] = [];
      for await (const event of adapter.stream(bound("anthropic-messages"), {
        ...request,
        tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
      })) {
        if (event.kind === "finish") expect(body.locked).toBe(false);
        events.push(event);
      }
      expect(fetches).toBe(1);
      expect(cancellations).toBe(1);
      expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
      expect(events.filter((event) => event.kind === "finish")).toEqual([
        { kind: "finish", reason: "length" },
      ]);
      expect(events).toContainEqual({ kind: "text-delta", text: "Partial reply" });
      expect(events).toContainEqual({
        kind: "usage",
        usage: { inputTokens: 13, outputTokens: 0 },
      });
      expect(events).toContainEqual({ kind: "usage", usage: { outputTokens: 5 } });
      expect(events.find((event) => event.kind === "native-search")).toMatchObject({
        payload: { replayable: false, stopReason: "model_context_window_exceeded" },
      });
      expect(events.filter((event) => event.kind === "hosted-search-end")).toMatchObject([
        { call: { callId: "search-1", status: "completed" } },
        { call: { callId: "search-2", status: "in_progress", action: { type: "unknown" } } },
      ]);
    },
  );

  it.each(["response.failed", "response.incomplete", "error"])(
    "Responses handles %s without publishing pending calls",
    async (type) => {
      const events = await collect("openai-responses", [
        { type: "response.output_item.done", item: fn },
        {
          type,
          error: { message: "fixture error" },
          response: {
            status: type === "response.incomplete" ? "incomplete" : "failed",
            incomplete_details: { reason: "max_output_tokens" },
            usage: { output_tokens: 9 },
            ...(type === "response.incomplete" ? {} : { error: { message: "fixture error" } }),
          },
        },
      ]);
      expect(events.at(-1)).toMatchObject({
        kind: "finish",
        reason: type === "response.incomplete" ? "length" : "error",
      });
      expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
      if (type !== "error")
        expect(events).toContainEqual({ kind: "usage", usage: { outputTokens: 9 } });
    },
  );

  it.each([true, false])(
    "Responses harvests terminal calls once, item.done=%s",
    async (withItem) => {
      const events = await collect("openai-responses", [
        ...(withItem ? [{ type: "response.output_item.done", item: fn }] : []),
        { type: "response.completed", response: { status: "completed", output: [fn] } },
      ]);
      expect(events.filter((event) => event.kind === "tool-call")).toHaveLength(1);
      expect(events.at(-1)).toEqual({ kind: "finish", reason: "tool_use" });
    },
  );

  it.each([
    { label: "missing", output: [] },
    { label: "changed", output: [{ ...fn, arguments: '{"value":2}' }] },
    {
      label: "changed repeated final item",
      repeated: { ...fn, arguments: '{"value":2}' },
      output: [fn],
    },
    { label: "duplicate terminal ID", output: [fn, fn] },
  ])("Responses rejects a contradictory function batch ($label)", async ({ repeated, output }) => {
    const frames = [
      responseCall,
      ...(repeated ? [{ type: "response.output_item.done", item: repeated }] : []),
      {
        type: "response.completed",
        response: { status: "completed", output, usage: responsesUsage },
      },
    ];
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data(frames)));
      },
      cancel: cancelled,
    });
    const fetchResponse = vi.fn(async () => new Response(body));
    const model = bound("openai-responses");
    const capacity = fixtureCapacity();
    const finished = vi.spyOn(capacity(model).owner, "finish");
    const adapter = originalAdapterForWire(model.wire, fetchResponse, capacity);
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(model, request)) {
      if (event.kind === "finish") expect(body.locked).toBe(false);
      events.push(event);
    }
    expect(events.filter(({ kind }) => kind === "tool-call")).toEqual([]);
    expect(events.filter(({ kind }) => kind === "finish")).toEqual([
      {
        kind: "finish",
        reason: "error",
        failure: expect.objectContaining({
          code: "INVALID",
          message: expect.stringContaining("工具调用终态不一致"),
        }),
      },
    ]);
    expect(events).toContainEqual({ kind: "usage", usage: { inputTokens: 7, outputTokens: 3 } });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { input: 7, output: 3 },
      false,
    );
  });

  it.each([
    { label: "omitted output", output: undefined },
    { label: "JSON-equivalent", output: [{ ...fn, arguments: '{ "b": 2, "a": 1 }' }] },
  ])("Responses keeps a finalized call with $label", async ({ output }) => {
    const original = { ...fn, arguments: '{"a":1,"b":2}' };
    const events = await collect("openai-responses", [
      { type: "response.output_item.done", item: original },
      { type: "response.completed", response: { status: "completed", output } },
    ]);
    expect(events.filter(({ kind }) => kind === "tool-call")).toEqual([
      {
        kind: "tool-call",
        call: {
          callId: "c1",
          name: "echo",
          arguments: output?.[0]?.arguments ?? original.arguments,
        },
      },
    ]);
    expect(events.at(-1)).toEqual({ kind: "finish", reason: "tool_use" });
  });

  it.each([undefined, "cancelled", "queued", "in_progress"])(
    "Responses complete rejects nonterminal status %s",
    async (status) => {
      const adapter = adapterForWire("openai-responses", async () =>
        Response.json({ status, output: [fn] }),
      );
      await expect(adapter.complete(bound("openai-responses"), request)).rejects.toMatchObject({
        code: "INVALID",
      });
    },
  );

  it("Responses complete returns length without partial tools", async () => {
    const adapter = adapterForWire("openai-responses", async () =>
      Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [fn],
      }),
    );
    expect(await adapter.complete(bound("openai-responses"), request)).toMatchObject({
      finishReason: "length",
      toolCalls: [],
    });
  });

  it.each(wires)("%s publishes no tool before failed terminal cleanup", async (wire) => {
    const failure = new Error("genuine cleanup failure");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data(toolFrames(wire))));
      },
      cancel() {
        throw failure;
      },
    });
    const calls: NeutralStreamEvent[] = [];
    const outcome = (async () => {
      for await (const event of adapterForWire(wire, async () => new Response(body)).stream(
        bound(wire),
        request,
      ))
        if (event.kind === "tool-call") calls.push(event);
    })();
    await expect(outcome).rejects.toBe(failure);
    expect(calls).toEqual([]);
    expect(body.locked).toBe(false);
  });

  it("standard multiline SSE data is one event", async () => {
    const adapter = adapterForWire(
      "openai-responses",
      async () =>
        new Response(
          'data: {"type":"response.completed",\r\ndata: "response":{"status":"completed"}}\r\n\r\n',
        ),
    );
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(bound("openai-responses"), request))
      events.push(event);
    expect(events.at(-1)).toEqual({ kind: "finish", reason: "stop" });
  });

  it.each([
    [
      "openai-chat-completions",
      [
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, id: "c1", function: { arguments: "{}" } }] } },
          ],
        },
        { choices: [{ finish_reason: "tool_calls" }] },
        "[DONE]",
      ],
    ],
    [
      "anthropic-messages",
      [
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "c1", name: "echo" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" } },
        { type: "message_stop" },
      ],
    ],
    [
      "openai-responses",
      [
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [{ type: "function_call", call_id: "c1", name: "echo" }],
          },
        },
      ],
    ],
  ] as const)("%s rejects malformed function calls", async (wire, payloads) => {
    const events = await collect(wire, [...payloads]);
    expect(events.at(-1)).toMatchObject({
      kind: "finish",
      reason: "error",
      failure: { code: "INVALID" },
    });
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  });

  it.each(["openai-chat-completions", "anthropic-messages"] as const)(
    "%s rejects missing wire tool IDs in stream and complete",
    async (wire) => {
      const frames = toolFrames(wire);
      frames[0] =
        wire === "openai-chat-completions"
          ? {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { name: "echo", arguments: "{}" } }],
                  },
                },
              ],
            }
          : {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", name: "echo", input: {} },
            };
      const events = await collect(wire, frames);
      expect(events.at(-1)).toMatchObject({
        kind: "finish",
        reason: "error",
        failure: { code: "INVALID" },
      });
      expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
      const payload =
        wire === "openai-chat-completions"
          ? {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: { tool_calls: [{ function: { name: "echo", arguments: "{}" } }] },
                },
              ],
            }
          : { stop_reason: "tool_use", content: [{ type: "tool_use", name: "echo", input: {} }] };
      await expect(
        adapterForWire(wire, async () => Response.json(payload)).complete(bound(wire), request),
      ).rejects.toMatchObject({ code: "INVALID" });
    },
  );

  it.each(["openai-chat-completions", "openai-responses"] as const)(
    "%s rejects corrupted model JSON before terminal",
    async (wire) => {
      const frames =
        wire === "openai-chat-completions"
          ? [
              { choices: [{ delta: { content: "OK" } }] },
              "{bad json",
              { choices: [{ finish_reason: "stop" }] },
              "[DONE]",
            ]
          : [
              { type: "response.output_text.delta", delta: "OK" },
              "{bad json",
              { type: "response.completed", response: { status: "completed" } },
            ];
      expect((await collect(wire, frames)).at(-1)).toMatchObject({
        kind: "finish",
        reason: "error",
        failure: { code: "INVALID" },
      });
    },
  );

  it.each(wires)(
    "%s stops terminal publication when consumer aborts after first tool",
    async (wire) => {
      const frames = toolFrames(wire);
      if (wire === "openai-chat-completions")
        frames[0] = {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "c1", function: { name: "echo", arguments: "{}" } },
                  { index: 1, id: "c2", function: { name: "echo", arguments: "{}" } },
                ],
              },
            },
          ],
        };
      else if (wire === "anthropic-messages")
        frames.splice(
          2,
          0,
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "c2", name: "echo", input: {} },
          },
          { type: "content_block_stop", index: 1 },
        );
      else
        frames[1] = {
          type: "response.completed",
          response: { status: "completed", output: [fn, { ...fn, call_id: "c2" }] },
        };
      const controller = new AbortController(),
        reason = new Error("caller cancelled terminal publication");
      const iterator = adapterForWire(wire, async () => new Response(data(frames)))
        .stream(bound(wire), { ...request, signal: controller.signal })
        [Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ kind: "tool-call" });
      controller.abort(reason);
      await expect(iterator.next()).rejects.toBe(reason);
    },
  );

  it("Responses stops terminal publication when consumer aborts after usage", async () => {
    const wire = "openai-responses",
      controller = new AbortController(),
      reason = new Error("caller cancelled after usage");
    const iterator = adapterForWire(
      wire,
      async () =>
        new Response(
          data([
            {
              type: "response.completed",
              response: { status: "completed", usage: { output_tokens: 1 }, output: [fn] },
            },
          ]),
        ),
    )
      .stream(bound(wire), { ...request, signal: controller.signal })
      [Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: "usage" });
    controller.abort(reason);
    await expect(iterator.next()).rejects.toBe(reason);
  });

  it.each(["anthropic-messages", "openai-responses"] as const)(
    "%s preserves provider failure together with cleanup failure",
    async (wire) => {
      const failure = new Error("genuine terminal cleanup failure");
      const payload =
        wire === "anthropic-messages"
          ? { type: "error", error: { message: "provider rejected" } }
          : {
              type: "response.failed",
              response: { status: "failed", error: { message: "provider rejected" } },
            };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(data([payload])));
        },
        cancel() {
          throw failure;
        },
      });
      const model = bound(wire),
        reference = fixtureCapacity()(model);
      const retained: (typeof retainedTerminalFailures)[number] = {
        owner: reference.owner,
        reference,
        body,
        failure,
      };
      retainedTerminalFailures.push(retained);
      const calls: NeutralStreamEvent[] = [];
      try {
        const adapter = originalAdapterForWire(
          wire,
          async () => new Response(body),
          (original) => {
            expect(original).toBe(model);
            return reference;
          },
        );
        retained.outcome = (async () => {
          for await (const event of adapter.stream(model, request))
            if (event.kind === "tool-call") calls.push(event);
        })();
        let observed: unknown;
        try {
          await retained.outcome;
        } catch (cause) {
          observed = cause;
        }
        if (observed instanceof AggregateError) retained.aggregate = observed;
        expect(retained.aggregate).toBeInstanceOf(AggregateError);
        expect(retained.aggregate?.errors).toHaveLength(2);
        const classified: unknown = retained.aggregate?.errors[0];
        expect(classified).toBeInstanceOf(ModelFailure);
        expect(
          classified instanceof ModelFailure
            ? {
                code: classified.code,
                message: classified.message,
                status: classified.status,
                reason: classified.reason,
                requestId: classified.requestId,
                retryAfterMs: classified.retryAfterMs,
                retryAfterUnbounded: classified.retryAfterUnbounded,
              }
            : undefined,
        ).toEqual({
          code: wire === "anthropic-messages" ? "INVALID" : "SERVER",
          message: wire === "anthropic-messages" ? "模型请求或响应无效" : "模型服务端错误",
          status: undefined,
          reason: undefined,
          requestId: undefined,
          retryAfterMs: undefined,
          retryAfterUnbounded: undefined,
        });
        expect(retained.aggregate?.errors[1]).toBe(failure);
        expect(calls).toEqual([]);
        expect(body.locked).toBe(false);
      } finally {
        // Stop admission only: cancel failed, so the sent attempt/body must stay owned.
        retained.owner.close();
      }
      expect(retained.owner.hasActiveWork).toBe(true);
      expect(retained.owner.snapshot().status).toBe("closing");
      expect(retained.owner.snapshot().requests).toHaveLength(1);
      expect(retained.owner.snapshot().bodies.count).toBe(1);
    },
  );
});
