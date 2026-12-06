import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ChatCompletionsAdapter } from "../src/model/chat.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import {
  ModelFailure,
  type BoundModel,
  type NeutralResult,
  type NeutralStreamEvent,
  type ToolSpec,
} from "../src/model/types.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";

// The adapter uses the provided in-memory fetch only. No filesystem, credentials,
// network, native helper, or external command is part of this fixture.
const deniedProcess = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External process forbidden in this fixture");
  }),
);
vi.mock("node:child_process", () => ({
  spawn: deniedProcess,
  spawnSync: deniedProcess,
  exec: deniedProcess,
  execSync: deniedProcess,
  execFile: deniedProcess,
  execFileSync: deniedProcess,
  fork: deniedProcess,
}));

const references: ModelCapacityReference[] = [];
const deniedNetwork = vi.fn((): never => {
  throw new Error("Unexpected global fetch in this fixture");
});
beforeEach(() => {
  deniedProcess.mockClear();
  deniedNetwork.mockClear();
  vi.stubGlobal("fetch", deniedNetwork);
});
afterEach(async () => {
  const originals = references.splice(0);
  try {
    await Promise.all(originals.map(({ owner }) => owner.drain()));
    for (const { owner } of originals) {
      try {
        expect(owner.snapshot().requests).toHaveLength(0);
        expect(owner.snapshot().bodies).toEqual({ count: 0, bytes: 0 });
        expect(owner.hasActiveWork).toBe(false);
      } finally {
        owner.close();
      }
    }
    expect(deniedNetwork).not.toHaveBeenCalled();
    expect(deniedProcess).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

const bound: BoundModel = {
  alias: "incomplete-tool-batch",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 32_768,
  maxOutputTokens: 4096,
  retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 1000,
};
const tools: ToolSpec[] = [
  { name: "first_tool", parameters: { type: "object", properties: {} } },
  { name: "second_tool", parameters: { type: "object", properties: {} } },
];
const firstArguments = '{"path":"valid-fixture-marker"}';
const secondArguments = '{"path":"second-valid-marker"}';
const secret = "PRIVATE-PARTIAL-ARGUMENT-SENTINEL";
const untrustedToolName = `second_tool\u001b[31m${secret}`;
const incompleteArguments = `{"path":"${secret}"`;
const request = {
  messages: [{ role: "user" as const, content: "fixture task" }],
  tools,
};

function wireCalls(invalid: boolean) {
  return [
    {
      id: "call-first",
      type: "function",
      function: { name: "first_tool", arguments: firstArguments },
    },
    {
      id: "call-second",
      type: "function",
      function: {
        name: invalid ? untrustedToolName : "second_tool",
        arguments: invalid ? incompleteArguments : secondArguments,
      },
    },
  ];
}

function completion(invalid: boolean): Response {
  return Response.json({
    model: bound.model,
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: { role: "assistant", content: null, tool_calls: wireCalls(invalid) },
      },
    ],
    usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
  });
}

function stream(invalid: boolean): Response {
  const second = invalid ? incompleteArguments : secondArguments;
  const split = Math.floor(second.length / 2);
  const frames = [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call-first",
                function: { name: "first_tool", arguments: firstArguments },
              },
              {
                index: 1,
                id: "call-second",
                function: {
                  name: invalid ? untrustedToolName : "second_tool",
                  arguments: second.slice(0, split),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 1, function: { arguments: second.slice(split) } }] },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
    },
  ];
  const text =
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function fixture(streaming: boolean, invalid: boolean) {
  const capacity = fixtureCapacity();
  references.push(capacity(bound));
  const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    expect(String(url)).toBe(`${bound.baseUrl}/chat/completions`);
    expect(init?.method).toBe("POST");
    expect(typeof init?.body).toBe("string");
    expect((JSON.parse(init?.body as string) as { stream: boolean }).stream).toBe(streaming);
    return streaming ? stream(invalid) : completion(invalid);
  });
  return { adapter: new ChatCompletionsAdapter(fetch, capacity), fetch };
}

function expectIncompleteDiagnostic(failure: unknown): void {
  expect(failure).toBeInstanceOf(ModelFailure);
  const error = failure as ModelFailure;
  expect(error.code).toBe("INVALID");
  expect(error.message).toContain("模型返回的工具参数不是完整 JSON");
  expect(error.message).toContain("可能是输出额度不足或模型格式错误");
  expect(error.message).toContain("本次响应的本地工具批次未派发");
  expect(error.message).toContain("max_output_tokens");
  expect(error.message).toContain("未自动重试");
  expect(error.message).not.toContain(secret);
  expect(error.message).not.toContain("\u001b");
  expect(error.message).not.toContain(incompleteArguments);
  expect(error.message).not.toContain(firstArguments);
}

const expectedCalls = [
  { callId: "call-first", name: "first_tool", arguments: firstArguments },
  { callId: "call-second", name: "second_tool", arguments: secondArguments },
];

it("complete rejects an entire mixed tool batch with an actionable non-disclosing error", async () => {
  const fx = fixture(false, true);
  let result: NeutralResult | undefined;
  let failure: unknown;
  try {
    result = await fx.adapter.complete(bound, request);
  } catch (error) {
    failure = error;
  }
  expectIncompleteDiagnostic(failure);
  expect(result).toBeUndefined();
  expect(fx.fetch).toHaveBeenCalledTimes(1);
});

it("stream never publishes any tool call from a mixed invalid batch", async () => {
  const fx = fixture(true, true);
  const events: NeutralStreamEvent[] = [];
  for await (const event of fx.adapter.stream(bound, request)) events.push(event);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
  const terminal = events.at(-1);
  expect(terminal).toMatchObject({ kind: "finish", reason: "error" });
  expectIncompleteDiagnostic(terminal?.kind === "finish" ? terminal.failure : undefined);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
});

it("complete returns both original calls when the entire batch is valid", async () => {
  const fx = fixture(false, false);
  const result = await fx.adapter.complete(bound, request);
  expect(result.finishReason).toBe("tool_use");
  expect(result.toolCalls).toEqual(expectedCalls);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
});

it("stream publishes both calls after the complete valid batch", async () => {
  const fx = fixture(true, false);
  const events: NeutralStreamEvent[] = [];
  for await (const event of fx.adapter.stream(bound, request)) events.push(event);
  expect(events.filter((event) => event.kind === "tool-call")).toEqual(
    expectedCalls.map((call) => ({ kind: "tool-call", call })),
  );
  expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
  expect(fx.fetch).toHaveBeenCalledTimes(1);
});
