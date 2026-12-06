import { expect, it } from "vitest";

import type { BoundModel, NeutralStreamEvent, WireType } from "../src/model/types.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

type Wire = Extract<WireType, "openai-chat-completions" | "openai-responses">;

function fixture(wire: Wire, argumentsText: string) {
  const bound: BoundModel = {
    alias: "precision-fixture",
    provider: "fixture",
    wire,
    model: "fixture",
    baseUrl: "https://fixture.invalid/v1",
    apiKey: "",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const response =
    wire === "openai-chat-completions"
      ? {
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: { name: "fixture", arguments: argumentsText },
                  },
                ],
              },
            },
          ],
        }
      : {
          status: "completed",
          output: [
            { type: "function_call", call_id: "call-1", name: "fixture", arguments: argumentsText },
          ],
        };
  return {
    bound,
    adapter: capacityAdapter(wire, async () => Response.json(response)),
  };
}

it.each([
  ["openai-chat-completions", '{"nested":[0.1234567890123456789]}'],
  ["openai-responses", '{"nested":[0.1234567890123456789]}'],
  ["openai-chat-completions", '{"value":1e-400}'],
  ["openai-responses", '{"value":-0}'],
  ["openai-responses", '{"x":0.1,"\\u0078":0.10000000000000001}'],
] as const)(
  "rejects lossy decimal precision before returning a %s tool call",
  async (wire, args) => {
    const { adapter, bound } = fixture(wire, args);
    await expect(
      adapter.complete(bound, { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({
      code: "INVALID",
    });
  },
);

it.each<Wire>(["openai-chat-completions", "openai-responses"])(
  "keeps normal decimal precision and number-like strings for %s",
  async (wire) => {
    const args = '{"nested":[0.1,1e3],"text":"0.1234567890123456789"}';
    const { adapter, bound } = fixture(wire, args);
    const result = await adapter.complete(bound, { messages: [{ role: "user", content: "hi" }] });
    expect(result.toolCalls).toMatchObject([{ name: "fixture", arguments: args }]);
  },
);

it("retains last-wins compatibility for duplicate keys and escaped spellings", async () => {
  const args = '{"\\u0078":0.10000000000000001,"x":0.1}';
  const { adapter, bound } = fixture("openai-chat-completions", args);
  const result = await adapter.complete(bound, { messages: [{ role: "user", content: "hi" }] });
  expect(result.toolCalls).toMatchObject([{ arguments: args }]);
});

it.each<Wire>(["openai-chat-completions", "openai-responses"])(
  "does not emit a lossy streamed tool call for %s",
  async (wire) => {
    const args = '{"n":0.1234567890123456789}';
    const { bound } = fixture(wire, args);
    const item = {
      type: "function_call",
      id: "item-1",
      call_id: "call-1",
      name: "fixture",
      arguments: args,
    };
    const frames =
      wire === "openai-chat-completions"
        ? [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-1",
                        function: { name: "fixture", arguments: args.slice(0, 15) },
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
                  delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(15) } }] },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          ]
        : [
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { status: "completed", output: [item] } },
          ];
    const text =
      frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
      (wire === "openai-chat-completions" ? "data: [DONE]\n\n" : "");
    const adapter = capacityAdapter(wire, async () => new Response(text));
    const events: NeutralStreamEvent[] = [];
    for await (const event of adapter.stream(bound, {
      messages: [{ role: "user", content: "hi" }],
    }))
      events.push(event);
    expect(events.filter((event) => event.kind === "tool-call")).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      kind: "finish",
      reason: "error",
      failure: { code: "INVALID" },
    });
  },
);
