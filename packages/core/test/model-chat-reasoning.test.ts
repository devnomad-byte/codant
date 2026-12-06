import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatCompletionsAdapter } from "../src/model/chat.js";
import type { BoundModel, NeutralMessage, NeutralResult, ToolSpec } from "../src/model/types.js";
import { stripSearchCalls } from "../src/model/types.js";
import { appendModelStep } from "../src/ant/model-step.js";
import { collectStream } from "../src/ant/scout.js";
import { TurnEmitter } from "../src/ant/events.js";
import { envelope, loadFromFile } from "../src/ant/history-manager.js";
import { recordOf } from "../src/ant/history-record.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import { microcompact } from "../src/ant/microcompact.js";
import { buildRequestView } from "../src/context/request-view.js";
import { buildCompactRequest } from "../src/context/compact-request.js";
import { estimateMessage, withinItemLimit } from "../src/context/estimate.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";
import type { ModelCapacityReference } from "../src/model/client.js";

// Only HTTP is substituted. No commands, credentials or native sandbox run.
// The disk case creates one owned directory, only appends and retains it.
const deny = () => {
  throw new Error("External IO is forbidden in the Chat reasoning fixture");
};
vi.mock("node:child_process", () => ({
  spawn: () => deny(),
  exec: () => deny(),
  execFile: () => deny(),
  spawnSync: () => deny(),
  execSync: () => deny(),
  execFileSync: () => deny(),
  fork: () => deny(),
}));
const references: ModelCapacityReference[] = [];
const bodies: { messages: Record<string, unknown>[] }[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", deny);
});
afterEach(async () => {
  const originals = references.splice(0);
  const snapshots = originals.map(({ owner }) => owner.snapshot());
  try {
    await Promise.all(originals.map(({ owner }) => owner.drain()));
    for (const [index, { owner }] of originals.entries()) {
      expect(snapshots[index]?.requests).toHaveLength(0);
      expect(snapshots[index]?.bodies).toEqual({ count: 0, bytes: 0 });
      expect(owner.hasActiveWork).toBe(false);
    }
  } finally {
    bodies.length = 0;
    vi.unstubAllGlobals();
  }
});

const bound: BoundModel = {
  alias: "reasoning-fixture",
  provider: "fixture",
  baseUrl: "https://reasoning.invalid/v1",
  wire: "openai-chat-completions",
  model: "thinking-fixture",
  apiKey: "",
  contextWindow: 32768,
  maxOutputTokens: 1024,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 1000,
};
const tools: ToolSpec[] = [
  { name: "fixture_read", parameters: { type: "object", properties: {} } },
];
const call = { callId: "fixture_call", name: "fixture_read", arguments: "{}" };
const toolResult: NeutralMessage = {
  role: "tool",
  toolCallId: call.callId,
  name: call.name,
  content: "read result",
};
const emitter = () => new TurnEmitter("fixture-session", "fixture-turn", undefined);
function response(reasoning: string, useTool = false, finish?: string): Response {
  return Response.json({
    model: bound.model,
    choices: [
      {
        message: {
          role: "assistant",
          content: useTool ? "" : "visible answer",
          reasoning_content: reasoning,
          ...(useTool
            ? {
                tool_calls: [
                  {
                    id: call.callId,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  },
                ],
              }
            : {}),
        },
        finish_reason: finish ?? (useTool ? "tool_calls" : "stop"),
      },
    ],
    usage: { prompt_tokens: 16, completion_tokens: 8 },
  });
}
function adapter(reply: () => Response) {
  const capacity = fixtureCapacity();
  const reference = capacity(bound);
  references.push(reference);
  return new ChatCompletionsAdapter(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected actual serialized Chat body");
    bodies.push(JSON.parse(init.body) as (typeof bodies)[number]);
    return reply();
  }, capacity);
}
function record(result: NeutralResult, history: NeutralMessage[]) {
  appendModelStep(result, history);
  if (result.toolCalls.length > 0) history.push(toolResult);
}

