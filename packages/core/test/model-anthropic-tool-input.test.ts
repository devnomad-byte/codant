import { expect, it, vi } from "vitest";

import type { BoundModel, NeutralMessage, NeutralStreamEvent } from "../src/model/types.js";
import { isPrivateToolMarker } from "../src/model/tool-continuation.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "anthropic-messages",
  model: "fixture",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 128_000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const errorMessage = "Anthropic 工具参数格式无效或数值超出安全范围；未继续发送或执行该工具。";

function history(argument: string): NeutralMessage[] {
  return [
    { role: "user", content: "continue" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { callId: "first", name: "echo", arguments: '{"text":"ok"}' },
        { callId: "second", name: "echo", arguments: argument },
      ],
    },
    { role: "tool", toolCallId: "first", name: "echo", content: "ok" },
    { role: "tool", toolCallId: "second", name: "echo", content: "done" },
  ];
}

it.each([
  "{PRIVATE_SENTINEL",
  "null",
  "[]",
  "false",
  '"PRIVATE_SENTINEL"',
  '{"nested":[1e400]}',
  '{"nested":[9007199254740993]}',
  '{"nested":[0.1234567890123456789]}',
])("does not send malformed or non-object history parameters: %s", async (argument) => {
  const fetch = vi.fn(async () => {
    throw new Error("unexpected network");
  });
  const adapter = capacityAdapter("anthropic-messages", fetch);
  const messages = history(argument);
  const before = JSON.stringify(messages);
  await expect(adapter.complete(bound, { messages })).rejects.toMatchObject({
    code: "INVALID",
    message: errorMessage,
  });
  await expect(async () => {
    for await (const _event of adapter.stream(bound, { messages })) {
      void _event;
      throw new Error("unexpected stream event");
    }
  }).rejects.toMatchObject({ code: "INVALID", message: errorMessage });
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(messages)).toBe(before);
});

it.each(["1e400", "9007199254740993", "0.1234567890123456789"])(
  "rejects a complete response before unsafe numbers are serialized",
  async (number) => {
    const adapter = capacityAdapter(
      "anthropic-messages",
      async () =>
        new Response(
          `{"model":"fixture","stop_reason":"tool_use","content":[{"type":"tool_use","id":"first","name":"echo","input":{"nested":[${number}]}}]}`,
          { headers: { "content-type": "application/json" } },
        ),
    );
    await expect(
      adapter.complete(bound, { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "INVALID", message: errorMessage });
  },
);

it("retains completed hosted search facts while refusing a lossy native tool input", async () => {
  const partials: {
    nativeSearch?: { blocks: readonly Record<string, unknown>[]; replayable: boolean };
    searchCalls?: readonly unknown[];
  }[] = [];
  const adapter = capacityAdapter(
    "anthropic-messages",
    async () =>
      new Response(
        '{"model":"fixture","stop_reason":"end_turn","content":[' +
          '{"type":"server_tool_use","id":"search-1","name":"web_search","input":{"query":"known","n":0.1234567890123456789}},' +
          '{"type":"web_search_tool_result","tool_use_id":"search-1","content":[]}]}',
        { headers: { "content-type": "application/json" } },
      ),
  );
  await expect(
    adapter.complete(bound, {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
      onNativeSearchFailure: (partial) => partials.push(partial),
    }),
  ).rejects.toMatchObject({ code: "INVALID" });
  expect(partials).toHaveLength(1);
  expect(partials[0]?.searchCalls).toMatchObject([
    { callId: "search-1", status: "completed", action: { type: "search", query: "known" } },
  ]);
  expect(JSON.stringify(partials[0]?.nativeSearch)).not.toContain("0.123456789012345");
  expect(partials[0]?.nativeSearch?.replayable).toBe(false);
});

it("never persists a rounded non-object hosted input as an original native block", async () => {
  const partials: { nativeSearch?: { replayable: boolean } }[] = [];
  const adapter = capacityAdapter(
    "anthropic-messages",
    async () =>
      new Response(
        '{"stop_reason":"pause_turn","content":[{"type":"server_tool_use","id":"search-1","name":"web_search","input":0.10000000000000001}]}',
      ),
  );
  await expect(
    adapter.complete(bound, {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
      onNativeSearchFailure: (partial) => partials.push(partial),
    }),
  ).rejects.toMatchObject({ code: "INVALID" });
  expect(partials).toHaveLength(1);
  expect(partials[0]?.nativeSearch?.replayable).toBe(false);
  expect(isPrivateToolMarker(partials[0]?.nativeSearch)).toBe(true);
  expect(JSON.stringify(partials)).not.toContain("0.10000000000000001");
});

it("matches Anthropic tool input spans to last-wins escaped keys and ignores unrelated numbers", async () => {
  const response = (last: string): Response =>
    new Response(
      ' {"content":[{"type":"text","text":"discarded"}],"\\u0063ontent":[' +
        '{"type":"tool_use","id":"first","name":"echo",' +
        '"input":{"n":0.1234567890123456789},"\\u0069nput":{"n":' +
        last +
        "}}]," +
        '"ignored":0.1234567890123456789,"stop_reason":"tool_use"} ',
      { headers: { "content-type": "application/json" } },
    );
  const messages: NeutralMessage[] = [{ role: "user", content: "hi" }];
  const safe = capacityAdapter("anthropic-messages", async () => response("0.1"));
  expect((await safe.complete(bound, { messages })).toolCalls).toMatchObject([
    { callId: "first", arguments: '{"n":0.1}' },
  ]);
  const lossy = capacityAdapter("anthropic-messages", async () =>
    response("0.1234567890123456789"),
  );
  await expect(lossy.complete(bound, { messages })).rejects.toMatchObject({ code: "INVALID" });
});

it("sends exact valid object and empty object history without changing it", async () => {
  const bodies: { messages: { role: string; content: unknown }[] }[] = [];
  const adapter = capacityAdapter("anthropic-messages", async (_url, init) => {
    bodies.push(
      JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] },
    );
    return Response.json({
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
    });
  });
  const messages = history('{"nested":[1,{"text":"value"},1.5],"large":9007199254740991}');
  const before = JSON.stringify(messages);
  await adapter.complete(bound, { messages });
  const assistant = bodies[0]?.messages.find((message) => message.role === "assistant");
  expect(assistant?.content).toEqual([
    { type: "tool_use", id: "first", name: "echo", input: { text: "ok" } },
    {
      type: "tool_use",
      id: "second",
      name: "echo",
      input: { nested: [1, { text: "value" }, 1.5], large: 9007199254740991 },
    },
  ]);
  expect(JSON.stringify(messages)).toBe(before);
  const empty = history("{}");
  await adapter.complete(bound, { messages: empty });
  expect(bodies[1]?.messages.find((message) => message.role === "assistant")?.content).toEqual([
    { type: "tool_use", id: "first", name: "echo", input: { text: "ok" } },
    { type: "tool_use", id: "second", name: "echo", input: {} },
  ]);
});

