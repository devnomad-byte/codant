import { expect, it } from "vitest";

import { contextPressure } from "../src/ant/context-budget.js";
import { TurnEmitter, type SessionEvent } from "../src/ant/events.js";
import { appendModelStep, assertModelStep, releaseModelSteps } from "../src/ant/model-step.js";
import { projectPersistedMessage, registerMcpCall } from "../src/ant/mcp-audit.js";
import { recordOf } from "../src/ant/history-record.js";
import { collectStream } from "../src/ant/scout.js";
import { ReadFileState } from "../src/ant/scout.js";
import { runWorkerMessage } from "../src/ant/worker-message.js";
import { ImageFiles } from "../src/ant/image-files.js";
import type { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import type { ModelClient } from "../src/model/client.js";
import { createPostToolHook } from "../src/context/history-view.js";
import { modelViewSchema } from "../src/context/model-view-schema.js";
import { buildRequestView } from "../src/context/request-view.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import { assertNativeContinuationAvailable } from "../src/model/native-search.js";
import { activePrivateToolMessages } from "../src/model/native-search.js";
import {
  isClosedPrivateToolMarker,
  privateToolTokens,
  releasePrivateToolTurns,
} from "../src/model/tool-continuation.js";
import type {
  BoundModel,
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  ToolSpec,
} from "../src/model/types.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

type Wire = "anthropic-messages" | "openai-responses";
type Body = {
  messages?: Record<string, unknown>[];
  input?: Record<string, unknown>[];
  tools?: unknown[];
};
const secret = "private-thinking-fixture";
const key = "fixture-key-never-persist";
const tool: ToolSpec = { name: "echo", parameters: { type: "object", properties: {} } };
const source = (wire: Wire): BoundModel => ({
  alias: "fixture",
  provider: "fixture",
  wire,
  model: "fixture",
  apiKey: key,
  baseUrl: "https://fixture.invalid/private-path/v1",
  contextWindow: 128_000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
});
const user = (): NeutralMessage => ({ role: "user", content: "hello" });
const sse = (events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
const anthropicTool = (id: string) => ({ type: "tool_use", id, name: "echo", input: { text: id } });
const responseTool = (id: string) => ({
  id: `item-${id}`,
  type: "function_call",
  call_id: id,
  name: "echo",
  arguments: JSON.stringify({ text: id }),
});
const responseReasoning = (id: string) => ({
  id: `reason-${id}`,
  type: "reasoning",
  summary: [],
  encrypted_content: `${secret}-${id}`,
});
const completeAnswer = (wire: Wire) =>
  wire === "anthropic-messages"
    ? Response.json({
        model: "fixture",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
      })
    : Response.json({
        model: "fixture",
        status: "completed",
        output: [
          {
            id: "answer",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          },
        ],
      });

function firstStream(wire: Wire): Response {
  if (wire === "openai-responses") {
    const output = [responseReasoning("one"), responseTool("one"), responseTool("two")];
    return sse([
      ...output.flatMap((item, output_index) => [
        { type: "response.output_item.added", output_index, item },
        { type: "response.output_item.done", output_index, item },
      ]),
      { type: "response.completed", response: { status: "completed", model: "fixture", output } },
    ]);
  }
  const toolEvents = ["one", "two"].flatMap((id, offset) => {
    const index = offset + 2;
    return [
      { type: "content_block_start", index, content_block: { ...anthropicTool(id), input: {} } },
      {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify({ text: id }) },
      },
      { type: "content_block_stop", index },
    ];
  });
  return sse([
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: secret } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "sig-" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "original" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "redacted_thinking", data: "opaque-redacted" },
    },
    { type: "content_block_stop", index: 1 },
    ...toolEvents,
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]);
}

