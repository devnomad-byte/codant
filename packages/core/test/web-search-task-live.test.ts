import { afterEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { TurnEmitter } from "../src/ant/events.js";
import { taskSearchSettlements, taskUnsentTool } from "../src/ant/task-search-evidence.js";
import type { SessionEvent } from "../src/ant/events.js";
import type { WorkerTaskObservation } from "../src/ant/worker-types.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import type * as Context from "../src/ant/context.js";
import type * as ModelConfig from "../src/model/config.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient } from "../src/model/client.js";
import { adapterForWire } from "../src/model/client.js";
import type { BoundModel, NeutralMessage, WireType } from "../src/model/types.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";

vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof Context>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));

afterEach(() => vi.restoreAllMocks());

function fixture(
  wire: Extract<WireType, "openai-responses" | "anthropic-messages">,
  cancelAt?: "before-start" | "after-tool",
  failFetchAt?: number,
) {
  const vendor = wire === "openai-responses" ? "openai" : "anthropic";
  const bound: BoundModel = {
    alias: "test",
    provider: vendor,
    wire,
    baseUrl: vendor === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com",
    model: "requested-model",
    apiKey: "fixture-key",
    retry: { maxRetries: failFetchAt === undefined ? 0 : 1, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (value) => (controller = value) });
  const response = new Response(body, { status: 200 });
  const responses = [response];
  let fetchCount = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    fetchCount += 1;
    if (fetchCount === failFetchAt) throw new Error("controlled transport failure");
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected additional model request");
    return next;
  });
  const capacity = fixtureCapacity();
  const owner = capacity(bound).owner;
  const adapter = adapterForWire(wire, fetch, capacity);
  const abort = new AbortController();
  if (cancelAt !== undefined) {
    const originalStream = adapter.stream.bind(adapter);
    vi.spyOn(adapter, "stream").mockImplementation(async function* (snapshot, request) {
      for await (const event of originalStream(snapshot, request)) {
        if (cancelAt === "before-start" && event.kind === "hosted-search-start")
          abort.abort(new Error("fixture cancelled before observing search"));
        yield event;
        if (cancelAt === "after-tool" && event.kind === "tool-call")
          abort.abort(new Error("fixture cancelled after acquiring tool call"));
      }
    });
  }
  const model = {
    bind: async () => bound,
    adapterFor: () => adapter,
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    resolveWebSearch: async () => ({
      mode: "hosted" as const,
      tool: { type: "web_search" as const, vendor, settings: {} },
    }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(new FakeClock(100));
  const card = bus.submit({ title: "inspect hosted search", acceptance: "respond" });
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: "unused",
    id: "worker",
    signal: abort.signal,
  });
  const events: SessionEvent[] = [];
  const first = Promise.withResolvers<undefined>();
  const emitter = TurnEmitter.forTask(card.id, 1, worker.id, {
    emit: (event) => {
      events.push(event);
      if (event.type === "search/started") first.resolve(undefined);
    },
  });
  const history: NeutralMessage[] = [];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  const execute = vi.spyOn(WorkerToolExecution.prototype, "executeWithHooksResult");
  const run = worker.runTask(card.id, false, {
    emitter,
    history,
    observations,
    persistHistory: async () => {},
  });
  const outcome = run.then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  const send = (event: unknown) =>
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  return {
    abort,
    body,
    controller,
    events,
    execute,
    fetch,
    first: first.promise,
    history,
    observations,
    outcome,
    owner,
    responses,
    send,
    close: async () => {
      abort.abort(new Error("fixture closed"));
      await outcome;
      owner.close();
      await owner.drain();
      expect(body.locked).toBe(false);
      expect(owner.hasActiveWork).toBe(false);
    },
  };
}

function startResponses(f: ReturnType<typeof fixture>) {
  f.send({
    type: "response.output_item.added",
    output_index: 0,
    item: {
      id: "ws_1",
      type: "web_search_call",
      status: "in_progress",
      action: { type: "search", query: "fixture-secret" },
    },
  });
  f.send({ type: "response.web_search_call.in_progress", item_id: "ws_1", output_index: 0 });
}