function nativeHistory(number: number): NeutralMessage[] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { callId: "unsafe", name: "echo", arguments: JSON.stringify({ nested: number }) },
      ],
      nativeSearch: {
        version: 1,
        wire: "anthropic-messages",
        replayable: true,
        source: {
          provider: "fixture",
          endpoint: "https://fixture.invalid/v1/messages",
          model: "fixture",
        },
        blocks: [
          { type: "server_tool_use", id: "server", name: "web_search", input: { query: "test" } },
          { type: "web_search_tool_result", tool_use_id: "server", content: [] },
          { type: "tool_use", id: "unsafe", name: "echo", input: { nested: number } },
        ],
      },
    },
    { role: "tool", toolCallId: "unsafe", name: "echo", content: "done" },
  ];
}

it("validates native search replay without changing valid blocks", async () => {
  const bodies: { messages: { content: unknown }[] }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as { messages: { content: unknown }[] });
    return Response.json({
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
    });
  });
  const adapter = capacityAdapter("anthropic-messages", fetch);
  const safe = nativeHistory(42);
  const assistant = safe[0];
  if (assistant?.role !== "assistant" || assistant.nativeSearch === undefined)
    throw new Error("native fixture missing");
  await adapter.complete(bound, {
    messages: safe,
    tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
  });
  expect(bodies[0]?.messages[0]?.content).toEqual(assistant.nativeSearch.blocks);
  fetch.mockClear();
  await expect(
    adapter.complete(bound, {
      messages: nativeHistory(9007199254740992),
      tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
    }),
  ).rejects.toMatchObject({ code: "INVALID", message: errorMessage });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([null, [], false, "PRIVATE_SENTINEL", 1, undefined])(
  "rejects a complete response containing non-object tool input before returning any call",
  async (invalid) => {
    const adapter = capacityAdapter("anthropic-messages", async () =>
      Response.json({
        model: "fixture",
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "first", name: "echo", input: {} },
          { type: "tool_use", id: "second", name: "echo", input: invalid },
        ],
      }),
    );
    await expect(
      adapter.complete(bound, { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "INVALID", message: errorMessage });
  },
);