it.each<Wire>(["anthropic-messages", "openai-responses"])(
  "replays %s streamed reasoning and a full two-tool batch without persisting private blocks",
  async (wire) => {
    const bound = source(wire);
    const requests: Body[] = [];
    const events: unknown[] = [];
    const hosted: HostedToolSpec = {
      type: "web_search",
      vendor: wire === "anthropic-messages" ? "anthropic" : "openai",
      settings: {},
    };
    const tools = [tool, hosted];
    const adapter = capacityAdapter(wire, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Body);
      return requests.length === 1 ? firstStream(wire) : completeAnswer(wire);
    });
    const history: NeutralMessage[] = [user()];
    const emitter = new TurnEmitter("session", "turn", { emit: (event) => events.push(event) });
    const first = await collectStream(
      adapter.stream(bound, { messages: history, tools }),
      emitter,
      bound.model,
      history,
    );
    expect(first.toolCalls.map((call) => call.callId)).toEqual(["one", "two"]);
    appendModelStep(first, history);
    const assistant = history[1];
    if (assistant?.role !== "assistant") throw new Error("assistant missing");
    const one: NeutralMessage = {
      role: "tool",
      toolCallId: "one",
      name: "echo",
      content: "one result",
    };
    const two: NeutralMessage = {
      role: "tool",
      toolCallId: "two",
      name: "echo",
      content: "two result",
    };
    const firstCall = first.toolCalls[0];
    if (firstCall === undefined) throw new Error("first tool call missing");
    const hook = createPostToolHook(firstCall, "hook evidence", one);
    history.push(one, two, hook);
    const saved = projectPersistedMessage(assistant);
    const record = recordOf(assistant, "assistant", { id: "r1", createdAt: 1 });
    for (const output of [events, saved, record]) {
      expect(JSON.stringify(output)).not.toContain(secret);
      expect(JSON.stringify(output)).not.toContain(key);
      expect(JSON.stringify(output)).not.toContain("private-path");
    }
    expect(privateToolTokens(assistant)).toBeGreaterThan(0);
    expect((await adapter.complete(bound, { messages: history, tools })).text).toBe("done");
    const sent = requests[1];
    const blocks =
      wire === "anthropic-messages"
        ? sent?.messages?.find((item) => item.role === "assistant")?.content
        : sent?.input;
    expect(JSON.stringify(blocks)).toContain(secret);
    expect(JSON.stringify(blocks)).toContain(
      wire === "anthropic-messages" ? "sig-original" : "reason-one",
    );
    expect(JSON.stringify(sent)).toContain("hook evidence");
    releasePrivateToolTurns(history);
    expect(privateToolTokens(assistant)).toBe(0);
    expect(JSON.stringify(projectPersistedMessage(assistant))).not.toContain(secret);
  },
);

it.each<Wire>(["anthropic-messages", "openai-responses"])(
  "keeps every %s reasoning batch across consecutive tool calls",
  async (wire) => {
    const bound = source(wire);
    const requests: Body[] = [];
    const adapter = capacityAdapter(wire, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Body);
      if (requests.length > 2) return completeAnswer(wire);
      const id = requests.length === 1 ? "one" : "two";
      return wire === "anthropic-messages"
        ? Response.json({
            stop_reason: "tool_use",
            content: [
              { type: "thinking", thinking: `${secret}-${id}`, signature: `sig-${id}` },
              anthropicTool(id),
            ],
          })
        : Response.json({ status: "completed", output: [responseReasoning(id), responseTool(id)] });
    });
    const history: NeutralMessage[] = [user()];
    for (const id of ["one", "two"]) {
      const result = await adapter.complete(bound, { messages: history, tools: [tool] });
      appendModelStep(result, history);
      history.push({ role: "tool", toolCallId: id, name: "echo", content: `${id}-result` });
    }
    expect((await adapter.complete(bound, { messages: history, tools: [tool] })).text).toBe("done");
    const body = JSON.stringify(requests[2]);
    expect(body.indexOf(`${secret}-one`)).toBeGreaterThanOrEqual(0);
    expect(body.indexOf(`${secret}-two`)).toBeGreaterThan(body.indexOf(`${secret}-one`));
    releasePrivateToolTurns(history);
  },
);

