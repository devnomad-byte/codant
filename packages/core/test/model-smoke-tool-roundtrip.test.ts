import { expect, it, vi } from "vitest";

import { runSmoke } from "../src/model/smoke.js";
import { ModelFailure } from "../src/model/types.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { CapacityAttempt } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { capacityAdapter } from "./model-capacity-fixture.js";
import type {
  BoundModel,
  ChatReasoningPayload,
  ModelRequest,
  NeutralResult,
  ToolCallBlock,
  WireAdapter,
  WireType,
} from "../src/model/types.js";

const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 128_000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const reasoning: ChatReasoningPayload = {
  version: 1,
  source: {
    provider: "fixture",
    endpoint: "https://fixture.invalid/v1/chat/completions",
    model: "fixture",
  },
  content: "private fixture reasoning",
};
const call: ToolCallBlock = { callId: "call-original", name: "echo", arguments: '{"text":"hi"}' };

function fixture(
  options: {
    calls?: ToolCallBlock[];
    reply?: string;
    upstreamModel?: string;
    onToolCall?: () => void | Promise<void>;
  } = {},
): { adapter: WireAdapter; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const normal = (text: string): NeutralResult => ({
    text,
    toolCalls: [],
    finishReason: "stop",
    usage: {},
    model: "fixture",
  });
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete: vi.fn(async (_model, request) => {
      requests.push(request);
      if (request.tools !== undefined) {
        if (request.messages.some((message) => message.role === "tool"))
          return normal(options.reply ?? "The tool returned hi.");
        await options.onToolCall?.();
        return {
          text: "",
          chatReasoning: reasoning,
          toolCalls: options.calls ?? [call],
          finishReason: "tool_use",
          usage: {},
          model: options.upstreamModel ?? "fixture",
        };
      }
      return normal(request.jsonMode ? '{"ok":true}' : "OK");
    }),
    async *stream() {
      yield { kind: "text-delta", text: "OK" };
      yield { kind: "finish", reason: "stop" };
    },
  };
  return { adapter, requests };
}

it("validates the original call and sends its fixed result back with same-source reasoning", async () => {
  const test = fixture();
  const report = await runSmoke(bound, test.adapter);
  expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("pass");
  const toolRequests = test.requests.filter((request) => request.tools !== undefined);
  expect(toolRequests).toHaveLength(2);
  const [first, continuation] = toolRequests;
  expect(continuation?.signal).toBe(first?.signal);
  expect(continuation?.messages).toEqual([
    first?.messages[0],
    { role: "assistant", content: "", toolCalls: [call], chatReasoning: reasoning },
    { role: "tool", toolCallId: "call-original", name: "echo", content: "hi" },
  ]);
  expect(JSON.stringify(report)).not.toContain(reasoning.content);
});

it.each([
  ["wrong argument", [{ ...call, arguments: '{"text":"other"}' }]],
  ["multiple calls", [call, { ...call, callId: "call-extra" }]],
])("rejects %s without dispatching a continuation", async (_label, calls) => {
  const test = fixture({ calls });
  const report = await runSmoke(bound, test.adapter);
  expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("fail");
  expect(test.requests.filter((request) => request.tools !== undefined)).toHaveLength(1);
});

it.each(["unrelated response", "hi2", "hi_secret"])(
  "does not pass a tool round trip that returns %s instead of the echo result",
  async (reply) => {
    const test = fixture({ reply });
    const report = await runSmoke(bound, test.adapter);
    expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("fail");
  },
);

it("keeps untrusted tool-error content out of the public report", async () => {
  const secret = "untrusted-upstream-private-value";
  const test = fixture({
    onToolCall: () => {
      throw new ModelFailure("INVALID", secret);
    },
  });
  const report = await runSmoke(bound, test.adapter);
  expect(report.checks.find((check) => check.check === "tool_use")).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("INVALID"),
  });
  expect(report.checks.find((check) => check.check === "tool_use")).not.toHaveProperty(
    "failureCode",
  );
  expect(JSON.stringify(report)).not.toContain(secret);
  const setup = await runSmoke(bound, test.adapter, { safeDiagnostics: true });
  expect(setup.checks.find((check) => check.check === "tool_use")).toMatchObject({
    status: "fail",
    failureCode: "INVALID",
  });
  expect(JSON.stringify(setup)).not.toContain(secret);
});