function streamResponse(
  parts: unknown[],
  reason = "tool_use",
  late?: string,
  omitInitial = false,
  restart = false,
  initialSource?: string,
): Response {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "first", name: "echo", input: {} },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "second",
        name: "echo",
        ...(omitInitial ? {} : { input: {} }),
      },
    },
    ...parts.map((part) => ({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: part },
    })),
    { type: "content_block_stop", index: 1 },
    ...(late === undefined
      ? []
      : [
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: late },
          },
        ]),
    ...(restart
      ? [
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "second", name: "echo", input: {} },
          },
          { type: "content_block_stop", index: 1 },
        ]
      : []),
    { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  let text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  if (initialSource !== undefined)
    text = text.replace(
      '"id":"second","name":"echo","input":{}',
      `"id":"second","name":"echo","input":${initialSource}`,
    );
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function stream(
  parts: unknown[],
  reason?: string,
  late?: string,
  hosted = false,
  omitInitial = false,
  restart = false,
  initialSource?: string,
): Promise<NeutralStreamEvent[]> {
  const adapter = capacityAdapter("anthropic-messages", async () =>
    streamResponse(parts, reason, late, omitInitial, restart, initialSource),
  );
  const events: NeutralStreamEvent[] = [];
  for await (const event of adapter.stream(bound, {
    messages: [{ role: "user", content: "hi" }],
    ...(hosted
      ? { tools: [{ type: "web_search" as const, vendor: "anthropic" as const, settings: {} }] }
      : {}),
  }))
    events.push(event);
  return events;
}

it.each([
  { parts: ["null"] },
  { parts: ["[]"] },
  { parts: ["false"] },
  { parts: ["{broken"] },
  { parts: [["{}"]] },
  { parts: [""] },
  { parts: ['{"nested":[1e400]}'] },
  { parts: ['{"nested":[9007199254740993]}'] },
  { parts: ['{"nested":[0.1234567890123456789]}'] },
])("never yields a partial tool batch when a streamed argument is invalid", async ({ parts }) => {
  const events = await stream(parts);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
});

it("checks initial streamed tool input without rejecting a valid replacement delta", async () => {
  const initial = '{"nested":[0.1234567890123456789]}';
  const rejected = await stream([], undefined, undefined, false, false, false, initial);
  expect(rejected.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(rejected.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
  const replaced = await stream(
    ['{"nested":[0.1]}'],
    undefined,
    undefined,
    false,
    false,
    false,
    initial,
  );
  expect(replaced.filter((event) => event.kind === "tool-call")).toMatchObject([
    { call: { callId: "first", arguments: "{}" } },
    { call: { callId: "second", arguments: '{"nested":[0.1]}' } },
  ]);
  expect(replaced.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
});

it("does not expose a rounded initial input when a replacement delta is malformed", async () => {
  const initial = '{"nested":[0.1234567890123456789]}';
  const events = await stream(["{broken"], undefined, undefined, true, false, false, initial);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  const marker = events.find((event) => event.kind === "native-search");
  expect(marker).toMatchObject({ payload: { replayable: false } });
  expect(marker?.kind === "native-search" && isPrivateToolMarker(marker.payload)).toBe(true);
  expect(JSON.stringify(marker)).not.toContain("0.123456789012345");
  expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "error" });
});

it("blocks a lossy hosted initial input when an empty delta does not replace it", async () => {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "search-1", name: "web_search", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "" },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const wire = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
    .replace('"input":{}', '"input":{"query":"known","n":0.10000000000000001}');
  const adapter = capacityAdapter("anthropic-messages", async () => new Response(wire));
  const observed: NeutralStreamEvent[] = [];
  for await (const event of adapter.stream(bound, {
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
  }))
    observed.push(event);
  const marker = observed.find((event) => event.kind === "native-search");
  expect(marker?.kind === "native-search" && isPrivateToolMarker(marker.payload)).toBe(true);
  expect(observed).toContainEqual(
    expect.objectContaining({
      kind: "hosted-search-end",
      call: expect.objectContaining({ callId: "search-1", status: "in_progress" }),
    }),
  );
  expect(observed.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
});

it.each([false, true])(
  "does not retain unfinished hosted input on stream EOF, delta=%s",
  async (withDelta) => {
    const events: unknown[] = [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "server_tool_use",
          id: "search-1",
          name: "web_search",
          input: { query: "PRIVATE_INITIAL_SENTINEL" },
        },
      },
    ];
    if (withDelta)
      events.push({
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"query":"known","token":"PRIVATE_SENTINEL"',
        },
      });
    const wire = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const adapter = capacityAdapter("anthropic-messages", async () => new Response(wire));
    const observed: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(bound, {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
    }))
      observed.push(event);
    const marker = observed.find((event) => event.kind === "native-search");
    expect(marker?.kind === "native-search" && isPrivateToolMarker(marker.payload)).toBe(true);
    expect(JSON.stringify(observed)).not.toContain("PRIVATE_SENTINEL");
    expect(JSON.stringify(observed)).not.toContain("PRIVATE_INITIAL_SENTINEL");
    expect(observed.at(-1)).toMatchObject({ kind: "finish", reason: "error" });
  },
);