it("refuses changed prefixes, damaged batches and recovered markers without sending another request", async () => {
  const bound = source("anthropic-messages");
  let requests = 0;
  const adapter = capacityAdapter(bound.wire, async () => {
    requests += 1;
    return Response.json({
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: secret, signature: "sig" },
        anthropicTool("one"),
        anthropicTool("two"),
      ],
    });
  });
  const history: NeutralMessage[] = [user()];
  const result = await adapter.complete(bound, { messages: history, tools: [tool] });
  appendModelStep(result, history);
  const assistant = history[1];
  if (assistant?.role !== "assistant") throw new Error("assistant missing");
  const tools: NeutralMessage[] = [
    { role: "tool", toolCallId: "one", name: "echo", content: "ok" },
    { role: "tool", toolCallId: "two", name: "echo", content: "ok" },
  ];
  const messages = [...history, ...tools];
  await expect(
    adapter.complete(bound, {
      messages: [{ role: "user", content: "changed" }, ...messages.slice(1)],
      tools: [tool],
    }),
  ).rejects.toThrow();
  await expect(adapter.complete({ ...bound }, { messages, tools: [tool] })).rejects.toThrow();
  const originalCalls = assistant.toolCalls;
  if (originalCalls === undefined) throw new Error("calls missing");
  originalCalls.reverse();
  await expect(adapter.complete(bound, { messages, tools: [tool] })).rejects.toThrow();
  originalCalls.reverse();
  const recovered = JSON.parse(
    JSON.stringify([user(), projectPersistedMessage(assistant), ...tools]),
  ) as NeutralMessage[];
  await expect(adapter.complete(bound, { messages: recovered, tools: [tool] })).rejects.toThrow(
    /未自动重试/u,
  );
  expect(requests).toBe(1);
  releasePrivateToolTurns(history);
});

it("preserves damaged marker evidence and blocks an unsafe MCP call before execution", async () => {
  const bound = source("anthropic-messages");
  const privateArg = "MCP_SECRET_FIXTURE";
  const adapter = capacityAdapter(bound.wire, async () =>
    Response.json({
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: secret, signature: "sig" },
        {
          type: "tool_use",
          id: "mcp-one",
          name: "mcp__fixture__query",
          input: { token: privateArg },
        },
      ],
    }),
  );
  const result = await adapter.complete(bound, {
    messages: [user()],
    tools: [{ ...tool, name: "mcp__fixture__query" }],
  });
  const firstCall = result.toolCalls[0];
  if (firstCall === undefined) throw new Error("MCP tool call missing");
  registerMcpCall(firstCall, createMcpProjection([privateArg]));
  const history: NeutralMessage[] = [];
  expect(() => assertModelStep(result, history)).toThrow(/工具未执行/u);
  const assistant = history.find((item) => item.role === "assistant");
  if (assistant?.role !== "assistant") throw new Error("assistant missing");
  const saved = projectPersistedMessage(assistant);
  expect(JSON.stringify(saved)).not.toContain(privateArg);
  expect(JSON.stringify(saved)).not.toContain(secret);
  const damaged = { ...saved, nativeSearch: null };
  const view = modelViewSchema.parse({
    version: 2,
    kind: "codant-model-view",
    sessionId: "fixture-session",
    createdAt: 1,
    sourceSnapshot: "fixture-session.arc-1.jsonl",
    input: { algorithm: "sha256-json-v1", hash: "a".repeat(64), messageCount: 1 },
    history: [{ id: "r1", createdAt: 1, source: "assistant", message: damaged }],
  });
  expect(view.history[0]?.message).toMatchObject({ nativeSearch: { replayable: false } });
  const restored = view.history[0]?.message;
  if (restored === undefined) throw new Error("restored message missing");
  expect(() => assertNativeContinuationAvailable([user(), restored])).toThrow(/未自动重试/u);
  releasePrivateToolTurns(history);
});

it("rejects an Anthropic tool call before dispatch when thinking has no signature", async () => {
  const bound = source("anthropic-messages");
  const adapter = capacityAdapter(bound.wire, async () =>
    Response.json({
      stop_reason: "tool_use",
      content: [{ type: "thinking", thinking: secret, signature: "" }, anthropicTool("one")],
    }),
  );
  await expect(adapter.complete(bound, { messages: [user()], tools: [tool] })).rejects.toThrow(
    /不完整.*工具未执行/u,
  );
});

it("does not emit tools when a Responses reasoning stream has lost its starting item", async () => {
  const bound = source("openai-responses");
  const events: unknown[] = [];
  const adapter = capacityAdapter(bound.wire, async () =>
    sse([
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        item_id: "missing",
        summary_index: 0,
        delta: secret,
      },
      { type: "response.output_item.done", output_index: 1, item: responseTool("one") },
      { type: "response.completed", response: { status: "completed" } },
    ]),
  );
  const emitter = new TurnEmitter("session", "turn", { emit: (event) => events.push(event) });
  await expect(
    collectStream(
      adapter.stream(bound, { messages: [user()], tools: [tool] }),
      emitter,
      bound.model,
    ),
  ).rejects.toThrow();
  expect(JSON.stringify(events)).not.toContain("tool/started");
  expect(JSON.stringify(events)).not.toContain(secret);
});

