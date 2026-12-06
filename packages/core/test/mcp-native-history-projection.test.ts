import { expect, it, vi } from "vitest";

import {
  projectAuditMessage,
  projectMcpCall,
  projectPersistedMessage,
  registerMcpCall,
} from "../src/ant/mcp-audit.js";
import { recordOf } from "../src/ant/history-record.js";
import { registerMcpCalls } from "../src/ant/mcp-round.js";
import { assertModelStep, recordFailedModelStep } from "../src/ant/model-step.js";
import { messageOfEnvelope } from "../src/ant/history-manager.js";
import { TaskContext } from "../src/ant/task-context.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import type { SessionEntry, SessionManagerDeps } from "../src/ant/session-types.js";
import type { HookEngine } from "../src/hooks.js";
import { antMailRecord } from "../src/context/ant-mail-context.js";
import {
  userFileBaseMessage,
  withUserFileProjection,
} from "../src/context/user-file-projection.js";
import { hydrateImageMessages } from "../src/ant/image-history.js";
import { ImageFiles } from "../src/ant/image-files.js";
import type { SessionGuidanceSource } from "../src/context/session-guidance-schema.js";
import { modelViewSchema } from "../src/context/model-view-schema.js";
import { buildRequestView } from "../src/context/request-view.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import { MCP_REDACTED_NATIVE_BLOCK } from "../src/model/native-search.js";
import { ResponsesNativeState } from "../src/model/responses-native.js";
import type {
  BoundModel,
  NativeSearchPayload,
  NeutralMessage,
  NeutralResult,
  WireType,
} from "../src/model/types.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

const secret = "MCP_PRIVATE_FIXTURE_9472";
const known = { id: "record-one", createdAt: 1 };
const source = {
  provider: "fixture",
  endpoint: "https://fixture.invalid/v1/messages",
  model: "fixture",
};
const call = () => ({
  callId: "call-one",
  name: "mcp__fixture__query",
  arguments: JSON.stringify({ token: secret, query: "public" }),
});

function native(wire: NativeSearchPayload["wire"]): NativeSearchPayload {
  return {
    version: 1,
    wire,
    source,
    replayable: true,
    stopReason: "tool_use",
    blocks:
      wire === "anthropic-messages"
        ? [
            { type: "thinking", thinking: "private", signature: "original" },
            {
              type: "tool_use",
              id: "call-one",
              name: "mcp__fixture__query",
              input: { token: secret, query: "public" },
            },
          ]
        : [
            { type: "reasoning", id: "reasoning-one", summary: [], encrypted_content: "opaque" },
            {
              type: "function_call",
              id: "function-one",
              call_id: "call-one",
              name: "mcp__fixture__query",
              arguments: call().arguments,
            },
          ],
    tools: [{ type: "function", name: "mcp__fixture__query" }],
  };
}

function message(
  wire: NativeSearchPayload["wire"],
): Extract<NeutralMessage, { role: "assistant" }> {
  const tool = call();
  registerMcpCall(tool, createMcpProjection([secret]));
  return {
    role: "assistant",
    content: "Searching",
    toolCalls: [tool],
    nativeSearch: native(wire),
    searchCalls: [
      {
        callId: "search-one",
        wire,
        status: "completed",
        action: { type: "search", query: "public" },
        results: [],
      },
    ],
  };
}

it.each<NativeSearchPayload["wire"]>(["anthropic-messages", "openai-responses"])(
  "protects MCP arguments inside %s native history without altering the original",
  (wire) => {
    const original = message(wire);
    const before = JSON.stringify(original);
    const projected = projectPersistedMessage(original);
    const record = recordOf(original, "assistant", known);
    expect(JSON.stringify(projected)).not.toContain(secret);
    expect(JSON.stringify(record)).not.toContain(secret);
    expect(JSON.stringify(original)).toBe(before);
    expect(projected).toMatchObject({
      role: "assistant",
      content: "Searching",
      searchCalls: original.searchCalls,
      nativeSearch: { replayable: false, blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }] },
    });
    if (projected.role !== "assistant") throw new Error("expected assistant");
    expect(projected.nativeSearch?.tools).toBeUndefined();
    expect(projected.toolCalls?.[0]?.arguments).toContain("[redacted]");
    expect(projectAuditMessage(original)).toMatchObject({
      nativeSearch: { replayable: false, blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }] },
    });
  },
);