describe("WIKI119 Chat reasoning continuity", () => {
  it("round-trips exact ordinary, non-tool and empty reasoning in assistant order without private source fields", async () => {
    const values = ["原始推理\n下一步：回复 🐜", "PRIVATE-REASONING-final", ""];
    let index = 0;
    const model = adapter(() => response(values[index] ?? "done", index++ !== 1));
    const history: NeutralMessage[] = [{ role: "user", content: "first task" }];
    for (let turn = 0; turn < values.length; turn++) {
      if (turn === 2) history.push({ role: "user", content: "next task" });
      const result = await model.complete(bound, { messages: history, tools });
      expect(result.chatReasoning?.content).toBe(values[turn]);
      record(result, history);
    }
    await model.complete(bound, { messages: history, tools });
    expect(
      bodies
        .at(-1)
        ?.messages.filter((x) => x.role === "assistant")
        .map((x) => x.reasoning_content),
    ).toEqual(values);
    expect(JSON.stringify(bodies.at(-1))).not.toContain("chatReasoning");
    expect(JSON.stringify(bodies.at(-1))).not.toContain("reasoning.invalid");
  });

  it("collects successful fragmented SSE reasoning and replays it through the same real Chat body", async () => {
    const reasoning = ["收到消息：", "完整中文 🐜\n", "先确认，再回复"];
    const chunks = [
      ...reasoning.map((text) => ({ choices: [{ delta: { reasoning_content: text } }] })),
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: call.callId,
                  function: { name: call.name, arguments: call.arguments },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 16, completion_tokens: 8 },
      },
    ];
    const raw = new TextEncoder().encode(
      chunks.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("") + "data: [DONE]\n\n",
    );
    let first = true;
    const model = adapter(() => {
      if (!first) return response("next");
      first = false;
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset === raw.length) controller.close();
            else {
              controller.enqueue(raw.subarray(offset, offset + 7));
              offset = Math.min(offset + 7, raw.length);
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const history: NeutralMessage[] = [{ role: "user", content: "stream task" }];
    const result = await collectStream(
      model.stream(bound, { messages: history, tools }),
      emitter(),
      bound.model,
      history,
    );
    expect(result.reasoning).toBe(reasoning.join(""));
    expect(result.chatReasoning?.content).toBe(result.reasoning);
    expect(result.finishReason).toBe("tool_use");
    record(result, history);
    await model.complete(bound, { messages: history, tools });
    expect(bodies.at(-1)?.messages.find((x) => x.role === "assistant")?.reasoning_content).toBe(
      reasoning.join(""),
    );
  });

  it("does not replay a private block to a changed provider, endpoint, model or wire", async () => {
    const model = adapter(() => response("PRIVATE-REASONING-source"));
    const history: NeutralMessage[] = [{ role: "user", content: "source task" }];
    record(await model.complete(bound, { messages: history, tools }), history);
    for (const changed of [
      { ...bound, provider: "other" },
      { ...bound, baseUrl: "https://other.invalid/v1" },
      { ...bound, model: "other" },
      { ...bound, wire: "openai-responses" as const },
    ]) {
      await model.complete(changed, { messages: history, tools });
      expect(bodies.at(-1)?.messages.find((x) => x.role === "assistant")).not.toHaveProperty(
        "reasoning_content",
      );
    }
    expect(
      (history[1] as Extract<NeutralMessage, { role: "assistant" }>).chatReasoning?.content,
    ).toBe("PRIVATE-REASONING-source");
  });

  it("persists and normally restores new reasoning without modifying raw bytes or inventing legacy state", async () => {
    const model = adapter(() => response("PRIVATE-REASONING-disk\n完整 🐜"));
    const history: NeutralMessage[] = [
      { role: "user", content: "legacy question" },
      { role: "assistant", content: "legacy answer" },
      { role: "user", content: "new question" },
    ];
    record(await model.complete(bound, { messages: history, tools }), history);
    const dir = await mkdtemp(join(process.env.CODANT_REASONING_TEST_ROOT ?? tmpdir(), "history-"));
    const sessionId = randomUUID();
    const writer = new SessionHistoryWriter(dir, sessionId);
    try {
      await writer.append(
        history
          .map((message) => {
            const item = envelope(message, message.role);
            return JSON.stringify(recordOf(message, message.role, item));
          })
          .join("\n") + "\n",
      );
    } finally {
      await writer.drain();
    }
    expect(writer.hasUnconfirmedWork).toBe(false);
    const before = await readFile(join(dir, sessionId + ".jsonl"));
    const restored = (await loadFromFile(dir, sessionId)).map((item) => item.message);
    expect(restored).toHaveLength(history.length);
    expect(restored[1]).not.toHaveProperty("chatReasoning");
    expect(restored.at(-1)).toEqual(history.at(-1));
    await model.complete(bound, { messages: restored, tools });
    expect(bodies.at(-1)?.messages.at(-1)?.reasoning_content).toBe(
      "PRIVATE-REASONING-disk\n完整 🐜",
    );
    expect(await readFile(join(dir, sessionId + ".jsonl"))).toEqual(before);
  });

  it("charges complete reasoning, keeps retained tool batches intact and excludes private text from summary input", async () => {
    const privateText = "PRIVATE-REASONING-budget";
    const model = adapter(() => response(privateText, true));
    const original: NeutralMessage[] = [{ role: "user", content: "task" }];
    record(await model.complete(bound, { messages: original, tools }), original);
    const assistant = original[1] as Extract<NeutralMessage, { role: "assistant" }>;
    expect(estimateMessage(assistant)).toBeGreaterThan(
      estimateMessage({
        role: "assistant",
        content: assistant.content,
        ...(assistant.toolCalls === undefined ? {} : { toolCalls: assistant.toolCalls }),
      }),
    );
    const search = {
      ...assistant,
      searchCalls: [
        {
          callId: "search",
          wire: bound.wire,
          status: "completed" as const,
          action: { type: "search" as const },
        },
      ],
    };
    expect(stripSearchCalls(search)).toMatchObject({
      chatReasoning: assistant.chatReasoning,
      toolCalls: assistant.toolCalls,
    });
    const history: NeutralMessage[] = [{ role: "user", content: "task" }];
    for (let i = 0; i < 5; i++)
      history.push(
        { ...search, toolCalls: [{ ...call, callId: `call_${i}` }] },
        { ...toolResult, toolCallId: `call_${i}`, content: "old output ".repeat(2000) },
      );
    const raw = JSON.stringify(history);
    const micro = microcompact(history, 0.99, 1);
    expect(micro?.clearedResults).toBeGreaterThan(0);
    expect(
      micro?.history
        .filter((x) => x.role === "assistant")
        .every((x) => x.chatReasoning?.content === privateText),
    ).toBe(true);
    expect(JSON.stringify(buildCompactRequest(bound, "summarize", history))).not.toContain(
      privateText,
    );
    expect(JSON.stringify(history)).toBe(raw);
    if (assistant.chatReasoning === undefined || original[0] === undefined)
      throw new Error("The original successful response must retain its reasoning source");
    const huge = {
      ...assistant,
      chatReasoning: { ...assistant.chatReasoning, content: "推理".repeat(20000) },
    };
    expect(withinItemLimit(huge)).toBe(false);
    const clipped = buildRequestView({
      bound,
      castePrompt: "fixture",
      history: [original[0], huge, toolResult],
      tools,
    });
    expect(
      clipped.request.messages.some(
        (x) => x.role === "tool" || (x.role === "assistant" && x.toolCalls?.length),
      ),
    ).toBe(false);
    expect(huge.chatReasoning.content).toHaveLength(40000);
  });

  it("does not mark a length-limited result or incomplete stream protocol as a complete replay block", async () => {
    const limited = adapter(() => response("partial reasoning", false, "length"));
    const result = await limited.complete(bound, { messages: [{ role: "user", content: "task" }] });
    expect(result.finishReason).toBe("length");
    expect(result.chatReasoning).toBeUndefined();
    const broken = adapter(
      () =>
        new Response('data: {"choices":[{"delta":{"reasoning_content":"partial"}}]}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const history: NeutralMessage[] = [{ role: "user", content: "task" }];
    await expect(
      collectStream(broken.stream(bound, { messages: history }), emitter(), bound.model, history),
    ).rejects.toThrow();
    expect(history.every((x) => x.role !== "assistant" || x.chatReasoning === undefined)).toBe(
      true,
    );
  });
});