it.each<Wire>(["anthropic-messages", "openai-responses"])(
  "retains a real %s hosted search mixed with a private ordinary tool call",
  async (wire) => {
    const bound = source(wire);
    const requests: Body[] = [];
    const hosted: HostedToolSpec = {
      type: "web_search",
      vendor: wire === "anthropic-messages" ? "anthropic" : "openai",
      settings: {},
    };
    const tools = [tool, hosted];
    const blocks =
      wire === "anthropic-messages"
        ? [
            { type: "thinking", thinking: secret, signature: "sig-hosted" },
            {
              type: "server_tool_use",
              id: "search-one",
              name: "web_search",
              input: { query: "query" },
            },
            { type: "web_search_tool_result", tool_use_id: "search-one", content: [] },
            anthropicTool("one"),
          ]
        : [
            responseReasoning("one"),
            {
              id: "search-one",
              type: "web_search_call",
              status: "completed",
              action: { type: "search", query: "query", sources: [] },
            },
            responseTool("one"),
          ];
    const adapter = capacityAdapter(wire, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Body);
      if (requests.length > 1) return completeAnswer(wire);
      return wire === "anthropic-messages"
        ? Response.json({ stop_reason: "tool_use", content: blocks })
        : Response.json({ status: "completed", output: blocks });
    });
    const history: NeutralMessage[] = [user()];
    const result = await adapter.complete(bound, { messages: history, tools });
    expect(result.nativeSearch?.replayable).toBe(true);
    expect(result.searchCalls?.length).toBe(1);
    appendModelStep(result, history);
    const assistant = history[1];
    if (assistant === undefined) throw new Error("assistant missing");
    expect(assistant.role === "assistant" ? assistant.nativeSearch : undefined).toBeUndefined();
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(JSON.stringify(projectPersistedMessage(assistant))).not.toContain(secret);
    history.push({ role: "tool", toolCallId: "one", name: "echo", content: "done" });
    expect((await adapter.complete(bound, { messages: history, tools })).text).toBe("done");
    expect(JSON.stringify(requests[1])).toContain(secret);
    expect(JSON.stringify(requests[1])).toContain("search-one");
    releasePrivateToolTurns(history);
  },
);

it("does not persist hosted-search thinking, and distinguishes a pause from a completed answer", () => {
  const bound = source("anthropic-messages");
  const base = {
    version: 1 as const,
    wire: "anthropic-messages" as const,
    source: {
      provider: bound.provider,
      endpoint: "https://fixture.invalid/v1/messages",
      model: bound.model,
    },
    replayable: true,
    blocks: [{ type: "thinking", thinking: secret, signature: "signed" }],
  };
  const paused: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: { ...base, stopReason: "pause_turn" },
  };
  const finished: NeutralMessage = {
    role: "assistant",
    content: "answer",
    nativeSearch: { ...base, stopReason: "end_turn" },
  };
  const pausedView = projectPersistedMessage(paused);
  const finishedView = projectPersistedMessage(finished);
  expect(JSON.stringify(pausedView)).not.toContain(secret);
  expect(JSON.stringify(finishedView)).not.toContain(secret);
  expect(() => assertNativeContinuationAvailable([user(), pausedView])).toThrow(/未自动重试/u);
  expect(
    finishedView.role === "assistant" && isClosedPrivateToolMarker(finishedView.nativeSearch),
  ).toBe(true);
  expect(() => assertNativeContinuationAvailable([user(), finishedView])).not.toThrow();
});

it("preserves the complete active batch rather than clipping a tool result", async () => {
  const bound = source("anthropic-messages");
  const adapter = capacityAdapter(bound.wire, async () =>
    Response.json({
      stop_reason: "tool_use",
      content: [{ type: "thinking", thinking: secret, signature: "sig" }, anthropicTool("one")],
    }),
  );
  const history: NeutralMessage[] = [user()];
  appendModelStep(await adapter.complete(bound, { messages: history, tools: [tool] }), history);
  history.push({ role: "tool", toolCallId: "one", name: "echo", content: "x".repeat(100_000) });
  expect(() => buildRequestView({ bound, castePrompt: "fixture", history, tools: [tool] })).toThrow(
    /工具续接/u,
  );
  releasePrivateToolTurns(history);
});