it.each<NativeSearchPayload["wire"]>(["anthropic-messages", "openai-responses"])(
  "protects a partial %s MCP block even without a completed call",
  (wire) => {
    const original: NeutralMessage = {
      role: "assistant",
      content: "",
      nativeSearch: { ...native(wire), replayable: false },
    };
    const projected = projectPersistedMessage(original);
    expect(JSON.stringify(recordOf(original, "assistant", known))).not.toContain(secret);
    expect(projected).toMatchObject({
      nativeSearch: { replayable: false, blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }] },
    });
  },
);

it("keeps search-only native history intact and recognizes incomplete unknown calls", () => {
  const search: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: {
      ...native("anthropic-messages"),
      tools: undefined,
      blocks: [
        {
          type: "server_tool_use",
          id: "search-one",
          name: "web_search",
          input: { query: "public" },
        },
      ],
    },
  };
  expect(projectPersistedMessage(search)).toBe(search);
  const unknown: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: {
      ...native("openai-responses"),
      tools: undefined,
      blocks: [{ type: "function_call", arguments: secret }],
    },
  };
  expect(JSON.stringify(projectPersistedMessage(unknown))).not.toContain(secret);
});

it("blocks an unnamed partial before context budgeting can discard it", () => {
  const { stopReason: _stopReason, ...partial } = native("openai-responses");
  void _stopReason;
  const original: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: {
      ...partial,
      tools: undefined,
      replayable: false,
      blocks: [{ type: "function_call", id: "incomplete", name: "", arguments: secret }],
    },
  };
  const projected = projectPersistedMessage(original);
  expect(JSON.stringify(projected)).not.toContain(secret);
  expect(() =>
    buildRequestView({
      bound: { contextWindow: 1024, maxOutputTokens: 128 },
      castePrompt: "safe",
      history: [{ role: "user", content: "task" }, projected],
      tools: [],
    }),
  ).toThrow("本轮未完成");
});

it("does not treat mailbox messages or host-recorded guidance as a new user turn", () => {
  const protectedMessage = projectPersistedMessage(message("anthropic-messages"));
  const mail = antMailRecord({
    id: "a9d902a0-81bb-4a45-83a5-8b7c07d22821",
    from: "one",
    to: "two",
    content: "please continue",
    deliveryMode: "trigger",
    sentAt: 1,
  });
  const guidance: NeutralMessage = { role: "user", content: "adjust this task" };
  const item = {
    id: "guidance",
    createdAt: 2,
    source: "user" as const,
    message: guidance,
    guidance: {} as SessionGuidanceSource,
  };
  messageOfEnvelope(item);
  const copiedGuidance = messageOfEnvelope(item, { ...guidance });
  for (const followup of [mail, guidance, copiedGuidance])
    expect(() =>
      buildRequestView({
        bound: { contextWindow: 1024, maxOutputTokens: 128 },
        castePrompt: "safe",
        history: [{ role: "user", content: "task" }, protectedMessage, followup],
        tools: [],
      }),
    ).toThrow("本轮未完成");
});

it("preserves guidance identity through file and image projections", async () => {
  const guidance: Extract<NeutralMessage, { role: "user" }> = {
    role: "user",
    content: "adjust",
    contentParts: [{ type: "text", text: "adjust" }],
  };
  const item = {
    id: "guidance",
    createdAt: 2,
    source: "user" as const,
    message: guidance,
    guidance: {} as SessionGuidanceSource,
  };
  messageOfEnvelope(item);
  const fromFiles = withUserFileProjection(userFileBaseMessage(guidance), []);
  const hydrated = await hydrateImageMessages([guidance], "fixture", undefined, {
    files: new ImageFiles(),
    scope: {},
  });
  for (const followup of [fromFiles, ...hydrated])
    expect(() =>
      buildRequestView({
        bound: { contextWindow: 1024, maxOutputTokens: 128 },
        castePrompt: "safe",
        history: [
          { role: "user", content: "task" },
          projectPersistedMessage(message("anthropic-messages")),
          followup,
        ],
        tools: [],
      }),
    ).toThrow("本轮未完成");
});