function anthropicContinuation(reuseId = false): Response {
  const events: unknown[] = [
    { type: "message_start", message: { model: "actual-claude", usage: { input_tokens: 9 } } },
    ...(reuseId
      ? [
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "server_tool_use",
              id: "srv_1",
              name: "web_search",
              input: { query: "new query" },
            },
          },
          { type: "content_block_stop", index: 0 },
        ]
      : []),
    {
      type: "content_block_start",
      index: reuseId ? 1 : 0,
      content_block: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
    },
    { type: "content_block_stop", index: reuseId ? 1 : 0 },
    {
      type: "content_block_start",
      index: reuseId ? 2 : 1,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: reuseId ? 2 : 1,
      delta: { type: "text_delta", text: "done" },
    },
    { type: "content_block_stop", index: reuseId ? 2 : 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

function sendAnthropicPause(f: ReturnType<typeof fixture>) {
  f.send({
    type: "message_start",
    message: { model: "actual-claude", usage: { input_tokens: 8 } },
  });
  f.send({
    type: "content_block_start",
    index: 0,
    content_block: {
      type: "server_tool_use",
      id: "srv_1",
      name: "web_search",
      input: { query: "fixture-secret" },
    },
  });
  f.send({ type: "content_block_stop", index: 0 });
  f.send({
    type: "message_delta",
    delta: { stop_reason: "pause_turn" },
    usage: { output_tokens: 3 },
  });
  f.send({ type: "message_stop" });
  f.controller.close();
}

it("publishes real task search before the response ends and retains the reported model", async () => {
  const f = fixture("openai-responses");
  try {
    startResponses(f);
    await Promise.race([
      f.first,
      f.outcome.then(() => {
        throw new Error("task ended before search started");
      }),
    ]);
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: "search/started", query: "厂商搜索" }),
    );
    expect(JSON.stringify(f.events)).not.toContain("fixture-secret");
    const search = {
      id: "ws_1",
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "fixture-secret" },
    };
    f.send({ type: "response.web_search_call.completed", item_id: "ws_1", output_index: 0 });
    f.send({ type: "response.output_item.done", output_index: 0, item: search });
    f.send({
      type: "response.output_item.added",
      output_index: 1,
      item: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "", annotations: [] }],
      },
    });
    f.send({
      type: "response.output_text.delta",
      output_index: 1,
      item_id: "msg_1",
      content_index: 0,
      delta: "answer",
    });
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "answer", annotations: [] }],
    };
    f.send({ type: "response.output_item.done", output_index: 1, item: message });
    f.send({
      type: "response.completed",
      response: {
        status: "completed",
        model: "reported-model",
        usage: { input_tokens: 10, output_tokens: 5 },
        output: [search, message],
      },
    });
    f.controller.close();
    const outcome = await f.outcome;
    expect(outcome).toMatchObject({ result: { kind: "answer", reply: "answer" } });
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: "search/completed", searchStatus: "ok" }),
    );
    expect(
      f.events.some(
        (event) => event.type === "model/text-delta" || event.type === "model/reasoning-delta",
      ),
    ).toBe(false);
    const assistant = f.history.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({
      searchCalls: [{ status: "completed", action: { query: "fixture-secret" } }],
    });
    expect(assistant && f.observations.get(assistant)).toMatchObject({
      kind: "model-result",
      model: "reported-model",
      reportedModel: "reported-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("records one partial search on interruption without dispatching a tool or retrying", async () => {
  const f = fixture("openai-responses");
  try {
    startResponses(f);
    await Promise.race([
      f.first,
      f.outcome.then(() => {
        throw new Error("task ended before search started");
      }),
    ]);
    f.controller.close();
    const outcome = await f.outcome;
    expect(outcome).toHaveProperty("error");
    const partial = f.history.filter((message) => message.role === "assistant");
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ searchCalls: [{ status: "in_progress" }] });
    expect(partial[0] && f.observations.get(partial[0])).toMatchObject({
      kind: "model-partial",
      hostedDispatchUnconfirmed: true,
    });
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: "search/completed", searchUnconfirmed: true }),
    );
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("retains an unconfirmed dispatch when the sent hosted request ends before its first event", async () => {
  const f = fixture("openai-responses");
  try {
    f.controller.close();
    expect(await f.outcome).toHaveProperty("error");
    const marker = f.history.find(
      (message) => f.observations.get(message)?.kind === "hosted-search-dispatch-unconfirmed",
    );
    expect(marker).toMatchObject({
      role: "system",
      content: expect.stringContaining("可能已发送"),
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("retains a received search as unknown if the task loses its lease before projection", async () => {
  const f = fixture("openai-responses", "before-start");
  try {
    startResponses(f);
    expect(await f.outcome).toHaveProperty("error");
    const partial = f.history.filter((message) => message.role === "assistant");
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({
      searchCalls: [{ callId: "ws_1", status: "unknown", action: { query: "fixture-secret" } }],
    });
    expect(partial[0] && f.observations.get(partial[0])).toMatchObject({
      kind: "model-partial",
      hostedDispatchUnconfirmed: true,
    });
    expect(f.events.some((event) => event.type === "search/started")).toBe(false);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("pairs a received but unexecuted tool call when cancellation occurs before finish", async () => {
  const f = fixture("openai-responses", "after-tool");
  try {
    startResponses(f);
    await Promise.race([
      f.first,
      f.outcome.then(() => {
        throw new Error("task ended before search started");
      }),
    ]);
    const search = {
      id: "ws_1",
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "fixture-secret" },
    };
    const call = {
      id: "fc_1",
      type: "function_call",
      call_id: "call_1",
      name: "read_file",
      arguments: "{}",
    };
    f.send({ type: "response.output_item.done", output_index: 0, item: search });
    f.send({ type: "response.output_item.added", output_index: 1, item: call });
    f.send({ type: "response.output_item.done", output_index: 1, item: call });
    f.send({
      type: "response.completed",
      response: {
        status: "completed",
        model: "reported-model",
        usage: { input_tokens: 10, output_tokens: 5 },
        output: [search, call],
      },
    });
    f.controller.close();
    expect(await f.outcome).toHaveProperty("error");
    const assistant = f.history.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ toolCalls: [{ callId: "call_1", name: "read_file" }] });
    expect(assistant && f.observations.get(assistant)).toMatchObject({
      kind: "model-partial",
      hostedDispatchUnconfirmed: true,
    });
    expect(f.history).toContainEqual(
      expect.objectContaining({
        role: "tool",
        toolCallId: "call_1",
        content: expect.stringContaining("未执行"),
      }),
    );
    const tool = f.history.find((message) => message.role === "tool");
    const toolObservation = tool === undefined ? undefined : f.observations.get(tool);
    expect(toolObservation).toMatchObject({
      kind: "tool-not-dispatched",
      callId: "call_1",
      name: "read_file",
    });
    expect(taskUnsentTool(toolObservation)).toEqual({
      source: assistant,
      callId: "call_1",
      name: "read_file",
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("uses the actual Anthropic message model and hosted search result", async () => {
  const f = fixture("anthropic-messages");
  try {
    f.send({
      type: "message_start",
      message: { model: "actual-claude", usage: { input_tokens: 8, output_tokens: 0 } },
    });
    f.send({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "server_tool_use",
        id: "srv_1",
        name: "web_search",
        input: { query: "fixture-secret" },
      },
    });
    f.send({ type: "content_block_stop", index: 0 });
    f.send({
      type: "content_block_start",
      index: 1,
      content_block: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
    });
    f.send({ type: "content_block_stop", index: 1 });
    f.send({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
    f.send({
      type: "content_block_delta",
      index: 2,
      delta: { type: "text_delta", text: "answer" },
    });
    f.send({ type: "content_block_stop", index: 2 });
    f.send({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 3 },
    });
    f.send({ type: "message_stop" });
    f.controller.close();
    expect(await f.outcome).toMatchObject({ result: { kind: "answer", reply: "answer" } });
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: "search/completed", searchStatus: "ok" }),
    );
    expect(JSON.stringify(f.events)).not.toContain("fixture-secret");
    const assistant = f.history.find((message) => message.role === "assistant");
    expect(assistant && f.observations.get(assistant)).toMatchObject({
      kind: "model-result",
      model: "actual-claude",
      reportedModel: "actual-claude",
      usage: { inputTokens: 8, outputTokens: 3 },
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it("continues an Anthropic hosted pause with the original search block and tool", async () => {
  const f = fixture("anthropic-messages");
  const encoder = new TextEncoder();
  const second = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of [
        { type: "message_start", message: { model: "actual-claude", usage: { input_tokens: 9 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
        },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ])
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
  f.responses.push(new Response(second, { status: 200 }));
  try {
    f.send({
      type: "message_start",
      message: { model: "actual-claude", usage: { input_tokens: 8 } },
    });
    f.send({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "server_tool_use",
        id: "srv_1",
        name: "web_search",
        input: { query: "fixture-secret" },
      },
    });
    f.send({ type: "content_block_stop", index: 0 });
    f.send({
      type: "message_delta",
      delta: { stop_reason: "pause_turn" },
      usage: { output_tokens: 3 },
    });
    f.send({ type: "message_stop" });
    f.controller.close();
    expect(await f.outcome).toMatchObject({ result: { kind: "answer", reply: "done" } });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    const resumedBody = String(f.fetch.mock.calls[1]?.[1]?.body);
    expect(resumedBody).toContain('"srv_1"');
    expect(resumedBody).toContain('"web_search_20250305"');
    const assistants = f.history.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(2);
    const completed = assistants[1];
    expect(completed && taskSearchSettlements(f.observations.get(completed))).toEqual([
      { source: assistants[0], callId: "srv_1" },
    ]);
    expect(f.execute).not.toHaveBeenCalled();
    expect(second.locked).toBe(false);
  } finally {
    await f.close();
  }
});

it("links a mixed hosted search and local tool only after the real continuation result", async () => {
  const f = fixture("anthropic-messages");
  f.execute.mockResolvedValue({ output: "controlled read result" });
  const encoder = new TextEncoder();
  const second = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of [
        { type: "message_start", message: { model: "actual-claude", usage: { input_tokens: 9 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
        },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ])
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
  f.responses.push(new Response(second, { status: 200 }));
  try {
    f.send({
      type: "message_start",
      message: { model: "actual-claude", usage: { input_tokens: 8 } },
    });
    f.send({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "server_tool_use",
        id: "srv_1",
        name: "web_search",
        input: { query: "fixture-secret" },
      },
    });
    f.send({ type: "content_block_stop", index: 0 });
    f.send({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "read_1",
        name: "read_file",
        input: { path: "fixture.txt" },
      },
    });
    f.send({ type: "content_block_stop", index: 1 });
    f.send({
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 3 },
    });
    f.send({ type: "message_stop" });
    f.controller.close();
    expect(await f.outcome).toMatchObject({ result: { kind: "answer", reply: "done" } });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenCalledTimes(1);
    const assistants = f.history.filter((message) => message.role === "assistant");
    const completed = assistants[1];
    expect(completed && taskSearchSettlements(f.observations.get(completed))).toEqual([
      { source: assistants[0], callId: "srv_1" },
    ]);
    expect(second.locked).toBe(false);
  } finally {
    await f.close();
  }
});

it("keeps the outcome unconfirmed without resending a failed continuation", async () => {
  const f = fixture("anthropic-messages", undefined, 2);
  f.responses.push(anthropicContinuation());
  try {
    sendAnthropicPause(f);
    expect(await f.outcome).toHaveProperty("error");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    const assistants = f.history.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(1);
    const marker = f.history.find(
      (message) => f.observations.get(message)?.kind === "hosted-search-dispatch-unconfirmed",
    );
    expect(marker).toBeDefined();
    expect(
      taskSearchSettlements(marker === undefined ? undefined : f.observations.get(marker)),
    ).toEqual([]);
  } finally {
    await f.close();
  }
});

it("does not settle an earlier search when a later response starts the same ID again", async () => {
  const f = fixture("anthropic-messages");
  f.responses.push(anthropicContinuation(true));
  try {
    sendAnthropicPause(f);
    expect(await f.outcome).toMatchObject({ result: { kind: "answer", reply: "done" } });
    const assistants = f.history.filter((message) => message.role === "assistant");
    const completed = assistants[1];
    const observation = completed === undefined ? undefined : f.observations.get(completed);
    expect(taskSearchSettlements(observation)).toEqual([]);
  } finally {
    await f.close();
  }
});

it("rejects an oversized task stream before decoding and closes the original reader", async () => {
  const f = fixture("openai-responses");
  try {
    f.controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1));
    const outcome = await f.outcome;
    expect(outcome).toHaveProperty("error");
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