it("continues an Anthropic mixed search after a tool result and a hosted pause", async () => {
  const bound = source("anthropic-messages");
  const hosted: HostedToolSpec = { type: "web_search", vendor: "anthropic", settings: {} };
  const tools = [tool, hosted];
  const requests: Body[] = [];
  const adapter = capacityAdapter(bound.wire, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Body);
    if (requests.length === 1)
      return Response.json({
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: secret, signature: "sig" },
          {
            type: "server_tool_use",
            id: "search-one",
            name: "web_search",
            input: { query: "query" },
          },
          anthropicTool("one"),
        ],
      });
    if (requests.length === 2)
      return Response.json({
        stop_reason: "pause_turn",
        content: [{ type: "web_search_tool_result", tool_use_id: "search-one", content: [] }],
      });
    return completeAnswer("anthropic-messages");
  });
  const history: NeutralMessage[] = [user()];
  appendModelStep(await adapter.complete(bound, { messages: history, tools }), history);
  history.push({ role: "tool", toolCallId: "one", name: "echo", content: "result" });
  const pause = await adapter.complete(bound, { messages: history, tools });
  expect(pause.finishReason).toBe("pause");
  if (pause.nativeSearch === undefined) throw new Error("pause missing native carrier");
  appendModelStep(pause, history);
  expect(activePrivateToolMessages(history)).toHaveLength(1);
  expect(
    (
      await adapter.complete(bound, {
        messages: history,
        tools,
        nativeSearchContinuation: pause.nativeSearch,
      })
    ).text,
  ).toBe("done");
  expect(JSON.stringify(requests[2])).toContain(secret);
  expect(JSON.stringify(requests[2])).toContain("search-one");
  releasePrivateToolTurns(history);
});

it.each(["complete", "stream"] as const)(
  "binds a hosted pause from %s to its original account and preserves pending identity",
  async (mode) => {
    const bound = source("anthropic-messages");
    const hosted: HostedToolSpec = { type: "web_search", vendor: "anthropic", settings: {} };
    const requests: Body[] = [];
    const adapter = capacityAdapter(bound.wire, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Body);
      if (requests.length === 1)
        return mode === "complete"
          ? Response.json({
              stop_reason: "pause_turn",
              content: [
                { type: "thinking", thinking: secret, signature: "sig-pause" },
                {
                  type: "server_tool_use",
                  id: "search-one",
                  name: "web_search",
                  input: { query: "query" },
                },
              ],
            })
          : sse([
              { type: "message_start", message: { usage: { input_tokens: 1 } } },
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "thinking", thinking: "" },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "thinking_delta", thinking: secret },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature: "sig-pause" },
              },
              { type: "content_block_stop", index: 0 },
              {
                type: "content_block_start",
                index: 1,
                content_block: {
                  type: "server_tool_use",
                  id: "search-one",
                  name: "web_search",
                  input: { query: "query" },
                },
              },
              { type: "content_block_stop", index: 1 },
              {
                type: "message_delta",
                delta: { stop_reason: "pause_turn" },
                usage: { output_tokens: 2 },
              },
              { type: "message_stop" },
            ]);
      if (requests.length === 2)
        return Response.json({
          stop_reason: "end_turn",
          content: [
            { type: "web_search_tool_result", tool_use_id: "search-one", content: [] },
            { type: "text", text: "done" },
          ],
        });
      return completeAnswer("anthropic-messages");
    });
    const old: NeutralMessage = { role: "assistant", content: "old historical answer" };
    const history: NeutralMessage[] = [old, user()];
    const pause =
      mode === "complete"
        ? await adapter.complete(bound, { messages: history, tools: [hosted] })
        : await collectStream(
            adapter.stream(bound, { messages: history, tools: [hosted] }),
            new TurnEmitter("session", "turn", { emit: () => undefined }),
            bound.model,
            history,
          );
    if (pause.nativeSearch === undefined) throw new Error("pause missing native carrier");
    appendModelStep(pause, history);
    const originalMessage = history[2];
    if (originalMessage === undefined) throw new Error("pause message missing");
    const pendingRecord = JSON.stringify(projectPersistedMessage(originalMessage));
    await expect(
      adapter.complete(
        { ...bound, apiKey: "different-account" },
        {
          messages: history,
          tools: [hosted],
          nativeSearchContinuation: pause.nativeSearch,
        },
      ),
    ).rejects.toThrow(/未发送续接请求/u);
    expect(requests).toHaveLength(1);
    await expect(
      adapter.complete(bound, {
        messages: [{ role: "system", content: "changed prefix" }, ...history],
        tools: [hosted],
        nativeSearchContinuation: pause.nativeSearch,
      }),
    ).rejects.toThrow(/请求前缀已变化/u);
    expect(requests).toHaveLength(1);
    const final = await adapter.complete(bound, {
      messages: history,
      tools: [hosted],
      nativeSearchContinuation: pause.nativeSearch,
    });
    expect(final.text).toBe("done");
    expect(JSON.stringify(requests[1])).toContain(secret);
    appendModelStep(final, history);
    releaseModelSteps(history);
    expect(history[0]).toBe(old);
    expect(history[2]).toBe(originalMessage);
    expect(JSON.stringify(projectPersistedMessage(originalMessage))).toBe(pendingRecord);
    expect(JSON.stringify(history)).not.toContain(secret);
    history.push({ role: "user", content: "new question" });
    await adapter.complete(
      { ...bound, apiKey: "different-account" },
      { messages: history, tools: [hosted] },
    );
    expect(JSON.stringify(requests[2])).not.toContain(secret);
  },
);