it("stops task and session compaction before any model or history write", async () => {
  const protectedMessage = projectPersistedMessage(message("anthropic-messages"));
  const history: NeutralMessage[] = [{ role: "user", content: "task" }, protectedMessage];
  const before = JSON.stringify(history);
  const bind = vi.fn();
  const project = vi.fn((items: readonly NeutralMessage[]) => [...items]);
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "anthropic-messages",
    model: "fixture",
    baseUrl: "https://fixture.invalid",
    apiKey: "",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const task = new TaskContext({
    history,
    modelClient: { bind },
    bound,
    budgetOwner: undefined,
    taskId: "task",
    rootTaskId: "root",
    store: undefined,
    signal: undefined,
    assertCurrent: () => undefined,
    project,
    emitter: {},
  } as unknown as ConstructorParameters<typeof TaskContext>[0]);
  await expect(task.prepare({ bound, castePrompt: "safe", tools: [] })).rejects.toThrow(
    "本轮未完成",
  );
  expect(project).not.toHaveBeenCalled();
  const entry = {
    session: { id: "fixture", history },
    scout: {},
    persistedMessages: history.length,
  } as unknown as SessionEntry;
  const deps = { modelClient: { bind } } as unknown as SessionManagerDeps;
  const compactor = new SessionCompaction(
    deps,
    () => entry,
    new AbortController().signal,
    () => undefined,
    undefined,
    {} as HookEngine,
  );
  await expect(
    compactor.compact("fixture", undefined, { manual: true, boundModel: bound }),
  ).rejects.toThrow("本轮未完成");
  expect(bind).not.toHaveBeenCalled();
  expect(JSON.stringify(history)).toBe(before);
});

it("sanitizes an untrusted marker-shaped partial with extra fields", () => {
  const original: NeutralMessage = {
    role: "assistant",
    content: "",
    nativeSearch: {
      ...native("anthropic-messages"),
      replayable: false,
      blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK, complete: true, hidden: secret }],
    },
  };
  const projected = projectPersistedMessage(original);
  expect(JSON.stringify(projected)).not.toContain(secret);
  expect(projected).toMatchObject({
    nativeSearch: {
      blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }],
      replayable: false,
    },
  });
});

it("keeps the protected marker compatible with the existing strict model-view schema", () => {
  const original = message("anthropic-messages");
  const projected = projectPersistedMessage(original);
  const parsed = modelViewSchema.parse({
    version: 2,
    kind: "codant-model-view",
    sessionId: "fixture-session",
    createdAt: 1,
    sourceSnapshot: "fixture-session.arc-1.jsonl",
    input: { algorithm: "sha256-json-v1", hash: "a".repeat(64), messageCount: 1 },
    history: [{ ...known, source: "assistant", message: projected }],
  });
  expect(JSON.stringify(parsed)).not.toContain(secret);
});