it.each(["initial", "delta"] as const)(
  "bounds a large streamed hosted %s input before retaining it",
  async (position) => {
    const large = "x".repeat(16 * 1024 * 1024);
    const frames: unknown[] = [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "server_tool_use",
          id: "search-1",
          name: "web_search",
          input: position === "initial" ? { value: large } : { query: "PRIVATE_QUERY_SENTINEL" },
        },
      },
    ];
    if (position === "delta")
      frames.push({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"value":"' + large + '"}' },
      });
    const wire = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
    const adapter = capacityAdapter("anthropic-messages", async () => new Response(wire));
    const observed: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(bound, {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
    }))
      observed.push(event);
    const marker = observed.find((event) => event.kind === "native-search");
    expect(marker?.kind === "native-search" && isPrivateToolMarker(marker.payload)).toBe(true);
    expect(JSON.stringify(observed)).not.toContain("PRIVATE_QUERY_SENTINEL");
    expect(observed).toContainEqual(
      expect.objectContaining({
        kind: "hosted-search-end",
        call: expect.objectContaining({
          callId: "search-1",
          status: "in_progress",
          action: { type: "unknown" },
        }),
      }),
    );
    expect(observed.at(-1)).toMatchObject({
      kind: "finish",
      reason: "error",
      failure: { code: "INVALID", message: expect.stringContaining("远端执行状态需核对") },
    });
  },
  30_000,
);

it("rejects a streamed tool index beyond the block budget", async () => {
  const wire = `data: ${JSON.stringify({ type: "content_block_start", index: 256, content_block: { type: "tool_use", id: "x", name: "fixture", input: {} } })}\n\n`;
  const adapter = capacityAdapter("anthropic-messages", async () => new Response(wire));
  const events: NeutralStreamEvent[] = [];
  for await (const event of adapter.stream(bound, { messages: [{ role: "user", content: "hi" }] }))
    events.push(event);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
});

it("retains an unconfirmed hosted search fact instead of replaying a lossy streamed input", async () => {
  const wire = [
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "search-1", name: "web_search", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "input_json_delta",
        partial_json: '{"query":"known","n":0.1234567890123456789}',
      },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("");
  const adapter = capacityAdapter("anthropic-messages", async () => new Response(wire));
  const events: NeutralStreamEvent[] = [];
  for await (const event of adapter.stream(bound, {
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search", vendor: "anthropic", settings: {} }],
  }))
    events.push(event);
  expect(events).toContainEqual(
    expect.objectContaining({ kind: "hosted-search-start", callId: "search-1" }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: "hosted-search-end",
      call: expect.objectContaining({ callId: "search-1", status: "in_progress" }),
    }),
  );
  const marker = events.find((event) => event.kind === "native-search");
  expect(marker).toMatchObject({ payload: { replayable: false } });
  expect(JSON.stringify(marker)).not.toContain("0.123456789012345");
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
});

it("assembles streamed object fragments and accepts a real empty object", async () => {
  const events = await stream(['{"nested":', "[1,2]}"]);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([
    { kind: "tool-call", call: { callId: "first", name: "echo", arguments: "{}" } },
    { kind: "tool-call", call: { callId: "second", name: "echo", arguments: '{"nested":[1,2]}' } },
  ]);
  expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
  const empty = await stream([]);
  expect(empty.filter((event) => event.kind === "tool-call")).toHaveLength(2);
  expect(empty.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
  const emptyThenObject = await stream(["", "{}"]);
  expect(emptyThenObject.filter((event) => event.kind === "tool-call")).toHaveLength(2);
  const withoutInitial = await stream(['{"text":"ok"}'], undefined, undefined, false, true);
  expect(withoutInitial.filter((event) => event.kind === "tool-call")).toHaveLength(2);
});

it.each([false, true])("rejects late tool arguments with hosted search=%s", async (hosted) => {
  const events = await stream(["{}"], "tool_use", "[]", hosted);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    kind: "finish",
    reason: "error",
    failure: { code: "INVALID" },
  });
});

it.each([false, true])(
  "does not let a duplicate start erase an invalid call with hosted search=%s",
  async (hosted) => {
    const events = await stream(["{}"], "tool_use", "[]", hosted, false, true);
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      kind: "finish",
      reason: "error",
      failure: { code: "INVALID" },
    });
  },
);

it("retains length termination and never emits a truncated tool call", async () => {
  const events = await stream(["{partial"], "max_tokens");
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "length" });
});