it.each<Wire>(["anthropic-messages", "openai-responses"])(
  "does not fabricate a continuation for an unbound %s legacy tool round, while allowing a new user turn",
  async (wire) => {
    const bound = source(wire);
    const calls = wire === "anthropic-messages" ? [anthropicTool("one")] : [responseTool("one")];
    const reasoning =
      wire === "anthropic-messages"
        ? { type: "thinking", thinking: secret, signature: "old-signature" }
        : responseReasoning("one");
    const old: NeutralMessage = {
      role: "assistant",
      content: "",
      toolCalls: [{ callId: "one", name: "echo", arguments: JSON.stringify({ text: "one" }) }],
      nativeSearch: {
        version: 1,
        wire,
        replayable: true,
        source: {
          provider: bound.provider,
          endpoint: `${bound.baseUrl}/${wire === "anthropic-messages" ? "messages" : "responses"}`,
          model: bound.model,
        },
        blocks: [reasoning, ...calls],
      },
    };
    const history: NeutralMessage[] = [
      user(),
      old,
      { role: "tool", toolCallId: "one", name: "echo", content: "result" },
    ];
    const original = JSON.stringify(old);
    const requests: Body[] = [];
    const hosted: HostedToolSpec = {
      type: "web_search",
      vendor: wire === "anthropic-messages" ? "anthropic" : "openai",
      settings: {},
    };
    const adapter = capacityAdapter(wire, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Body);
      return completeAnswer(wire);
    });
    await expect(
      adapter.complete(bound, { messages: history, tools: [tool, hosted] }),
    ).rejects.toThrow(/未自动重试/u);
    expect(requests).toHaveLength(0);
    history.push({ role: "user", content: "start a new turn" });
    expect((await adapter.complete(bound, { messages: history, tools: [tool, hosted] })).text).toBe(
      "done",
    );
    expect(JSON.stringify(requests[0])).not.toContain(secret);
    expect(JSON.stringify(old)).toBe(original);
  },
);