it.each<WireType>(["anthropic-messages", "openai-responses"])(
  "refuses an unfinished protected %s continuation before network, while permitting a new user turn",
  async (wire) => {
    const fetch = vi.fn(async () =>
      Response.json(
        wire === "anthropic-messages"
          ? { model: "fixture", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }
          : {
              model: "fixture",
              status: "completed",
              output: [
                {
                  id: "m",
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "ok" }],
                },
              ],
            },
      ),
    );
    const adapter = capacityAdapter(wire, fetch);
    const bound: BoundModel = {
      alias: "fixture",
      provider: "fixture",
      wire,
      model: "fixture",
      baseUrl: "https://fixture.invalid/v1",
      apiKey: "",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    };
    const protectedMessage = projectPersistedMessage(message(wire));
    const messages: NeutralMessage[] = [
      { role: "user", content: "first task" },
      protectedMessage,
      { role: "tool", toolCallId: "call-one", name: "mcp__fixture__query", content: "result" },
    ];
    await expect(adapter.complete(bound, { messages })).rejects.toMatchObject({ code: "INVALID" });
    await expect(async () => {
      for await (const event of adapter.stream(bound, { messages })) void event;
    }).rejects.toMatchObject({ code: "INVALID" });
    expect(fetch).not.toHaveBeenCalled();
    await adapter.complete(bound, {
      messages: [...messages, { role: "user", content: "new question" }],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("rejects sensitive MCP calls before execution when their original native block is required", () => {
  const original = message("anthropic-messages");
  const result: NeutralResult = {
    text: original.content,
    toolCalls: original.toolCalls ?? [],
    nativeSearch: original.nativeSearch,
    usage: {},
    finishReason: "tool_use",
    model: "fixture",
  };
  const history: NeutralMessage[] = [{ role: "user", content: "run" }];
  expect(() => assertModelStep(result, history)).toThrow("本轮工具未执行");
  expect(history.some((entry) => entry.role === "tool" && entry.content.includes("未执行"))).toBe(
    true,
  );
  expect(JSON.stringify(history.map((entry) => projectPersistedMessage(entry)))).not.toContain(
    secret,
  );
  const audited: NeutralMessage[] = [original];
  recordFailedModelStep(result, audited, "not executed", false);
  expect(audited.filter((entry) => entry.role === "assistant")).toHaveLength(1);
  expect(audited.some((entry) => entry.role === "tool" && entry.content.includes("未执行"))).toBe(
    true,
  );
});

it("keeps harmless provider JSON bytes and allows the original MCP tool call", () => {
  const harmless = {
    callId: "call-one",
    name: "mcp__fixture__query",
    arguments: '{ "query" : "hello" }',
  };
  registerMcpCall(harmless, createMcpProjection([secret]));
  const result: NeutralResult = {
    text: "",
    toolCalls: [harmless],
    nativeSearch: {
      ...native("openai-responses"),
      blocks: [
        {
          type: "function_call",
          id: "function-one",
          call_id: harmless.callId,
          name: harmless.name,
          arguments: harmless.arguments,
        },
      ],
    },
    usage: {},
    finishReason: "tool_use",
    model: "fixture",
  };
  const projected = projectAuditMessage({
    role: "assistant",
    content: "",
    toolCalls: [harmless],
    nativeSearch: result.nativeSearch,
  });
  if (projected.role !== "assistant") throw new Error("expected assistant");
  expect(projected.toolCalls?.[0]?.arguments).toBe(harmless.arguments);
  expect(projected.nativeSearch).toBe(result.nativeSearch);
  expect(projectAuditMessage(projected)).toMatchObject({ nativeSearch: result.nativeSearch });
  expect(() => assertModelStep(result, [])).not.toThrow();
});

it("protects an actual partial Responses search and unnamed tool collector", () => {
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "openai-responses",
    model: "fixture",
    baseUrl: "https://fixture.invalid/v1",
    apiKey: "",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const state = new ResponsesNativeState(bound, "https://fixture.invalid/v1/responses");
  state.accept({
    type: "response.output_item.added",
    output_index: 0,
    item: {
      id: "search",
      type: "web_search_call",
      status: "in_progress",
      action: { type: "search" },
    },
  });
  state.accept({
    type: "response.output_item.added",
    output_index: 1,
    item: { id: "partial", type: "function_call", name: "", arguments: "" },
  });
  state.accept({
    type: "response.function_call_arguments.delta",
    output_index: 1,
    item_id: "partial",
    delta: '{"token":"' + secret,
  });
  const partial = state.snapshot(false);
  expect(partial).toBeDefined();
  if (partial === undefined) throw new Error("expected partial native state");
  expect(JSON.stringify(partial)).toContain(secret);
  const record = recordOf(
    { role: "assistant", content: "", nativeSearch: partial },
    "assistant",
    known,
  );
  expect(JSON.stringify(record)).not.toContain(secret);
});

it("preserves harmless nested and escaped JSON without conflating separate object keys", () => {
  const args =
    '{ "nested": [{"query":"a,b:{x} \\"quoted\\""},{"query":"ok"}], "\\u006bey":"unicode" }';
  const item = { callId: "safe", name: "mcp__fixture__query", arguments: args };
  registerMcpCall(item, createMcpProjection([secret]));
  expect(projectMcpCall(item).arguments).toBe(args);
});

it("does not retain duplicate keys or credentials hidden in overwritten JSON values", () => {
  const encodedSecret = "\\u004d" + secret.slice(1);
  const raw = '{"nested":[{"qu\\u0065ry":"' + encodedSecret + '","query":"ok"}]}';
  const item = { callId: "duplicate", name: "mcp__fixture__query", arguments: raw };
  registerMcpCall(item, createMcpProjection([secret]));
  expect(projectMcpCall(item).arguments).toBe('{"nested":[{"query":"ok"}]}');
});

it("does not persist credentials hidden in numeric literals or their normalized form", () => {
  const original = {
    callId: "number-one",
    name: "mcp__fixture__query",
    arguments: '{"value":1e3}',
  };
  registerMcpCall(original, createMcpProjection(["1e3"]));
  expect(projectMcpCall(original).arguments).toBe('{"value":1000}');
  const normalized = { ...original, callId: "number-two" };
  registerMcpCall(normalized, createMcpProjection(["1000"]));
  expect(projectMcpCall(normalized).arguments).toBe("");
});

it.each([
  ['{"value":9007199254740993}', '{"value":9007199254740992}'],
  ['{"value":0.123456789012345678901}', '{"value":0.12345678901234568}'],
  ['{"value":1e-400}', '{"value":0}'],
])("does not replay a number whose parsed value changes: %s", (raw, canonical) => {
  const item = { callId: "number", name: "mcp__fixture__query", arguments: raw };
  registerMcpCall(item, createMcpProjection([]));
  expect(projectMcpCall(item).arguments).toBe(canonical);
  expect(() =>
    assertModelStep(
      {
        text: "",
        toolCalls: [item],
        nativeSearch: native("openai-responses"),
        usage: {},
        finishReason: "tool_use",
        model: "fixture",
      },
      [],
    ),
  ).toThrow("本轮工具未执行");
});

it("allows equivalent finite decimal notation without changing provider bytes", () => {
  const args = '{ "amount": 1.2300e2, "ratio": 0.125 }';
  const item = { callId: "decimal", name: "mcp__fixture__query", arguments: args };
  registerMcpCall(item, createMcpProjection([]));
  expect(projectMcpCall(item).arguments).toBe(args);
  expect(() =>
    assertModelStep(
      {
        text: "",
        toolCalls: [item],
        nativeSearch: native("openai-responses"),
        usage: {},
        finishReason: "tool_use",
        model: "fixture",
      },
      [],
    ),
  ).not.toThrow();
});

it("never trusts matching anonymous MCP arguments as a safe native continuation", () => {
  const item = { callId: "anonymous", name: "mcp__unknown__query", arguments: '{"x":1}' };
  registerMcpCall(item);
  expect(projectMcpCall(item).arguments).toBe(item.arguments);
  const result: NeutralResult = {
    text: "",
    toolCalls: [item],
    nativeSearch: native("openai-responses"),
    usage: {},
    finishReason: "tool_use",
    model: "fixture",
  };
  expect(() => assertModelStep(result, [])).toThrow("本轮工具未执行");
  expect(
    projectAuditMessage({
      role: "assistant",
      content: "",
      toolCalls: [item],
      nativeSearch: result.nativeSearch,
    }),
  ).toMatchObject({
    nativeSearch: { replayable: false, blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }] },
  });
});

it("hides an unadopted model-proposed MCP call before events or history", () => {
  const item = {
    callId: "unconfirmed",
    name: "mcp__unknown__query",
    arguments: '{"value":"' + secret + '"}',
  };
  registerMcpCalls([item], { tools: [], selections: new Map(), projections: new Map() });
  expect(projectMcpCall(item).arguments).toBe("");
  expect(
    JSON.stringify(
      recordOf({ role: "assistant", content: "", toolCalls: [item] }, "assistant", known),
    ),
  ).not.toContain(secret);
});
