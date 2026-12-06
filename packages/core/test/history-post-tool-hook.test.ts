import { expect, it } from "vitest";

import { buildRetainedTail64K } from "../src/ant/compact-enhanced.js";
import { ensurePairing, envelopesOf } from "../src/ant/history-manager.js";
import { microcompact } from "../src/ant/microcompact.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import {
  createPostToolHook,
  normalizeHistory,
  projectHistory,
} from "../src/context/history-view.js";
import { buildRequestView } from "../src/context/request-view.js";
import { skillContextMessage } from "../src/context/skill-context.js";
import type { BoundModel, NeutralMessage, ToolCallBlock } from "../src/model/types.js";
import { SkillExecution } from "../src/skills/execution.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

type ToolMessage = Extract<NeutralMessage, { role: "tool" }>;

const firstCall: ToolCallBlock = { callId: "a", name: "view", arguments: "{}" };
const secondCall: ToolCallBlock = { callId: "b", name: "read", arguments: "{}" };
const calls = [firstCall, secondCall];
const image = {
  type: "image" as const,
  mime: "image/png" as const,
  dataB64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  model: "fixture",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 128_000,
  capabilities: ["vision"],
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};

function history(hookText = "hook"): {
  raw: NeutralMessage[];
  assistant: Extract<NeutralMessage, { role: "assistant" }>;
  first: ToolMessage;
  hook: Extract<NeutralMessage, { role: "system" }>;
  second: ToolMessage;
} {
  const assistant: Extract<NeutralMessage, { role: "assistant" }> = {
    role: "assistant",
    content: "",
    toolCalls: calls,
  };
  const first: ToolMessage = {
    role: "tool",
    toolCallId: "a",
    name: "view",
    content: "first",
    images: [image],
  };
  const hook = createPostToolHook(firstCall, hookText, first);
  const second: ToolMessage = { role: "tool", toolCallId: "b", name: "read", content: "second" };
  return {
    raw: [{ role: "user", content: "inspect both" }, assistant, first, hook, second],
    assistant,
    first,
    hook,
    second,
  };
}

it("keeps original history and sends both actual results before image and clipped hook", async () => {
  const value = history("long hook ".repeat(5000));
  const original = JSON.stringify(value.raw);
  const batch = normalizeHistory(value.raw)[1];
  if (batch === undefined) throw new Error("tool batch missing");
  expect(batch.messages).toEqual([value.assistant, value.first, value.hook, value.second]);
  expect(batch.messages[1]).toBe(value.first);
  expect(batch.messages[2]).toBe(value.hook);
  expect(batch.sources).toBe(4);
  expect(batch.repaired).toBe(0);
  const view = buildRequestView({ bound, castePrompt: "fixture", history: value.raw });
  expect(view.repaired).toBe(0);
  const assistantIndex = view.request.messages.indexOf(value.assistant);
  expect(view.request.messages.slice(assistantIndex, assistantIndex + 3)).toEqual([
    value.assistant,
    value.first,
    value.second,
  ]);
  expect(view.request.messages[assistantIndex + 3]?.role).toBe("system");
  expect(view.request.messages[assistantIndex + 3]).not.toBe(value.hook);

  let body: { messages: { role: string; tool_call_id?: string; content?: unknown }[] } | undefined;
  const adapter = capacityAdapter("openai-chat-completions", async (_url, init) => {
    body = JSON.parse(String(init?.body)) as typeof body;
    return Response.json({
      model: "fixture",
      choices: [{ finish_reason: "stop", message: { content: "done" } }],
    });
  });
  await adapter.complete(bound, view.request);
  const wire = body?.messages ?? [];
  const firstIndex = wire.findIndex(
    (message) => message.role === "tool" && message.tool_call_id === "a",
  );
  expect(firstIndex).toBeGreaterThan(0);
  expect(wire[firstIndex + 1]).toMatchObject({
    role: "tool",
    tool_call_id: "b",
    content: "second",
  });
  expect(wire[firstIndex + 2]?.role).toBe("user");
  expect(wire[firstIndex + 3]?.role).toBe("system");
  expect(JSON.stringify(value.raw)).toBe(original);
});

it("sends the same projected batch as one Anthropic tool-result message", async () => {
  const value = history();
  const view = buildRequestView({ bound, castePrompt: "fixture", history: value.raw });
  let body: { messages: { role: string; content: unknown }[] } | undefined;
  const adapter = capacityAdapter("anthropic-messages", async (_url, init) => {
    body = JSON.parse(String(init?.body)) as typeof body;
    return Response.json({
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "done" }],
    });
  });
  await adapter.complete({ ...bound, wire: "anthropic-messages" }, view.request);
  const wire = body?.messages ?? [];
  const index = wire.findIndex((message) => message.role === "assistant");
  expect(wire[index + 1]).toEqual({
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "a", content: "first" },
      { type: "tool_result", tool_use_id: "b", content: "second" },
    ],
  });
  expect(wire[index + 2]).toMatchObject({
    role: "user",
    content: [
      expect.objectContaining({ type: "text" }),
      { type: "image", source: { type: "base64", media_type: image.mime, data: image.dataB64 } },
    ],
  });
});