it("keeps the actual Worker request prefix across two hosted search pauses", async () => {
  const bound = source("anthropic-messages");
  const hosted: HostedToolSpec = {
    type: "web_search",
    vendor: "anthropic",
    settings: { maxUses: 2 },
  };
  const lookup: ToolSpec = {
    name: "memory_lookup",
    parameters: { type: "object", properties: { done: { type: "boolean" } } },
  };
  const tools = [lookup, hosted];
  const history: NeutralMessage[] = [];
  const requests: Body[] = [];
  const search = (id: string) => ({
    type: "server_tool_use",
    id,
    name: "web_search",
    input: { query: id },
  });
  const resultBlock = (id: string) => ({
    type: "web_search_tool_result",
    tool_use_id: id,
    content: [],
  });
  const encrypted = "fixture-redacted-second-step";
  const turns = [
    {
      blocks: [
        { type: "thinking", thinking: secret, signature: "sig-pause" },
        search("search-one"),
      ],
      inputTokens: 12,
      outputTokens: 3,
      stopReason: "pause_turn",
    },
    {
      blocks: [
        resultBlock("search-one"),
        { type: "redacted_thinking", data: encrypted },
        search("search-two"),
      ],
      inputTokens: 24,
      outputTokens: 5,
      stopReason: "pause_turn",
    },
    {
      blocks: [resultBlock("search-two"), { type: "text", text: "done" }],
      inputTokens: 40,
      outputTokens: 7,
      stopReason: "end_turn",
    },
  ];
  const adapter = capacityAdapter(bound.wire, async (_url, init) => {
    const turn = turns[requests.length];
    if (!turn) throw new Error("Unexpected extra hosted search request");
    const previous = turns[requests.length - 1];
    if (previous) {
      const assistant = history.at(-1);
      expect(assistant?.role === "assistant" && assistant.nativeSearch).toMatchObject({
        replayable: true,
        source: { provider: bound.provider, endpoint: String(_url), model: bound.model },
        blocks: previous.blocks,
        stopReason: previous.stopReason,
        usage: { inputTokens: previous.inputTokens, outputTokens: previous.outputTokens },
      });
      const projected = JSON.stringify(history.map(projectPersistedMessage));
      expect(projected).not.toContain(secret);
      expect(projected).not.toContain(encrypted);
    }
    requests.push(JSON.parse(String(init?.body)) as Body);
    return sse([
      { type: "message_start", message: { usage: { input_tokens: turn.inputTokens } } },
      ...turn.blocks.flatMap((block, index) => [
        { type: "content_block_start", index, content_block: block },
        { type: "content_block_stop", index },
      ]),
      {
        type: "message_delta",
        delta: { stop_reason: turn.stopReason },
        usage: { output_tokens: turn.outputTokens },
      },
      { type: "message_stop" },
    ]);
  });
  let gitCalls = 0;
  let memoryCalls = 0;
  let bindings = 0;
  const memory = { readEnabled: true, summaryFor: async () => `memory snapshot ${++memoryCalls}` };
  const model = {
    bind: async () => {
      bindings++;
      return bound;
    },
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }),
  } as unknown as ModelClient;
  const input = {
    sessionId: "fixture",
    taskId: "task",
    generation: 1,
    text: "hello",
    history,
    projectDoc: { content: "", files: [], truncated: false },
  };
  const deps = {
    rootTaskId: "root",
    caste: "worker",
    imageFiles: new ImageFiles(),
    imageDirectory: "RAM",
    imageScope: {},
    modelClient: model,
    budgetOwner: undefined,
    maxToolRounds: 3,
    readFileState: new ReadFileState(),
    memory,
    memoryWorkspaceRoot: "RAM",
    getMode: () => "confirm",
    tools: {
      writeDomainContext: () => undefined,
      // Isolate the continuation loop from the host approval, exercised by the real Worker tests.
      authorizeHostedSearch: async (_bound: BoundModel, request: ModelRequest) => ({
        tools: request.tools ?? [],
        assertBeforeSend: () => undefined,
      }),
    },
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => "fixture",
    toolSpecs: async () => ({ tools, selections: new Map(), projections: new Map() }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (items: readonly NeutralMessage[]) => [...items],
    observeSkillRequest: () => [],
    gitContext: async () => {
      gitCalls++;
      return undefined;
    },
    depositSkillTrail: () => undefined,
    executeTool: async () => {
      throw new Error("unexpected tool");
    },
  } as unknown as Parameters<typeof runWorkerMessage>[0];
  const events: SessionEvent[] = [];
  const outcome = await runWorkerMessage(
    deps,
    input,
    new TurnEmitter("fixture", "turn", {
      emit: (event) => events.push(event),
    }),
  );
  expect(outcome.reply).toBe("done");
  expect(outcome.usageHistoryComplete).toBe(true);
  if (!outcome.usage) throw new Error("Final model usage missing");
  expect(outcome.usage).toEqual({ inputTokens: 40, outputTokens: 7, contextWindow: 128000 });
  expect(
    events.filter((event) => event.type === "model/completed").map((event) => event.usage),
  ).toEqual(turns.map(({ inputTokens, outputTokens }) => ({ inputTokens, outputTokens })));
  expect(
    contextPressure({
      lastUsage: outcome.usage,
      lastUsageMessageCount: input.history.length,
      messages: input.history,
      contextWindow: bound.contextWindow,
    }),
  ).toMatchObject({ source: "usage", usedTokens: 47 });
  expect(requests).toHaveLength(3);
  expect(requests[0]?.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "web_search", type: "web_search_20250305", max_uses: 2 }),
      expect.objectContaining({ name: lookup.name, input_schema: lookup.parameters }),
    ]),
  );
  for (const [index, request] of requests.entries()) {
    expect(request.tools).toEqual(requests[0]?.tools);
    expect(request.messages?.slice(0, requests[0]?.messages?.length)).toEqual(
      requests[0]?.messages,
    );
    expect(
      request.messages
        ?.filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual(turns.slice(0, index).map((turn) => turn.blocks));
  }
  expect(gitCalls).toBe(1);
  expect(memoryCalls).toBe(1);
  expect(bindings).toBe(1);
  for (const privateData of [secret, encrypted]) {
    expect(JSON.stringify(input.history.map(projectPersistedMessage))).not.toContain(privateData);
    expect(JSON.stringify(input.history)).not.toContain(privateData);
  }
  expect(JSON.stringify(events)).not.toContain(encrypted);
});