it("does not expose an untrusted upstream model label in tool diagnostics", async () => {
  const secret = "untrusted-upstream-private-model-label";
  const test = fixture({ upstreamModel: secret });
  const report = await runSmoke(bound, test.adapter);
  expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("pass");
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("does not dispatch the tool result after original cancellation", async () => {
  const controller = new AbortController();
  const cause = new Error("original test cancellation");
  const test = fixture({ onToolCall: () => controller.abort(cause) });
  await expect(runSmoke(bound, test.adapter, { signal: controller.signal })).rejects.toBe(cause);
  expect(test.requests.filter((request) => request.tools !== undefined)).toHaveLength(1);
});

it("does not dispatch a continuation while the original request still owns capacity", async () => {
  const owner = new ModelCapacityOwner();
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { fixture: { provider: "fixture" } },
    ),
  );
  const binding = owner.bind({ kind: "model", name: "fixture" });
  let attempt: CapacityAttempt | undefined;
  const test = fixture({
    onToolCall: async () => {
      const request = owner.createRequest(binding, {
        purpose: "probe",
        demand: { kind: "token-free" },
      });
      attempt = await owner.acquire(request);
      expect(owner.markSent(attempt, {})).toBe(true);
    },
  });
  try {
    await expect(
      runSmoke(bound, test.adapter, { capacity: { owner, binding } }),
    ).rejects.toMatchObject({
      code: "TRANSPORT",
    });
    expect(test.requests.filter((request) => request.tools !== undefined)).toHaveLength(1);
    expect(owner.bindingSettled(binding)).toBe(false);
  } finally {
    if (attempt !== undefined) expect(owner.finish(attempt)).toBe(true);
    owner.close();
    await owner.drain();
  }
});

it.each<WireType>(["openai-chat-completions", "anthropic-messages"])(
  "rejects a contradictory completed response with a client tool call in the actual %s adapter",
  async (wire) => {
    const payload =
      wire === "openai-chat-completions"
        ? {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: "hi",
                  tool_calls: [
                    {
                      id: "call-original",
                      function: { name: "echo", arguments: call.arguments },
                    },
                  ],
                },
              },
            ],
          }
        : {
            stop_reason: "end_turn",
            content: [
              { type: "text", text: "hi" },
              { type: "tool_use", id: "call-original", name: "echo", input: { text: "hi" } },
            ],
          };
    const actual = capacityAdapter(wire, async () => Response.json(payload));
    await expect(
      actual.complete({ ...bound, wire }, { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "INVALID" });
  },
);

it("keeps an empty Chat tool-call array compatible with normal completion", async () => {
  const actual = capacityAdapter("openai-chat-completions", async () =>
    Response.json({
      choices: [{ finish_reason: "stop", message: { content: "hi", tool_calls: [] } }],
    }),
  );
  await expect(
    actual.complete(bound, { messages: [{ role: "user", content: "hi" }] }),
  ).resolves.toMatchObject({ text: "hi", finishReason: "stop", toolCalls: [] });
});

it("rejects a malformed Chat tool-call object on normal completion", async () => {
  const actual = capacityAdapter("openai-chat-completions", async () =>
    Response.json({
      choices: [
        { finish_reason: "stop", message: { content: "hi", tool_calls: { id: "invalid" } } },
      ],
    }),
  );
  await expect(
    actual.complete(bound, { messages: [{ role: "user", content: "hi" }] }),
  ).rejects.toMatchObject({ code: "INVALID" });
});

// WIKI-070: exercise the actual adapters without enabling hosted search.
it.each<WireType>(["anthropic-messages", "openai-responses"])(
  "preserves original private reasoning during an ordinary %s tool round trip",
  async (wire) => {
    type Item = { role?: string; type?: string; content?: unknown; [key: string]: unknown };
    type Body = { tools?: Item[]; messages?: Item[]; input?: Item[]; text?: unknown };
    const requests: Body[] = [];
    const thinking =
      wire === "anthropic-messages"
        ? {
            type: "thinking",
            thinking: "private-fixture-thinking",
            signature: "original-signature",
          }
        : {
            id: "reasoning-original",
            type: "reasoning",
            summary: [],
            encrypted_content: "private-fixture-thinking",
          };
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      const continuation =
        wire === "anthropic-messages"
          ? body.messages?.some(
              (item) =>
                Array.isArray(item.content) &&
                (item.content as Item[]).some((block) => block.type === "tool_result"),
            )
          : body.input?.some((item) => item.type === "function_call_output");
      const needsCall = body.tools !== undefined && !continuation;
      if (body.tools !== undefined) requests.push(body);
      if (continuation) {
        const blocks =
          wire === "anthropic-messages"
            ? body.messages?.find((item) => item.role === "assistant")?.content
            : body.input;
        if (
          !Array.isArray(blocks) ||
          !blocks.some((item) => JSON.stringify(item) === JSON.stringify(thinking))
        )
          return Response.json(
            { error: { message: "missing original reasoning" } },
            { status: 400 },
          );
      }
      if (wire === "anthropic-messages")
        return Response.json({
          model: "fixture",
          stop_reason: needsCall ? "tool_use" : "end_turn",
          content: needsCall
            ? [
                thinking,
                { type: "tool_use", id: "call-original", name: "echo", input: { text: "hi" } },
              ]
            : [{ type: "text", text: continuation ? "hi" : '{"ok":true}' }],
        });
      return Response.json({
        model: "fixture",
        status: "completed",
        output: needsCall
          ? [
              thinking,
              {
                id: "function-original",
                type: "function_call",
                call_id: "call-original",
                name: "echo",
                arguments: call.arguments,
              },
            ]
          : [
              {
                id: "message-original",
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: continuation ? "hi" : '{"ok":true}' }],
              },
            ],
      });
    };
    const actual = capacityAdapter(wire, fetchImpl);
    const adapter: WireAdapter = {
      wire,
      complete: actual.complete.bind(actual),
      async *stream() {
        yield { kind: "text-delta", text: "OK" };
        yield { kind: "finish", reason: "stop" };
      },
    };
    const report = await runSmoke({ ...bound, wire }, adapter);
    expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("pass");
    expect(requests).toHaveLength(2);
    expect(
      requests[0]?.tools?.some((tool) => tool.type === "web_search" || tool.name === "web_search"),
    ).toBe(false);
    expect(JSON.stringify(report)).not.toContain("private-fixture-thinking");
  },
);

