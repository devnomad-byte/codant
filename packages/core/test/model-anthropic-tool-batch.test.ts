import { expect, it } from "vitest";

import type { BoundModel, NeutralMessage } from "../src/model/types.js";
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

it("sends consecutive Anthropic tool results in one user message before later guidance", async () => {
  const bodies: { messages: unknown[]; system?: string }[] = [];
  const adapter = capacityAdapter("anthropic-messages", async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as { messages: unknown[]; system?: string });
    return Response.json({
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "done" }],
    });
  });
  const messages: NeutralMessage[] = [
    { role: "user", content: "Please inspect both files." },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { callId: "a", name: "read_file", arguments: '{"path":"a"}' },
        { callId: "b", name: "read_file", arguments: '{"path":"b"}' },
      ],
    },
    { role: "tool", toolCallId: "a", name: "read_file", content: "first" },
    { role: "system", content: "Post-tool hook notice" },
    { role: "tool", toolCallId: "b", name: "read_file", content: "second" },
    { role: "user", content: "Continue with this guidance." },
  ];
  const original = JSON.stringify(messages);
  const result = await adapter.complete(bound, { messages });
  expect(result.finishReason).toBe("stop");
  expect(bodies[0]?.system).toBe("Post-tool hook notice");
  expect(bodies[0]?.messages.slice(-2)).toEqual([
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "a", content: "first" },
        { type: "tool_result", tool_use_id: "b", content: "second" },
      ],
    },
    { role: "user", content: "Continue with this guidance." },
  ]);
  expect(JSON.stringify(messages)).toBe(original);
});

it("places tool images after all results even when a hook inserts a system message", async () => {
  const bodies: { messages: { role: string; content: unknown }[] }[] = [];
  const adapter = capacityAdapter("anthropic-messages", async (_url, init) => {
    bodies.push(
      JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] },
    );
    return Response.json({
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "done" }],
    });
  });
  const image = {
    type: "image" as const,
    mime: "image/png" as const,
    dataB64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  await adapter.complete(
    { ...bound, capabilities: ["vision"] },
    {
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { callId: "a", name: "view", arguments: "{}" },
            { callId: "b", name: "read", arguments: "{}" },
          ],
        },
        { role: "tool", toolCallId: "a", name: "view", content: "image", images: [image] },
        { role: "system", content: "Post-tool hook notice" },
        { role: "tool", toolCallId: "b", name: "read", content: "second" },
      ],
    },
  );
  const output = bodies[0]?.messages ?? [];
  expect(output).toHaveLength(3);
  expect(output[1]?.content).toEqual([
    { type: "tool_result", tool_use_id: "a", content: "image" },
    { type: "tool_result", tool_use_id: "b", content: "second" },
  ]);
  expect(output[2]?.content).toEqual([
    expect.objectContaining({ type: "text" }),
    { type: "image", source: { type: "base64", media_type: image.mime, data: image.dataB64 } },
  ]);
});