it("does not accept a forged closed marker or an unfinished hosted search as complete", () => {
  const native = {
    version: 1 as const,
    wire: "openai-responses" as const,
    replayable: true,
    source: {
      provider: "fixture",
      endpoint: "https://fixture.invalid/v1/responses",
      model: "fixture",
    },
    blocks: [
      responseReasoning("one"),
      {
        id: "search-one",
        type: "web_search_call",
        status: "in_progress",
        action: { type: "search", query: "q" },
      },
    ],
  };
  const unfinished: NeutralMessage = { role: "assistant", content: "", nativeSearch: native };
  expect(() =>
    assertNativeContinuationAvailable([user(), projectPersistedMessage(unfinished)]),
  ).toThrow(/未自动重试/u);
  const forged: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: {
      ...native,
      replayable: false,
      blocks: [...native.blocks, { type: "codant_private_tool_closed_v1" }],
    },
  };
  expect(() =>
    assertNativeContinuationAvailable([user(), projectPersistedMessage(forged)]),
  ).toThrow();
  expect(JSON.stringify(projectPersistedMessage(forged))).not.toContain(secret);
});

it("checks live permission after acquiring capacity and releases an unsent request", async () => {
  const bound = source("anthropic-messages");
  let sent = 0;
  let allowed = false;
  const adapter = capacityAdapter(bound.wire, async () => {
    sent += 1;
    return completeAnswer("anthropic-messages");
  });
  const check = () => {
    if (!allowed) throw new Error("fixture permission revoked");
  };
  await expect(
    adapter.complete(bound, { messages: [user()], assertBeforeSend: check }),
  ).rejects.toThrow(/permission revoked/u);
  expect(sent).toBe(0);
  allowed = true;
  expect(
    (await adapter.complete(bound, { messages: [user()], assertBeforeSend: check })).text,
  ).toBe("done");
  expect(sent).toBe(1);
});

it("prevents the real Worker model path from sending memory revoked during preparation", async () => {
  const bound = source("anthropic-messages");
  let sent = 0;
  const adapter = capacityAdapter(bound.wire, async () => {
    sent += 1;
    return completeAnswer("anthropic-messages");
  });
  const memory = { readEnabled: true, summaryFor: async () => "private memory fixture" };
  const model = {
    bind: async () => bound,
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }),
  } as unknown as ModelClient;
  const input = {
    sessionId: "fixture",
    taskId: "task",
    generation: 1,
    text: "hello",
    history: [] as NeutralMessage[],
    projectDoc: { content: "", files: [], truncated: false },
  };
  const deps = {
    rootTaskId: "root",
    caste: "worker",
    imageFiles: new ImageFiles(),
    imageDirectory: "RAM",
    imageScope: {},
    modelClient: model,
    budgetOwner: undefined,
    maxToolRounds: 1,
    readFileState: new ReadFileState(),
    memory,
    memoryWorkspaceRoot: "RAM",
    getMode: () => "confirm",
    tools: { writeDomainContext: () => undefined } as unknown as WorkerToolExecution,
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => "fixture",
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    skillMessagesFor: async () => {
      memory.readEnabled = false;
      return [];
    },
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (items: readonly NeutralMessage[]) => [...items],
    observeSkillRequest: () => [],
    gitContext: async () => undefined,
    depositSkillTrail: () => undefined,
    executeTool: async () => {
      throw new Error("unexpected tool");
    },
  } as unknown as Parameters<typeof runWorkerMessage>[0];
  await expect(
    runWorkerMessage(deps, input, new TurnEmitter("fixture", "turn", undefined)),
  ).rejects.toThrow(/记忆读取已关闭/u);
  expect(sent).toBe(0);
});