it.each<WireType>(["openai-chat-completions", "anthropic-messages", "openai-responses"])(
  "sends the original call ID and tool result through the actual %s adapter",
  async (wire) => {
    type JsonMessage = { role?: string; type?: string; content?: unknown; [key: string]: unknown };
    type JsonBody = { tools?: unknown; messages?: JsonMessage[]; input?: JsonMessage[] };
    const requests: JsonBody[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as JsonBody;
      if (body.tools !== undefined) requests.push(body);
      const continuation =
        wire === "openai-responses"
          ? body.input?.some((item) => item.type === "function_call_output")
          : wire === "anthropic-messages"
            ? body.messages?.some(
                (item) =>
                  Array.isArray(item.content) &&
                  (item.content as JsonMessage[]).some((block) => block.type === "tool_result"),
              )
            : body.messages?.some((item) => item.role === "tool");
      const needsCall = body.tools !== undefined && !continuation;
      const text = continuation ? "hi" : '{"ok":true}';
      if (wire === "openai-chat-completions")
        return Response.json({
          model: "fixture",
          choices: [
            {
              finish_reason: needsCall ? "tool_calls" : "stop",
              message: needsCall
                ? {
                    reasoning_content: reasoning.content,
                    tool_calls: [
                      {
                        id: "call-original",
                        function: { name: "echo", arguments: call.arguments },
                      },
                    ],
                  }
                : { content: text },
            },
          ],
        });
      if (wire === "anthropic-messages")
        return Response.json({
          model: "fixture",
          stop_reason: needsCall ? "tool_use" : "end_turn",
          content: needsCall
            ? [{ type: "tool_use", id: "call-original", name: "echo", input: { text: "hi" } }]
            : [{ type: "text", text }],
        });
      return Response.json({
        model: "fixture",
        status: "completed",
        output: needsCall
          ? [
              {
                type: "function_call",
                call_id: "call-original",
                name: "echo",
                arguments: call.arguments,
              },
            ]
          : [{ type: "message", content: [{ type: "output_text", text }] }],
      });
    };
    const actual = capacityAdapter(wire, fetchImpl);
    const adapter: WireAdapter = {
      wire,
      complete: actual.complete.bind(actual),
      async *stream() {
        yield { kind: "text-delta", text: "OK" };
        yield { kind: "finish", reason: "stop" };
      },
    };
    const report = await runSmoke({ ...bound, wire }, adapter);
    expect(report.checks.find((check) => check.check === "tool_use")?.status).toBe("pass");
    expect(requests).toHaveLength(2);
    const second = requests[1];
    if (wire === "openai-chat-completions") {
      expect(second?.messages?.find((item) => item.role === "tool")).toMatchObject({
        tool_call_id: "call-original",
        content: "hi",
      });
      expect(second?.messages?.find((item) => item.role === "assistant")).toMatchObject({
        reasoning_content: reasoning.content,
      });
    } else if (wire === "anthropic-messages") {
      expect(second?.messages).toContainEqual({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-original", content: "hi" }],
      });
    } else {
      expect(second?.input).toContainEqual({
        type: "function_call_output",
        call_id: "call-original",
        output: "hi",
      });
    }
    expect(JSON.stringify(report)).not.toContain(reasoning.content);
  },
);