it("treats unbranded, mismatched, duplicate and intervening messages as boundaries", () => {
  const value = history();
  const unknown: ToolMessage = {
    role: "tool",
    toolCallId: "unknown",
    name: "read",
    content: "other",
  };
  const wrongName: ToolMessage = { ...value.second, name: "another" };
  const cases: NeutralMessage[][] = [
    [value.assistant, value.first, { ...value.hook }, value.second],
    [
      value.assistant,
      value.first,
      createPostToolHook(firstCall, "unconfirmed", undefined),
      value.second,
    ],
    [value.assistant, value.first, value.hook, unknown, value.second],
    [value.assistant, value.first, value.hook, value.first, value.second],
    [value.assistant, value.first, value.hook, wrongName, value.second],
    [value.assistant, value.first, value.hook, { role: "user", content: "new turn" }, value.second],
    [
      value.assistant,
      value.first,
      value.hook,
      { role: "assistant", content: "new turn" },
      value.second,
    ],
  ];
  for (const candidate of cases) {
    const firstBatch = normalizeHistory(candidate)[0];
    if (firstBatch === undefined) throw new Error("tool batch missing");
    expect(firstBatch.repaired).toBe(1);
    expect(firstBatch.messages).not.toContain(value.second);
    expect(firstBatch.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "b",
      content: expect.stringContaining("未知"),
    });
  }
});

it("preserves the host identity through the real stale-skill projection", () => {
  const skillCall: ToolCallBlock = { callId: "skill", name: "load_skill", arguments: "{}" };
  const assistant: NeutralMessage = {
    role: "assistant",
    content: "",
    toolCalls: [skillCall, secondCall],
  };
  const content = skillContextMessage({
    version: 1,
    source: "skill-context",
    kind: "tool",
    name: "sample",
    scope: "project",
    skillId: "a".repeat(64),
    sourceVersion: "b".repeat(64),
    resourceVersion: "c".repeat(64),
    resourceBase: "skill-relative",
    path: "SKILL.md",
    offset: 0,
    totalBytes: 6,
    nextOffset: 6,
    text: "secret",
    note: "",
    action: "load_skill",
    status: "loaded",
  }).content;
  const first: ToolMessage = { role: "tool", toolCallId: "skill", name: "load_skill", content };
  const hook = createPostToolHook(skillCall, "hook", first);
  const second: ToolMessage = { role: "tool", toolCallId: "b", name: "read", content: "second" };
  const skills = new SkillExecution({
    workspaceRoot: "D:/fixture",
    getConfig: () => undefined,
    getScene: () => undefined,
    readContext: { owner: new ToolReadOwner(), scope: {}, assertCurrent: () => {} },
  });
  const projected = skills.projectHistory([assistant, first, hook, second]);
  expect(projected[1]).not.toBe(first);
  expect(projected[1]).toMatchObject({
    role: "tool",
    content: expect.stringContaining('"status":"disabled"'),
  });
  expect(normalizeHistory(projected)[0]).toMatchObject({ repaired: 0, sources: 4 });
});

it("retains pairing through the actual microcompact tool projection", () => {
  const value = history();
  const large: ToolMessage = { ...value.first, content: "x".repeat(6000) };
  const hook = createPostToolHook(firstCall, "hook", large);
  const input: NeutralMessage[] = [
    value.assistant,
    large,
    hook,
    value.second,
    ...Array.from({ length: 5 }, (_, index): NeutralMessage => ({
      role: "assistant",
      content: `later ${index}`,
    })),
  ];
  const result = microcompact(input, 0.8);
  if (result === undefined) throw new Error("microcompact did not clear the long result");
  expect(result.clearedResults).toBe(1);
  expect(result.history[1]).not.toBe(large);
  expect(normalizeHistory(result.history)[0]).toMatchObject({ repaired: 0, sources: 4 });
  expect(large.content).toHaveLength(6000);
});

it("keeps the original complete batch in Session compaction and model-only projections", () => {
  const value = history();
  const envelopes = envelopesOf(value.raw);
  const tail = buildRetainedTail64K(envelopes);
  expect(tail.map((item) => item.message)).toEqual([
    value.raw[0],
    value.assistant,
    value.first,
    value.second,
  ]);
  expect(tail[1]).toBe(envelopes[1]);
  expect(tail[2]).toBe(envelopes[2]);
  expect(tail[3]).toBe(envelopes[4]);
  expect(projectHistory(value.raw, 100_000).history).toEqual([
    value.raw[0],
    value.assistant,
    value.first,
    value.second,
    value.hook,
  ]);
  const projected = [...envelopes];
  expect(ensurePairing(projected).repaired).toBe(0);
  expect(projected.map((item) => item.message)).toEqual([
    value.raw[0],
    value.assistant,
    value.first,
    value.second,
    value.hook,
  ]);
  expect(envelopes.map((item) => item.message)).toEqual(value.raw);
});
