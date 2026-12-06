import { expect, it, vi } from "vitest";

import { ImageFiles } from "../src/ant/image-files.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { collectStream, ReadFileState } from "../src/ant/scout.js";
import { runWorkerMessage } from "../src/ant/worker-message.js";
import { McpOutputGuard, McpOutputFailure } from "../src/ant/mcp-output-guard.js";
import { projectPersistedMessage } from "../src/ant/mcp-audit.js";
import type { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import type { McpProjection } from "../src/mcp/redaction.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  BoundModel,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolSpec,
} from "../src/model/types.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

const secret = "fixture_mcp_secret_9472";
const dynamicSecret = "fixture_password_5319";
const mcpName = "mcp__fixture__read";
const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture-model",
  apiKey: "fixture-model-key",
  baseUrl: "https://fixture.invalid/v1",
  contextWindow: 32_768,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const tool: ToolSpec = { name: mcpName, parameters: { type: "object", properties: {} } };
const readTool: ToolSpec = { name: "read_file", parameters: { type: "object", properties: {} } };
const selection = {
  server: "fixture",
  rawTool: "read",
  connectionId: "connection",
  catalogRevision: "catalog",
  schemaEpoch: 1,
};

function chatStream(deltas: readonly Record<string, unknown>[], finish = "stop"): Response {
  const frames = deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] }));
  frames.push({
    choices: [{ delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  } as (typeof frames)[number]);
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function fixture(
  responses: readonly (() => Response)[],
  options: {
    caste?: "worker" | "scout";
    mcpDeclared?: boolean;
    guarded?: boolean;
    outputProjections?: () => readonly McpProjection[];
    observeOutputProjections?: (
      listener: (projection: McpProjection | undefined) => void,
    ) => () => void;
    stream?: () => AsyncIterable<NeutralStreamEvent>;
    onEvent?: (event: SessionEvent) => void;
    wire?: BoundModel["wire"];
  } = {},
) {
  const requests: Record<string, unknown>[] = [];
  const events: SessionEvent[] = [];
  const projection = createMcpProjection([secret]);
  const calls = vi.fn<(name: string, args: string) => Promise<{ output: string }>>(async () => ({
    output: "fixture tool result",
  }));
  const selectedBound = { ...bound, wire: options.wire ?? bound.wire };
  const chatAdapter = capacityAdapter(bound.wire, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const response = responses[requests.length - 1];
    if (response === undefined) throw new Error("unexpected model request");
    return response();
  });
  const adapter =
    options.stream !== undefined
      ? { stream: options.stream }
      : options.wire === undefined
        ? chatAdapter
        : {
            async *stream(): AsyncGenerator<NeutralStreamEvent> {
              yield { kind: "text-delta", text: "other wire works" };
              yield { kind: "finish", reason: "stop" };
            },
          };
  const model = {
    bind: async () => selectedBound,
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }),
  } as unknown as ModelClient;
  const withMcp = options.mcpDeclared ?? true;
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
    caste: options.caste ?? "worker",
    imageFiles: new ImageFiles(),
    imageDirectory: "RAM",
    imageScope: {},
    modelClient: model,
    budgetOwner: undefined,
    maxToolRounds: 2,
    readFileState: new ReadFileState(),
    memory: undefined,
    memoryWorkspaceRoot: "RAM",
    getMode: () => "confirm",
    tools: { writeDomainContext: () => undefined } as unknown as WorkerToolExecution,
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => "fixture",
    toolSpecs: async () => ({
      tools: withMcp ? [tool, readTool] : [readTool],
      selections: new Map(withMcp ? [[mcpName, selection]] : []),
      projections: new Map(withMcp ? [[mcpName, projection]] : []),
    }),
    outputProjections:
      options.outputProjections ?? (() => (options.guarded === false ? [] : [projection])),
    ...(options.observeOutputProjections === undefined
      ? {}
      : { observeOutputProjections: options.observeOutputProjections }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (items: readonly NeutralMessage[]) => [...items],
    observeSkillRequest: () => [],
    gitContext: async () => undefined,
    depositSkillTrail: () => undefined,
    executeTool: calls,
  } as unknown as Parameters<typeof runWorkerMessage>[0];
  const run = () =>
    runWorkerMessage(
      deps,
      input,
      new TurnEmitter("fixture", "turn", {
        emit: (event) => {
          events.push(event);
          options.onEvent?.(event);
        },
      }),
    );
  return { input, events, requests, calls, run, projection };
}

it.each(["worker", "scout"] as const)(
  "blocks split known credentials before any %s output, without dispatching tools",
  async (caste) => {
    const f = fixture(
      [
        () =>
          chatStream([
            { content: "partial answer " },
            { reasoning_content: secret.slice(0, 10) },
            { reasoning_content: secret.slice(10) },
          ]),
      ],
      { caste, mcpDeclared: caste === "worker" },
    );
    await expect(f.run()).rejects.toThrow(/疑似敏感/u);
    expect(f.calls).not.toHaveBeenCalled();
    expect(
      f.events.filter(
        (event) => event.type === "model/text-delta" || event.type === "model/reasoning-delta",
      ),
    ).toEqual([]);
    expect(JSON.stringify([f.events, f.input.history])).not.toContain(secret);
    expect(f.input.history.map((message) => message.role)).toEqual(["user", "system"]);
  },
);

it("releases safe buffered events in order and preserves a previous no-tool reasoning turn", async () => {
  const longText = "字".repeat(4097);
  const f = fixture([
    () =>
      chatStream([
        { reasoning_content: "first thought" },
        { content: longText },
        { reasoning_content: " second thought" },
      ]),
    () => chatStream([{ reasoning_content: "next thought" }, { content: "next answer" }]),
  ]);
  expect((await f.run()).reply).toBe(longText);
  const first = f.events.filter(
    (event) => event.type === "model/text-delta" || event.type === "model/reasoning-delta",
  );
  expect(first.map((event) => event.type)).toEqual([
    "model/reasoning-delta",
    "model/text-delta",
    "model/text-delta",
    "model/text-delta",
    "model/reasoning-delta",
  ]);
  expect(first.every((event) => (event.delta?.length ?? 0) <= 2048)).toBe(true);
  expect(
    first
      .filter((event) => event.type === "model/text-delta")
      .map((event) => event.delta)
      .join(""),
  ).toBe(longText);
  f.input.text = "follow up";
  expect((await f.run()).reply).toBe("next answer");
  const messages = f.requests[1]?.messages as { role: string; reasoning_content?: string }[];
  expect(messages.find((message) => message.role === "assistant")?.reasoning_content).toBe(
    "first thought second thought",
  );
});

it("checks a newly proposed MCP password before displaying or dispatching its tool call", async () => {
  const f = fixture([
    () =>
      chatStream(
        [
          { reasoning_content: `will use ${dynamicSecret}` },
          {
            tool_calls: [
              {
                index: 0,
                id: "call-one",
                type: "function",
                function: { name: mcpName, arguments: JSON.stringify({ password: dynamicSecret }) },
              },
            ],
          },
        ],
        "tool_calls",
      ),
  ]);
  await expect(f.run()).rejects.toThrow(/疑似敏感/u);
  expect(f.calls).not.toHaveBeenCalled();
  expect(JSON.stringify([f.events, f.input.history])).not.toContain(dynamicSecret);
  expect(f.input.history.map((message) => message.role)).toEqual(["user", "system"]);
});

it.each(["safe thought", ""])(
  "does not execute an MCP call when its original arguments cannot be safely replayed with reasoning",
  async (reasoning) => {
    const f = fixture([
      () =>
        chatStream(
          [
            { reasoning_content: reasoning },
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call-one",
                  type: "function",
                  function: {
                    name: mcpName,
                    arguments: JSON.stringify({ password: dynamicSecret }),
                  },
                },
              ],
            },
          ],
          "tool_calls",
        ),
    ]);
    await expect(f.run()).rejects.toThrow(/疑似敏感/u);
    expect(f.calls).not.toHaveBeenCalled();
    expect(JSON.stringify([f.events, f.input.history])).not.toContain(dynamicSecret);
  },
);

it("blocks known MCP credentials inside an unrelated local tool argument", async () => {
  const f = fixture([
    () =>
      chatStream(
        [
          { reasoning_content: "read the file" },
          {
            tool_calls: [
              {
                index: 0,
                id: "call-one",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: secret }) },
              },
            ],
          },
        ],
        "tool_calls",
      ),
  ]);
  await expect(f.run()).rejects.toThrow(/疑似敏感/u);
  expect(f.calls).not.toHaveBeenCalled();
  expect(JSON.stringify([f.events, f.input.history])).not.toContain(secret);
});

it("checks connections added while an already protected request is in flight", async () => {
  const added = "fixture_new_connection_6284";
  const original = createMcpProjection([secret]);
  let current = [original];
  const f = fixture(
    [
      () => {
        current = [original, createMcpProjection([added])];
        return chatStream([{ content: added }]);
      },
    ],
    { mcpDeclared: false, outputProjections: () => current },
  );
  await expect(f.run()).rejects.toThrow(/疑似敏感/u);
  expect(f.events.filter((event) => event.type === "model/text-delta")).toEqual([]);
  expect(JSON.stringify([f.events, f.input.history])).not.toContain(added);
});

it("blocks a same-batch password repeated in a different MCP field or another tool", async () => {
  for (const second of [
    {
      index: 0,
      id: "call-one",
      type: "function",
      function: {
        name: mcpName,
        arguments: JSON.stringify({ password: dynamicSecret, note: dynamicSecret }),
      },
    },
    {
      index: 1,
      id: "call-two",
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: dynamicSecret }) },
    },
  ]) {
    const calls =
      second.index === 0
        ? [second]
        : [
            {
              index: 0,
              id: "call-one",
              type: "function",
              function: { name: mcpName, arguments: JSON.stringify({ password: dynamicSecret }) },
            },
            second,
          ];
    const f = fixture([
      () =>
        chatStream([{ reasoning_content: "safe reasoning" }, { tool_calls: calls }], "tool_calls"),
    ]);
    await expect(f.run()).rejects.toThrow(/疑似敏感/u);
    expect(f.calls).not.toHaveBeenCalled();
    expect(JSON.stringify([f.events, f.input.history])).not.toContain(dynamicSecret);
  }
});

it("keeps a prior successful MCP result and never repeats it when its password appears in the next response", async () => {
  const f = fixture([
    () =>
      chatStream(
        [
          {
            tool_calls: [
              {
                index: 0,
                id: "call-one",
                type: "function",
                function: { name: mcpName, arguments: JSON.stringify({ password: dynamicSecret }) },
              },
            ],
          },
        ],
        "tool_calls",
      ),
    () =>
      chatStream([
        { reasoning_content: `the prior value was ${dynamicSecret}` },
        { content: "unsafe answer" },
      ]),
  ]);
  await expect(f.run()).rejects.toThrow(/疑似敏感/u);
  expect(f.calls).toHaveBeenCalledTimes(1);
  expect(f.requests).toHaveLength(2);
  expect(f.input.history.filter((message) => message.role === "tool")).toHaveLength(1);
  expect(JSON.stringify([f.events, f.input.history.map(projectPersistedMessage)])).not.toContain(
    dynamicSecret,
  );
});

it("recognizes common escaped spellings without exposing the credential", () => {
  const guard = new McpOutputGuard([createMcpProjection(["abc"])]);
  const result: NeutralResult = {
    text: "\\u0061bc",
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  };
  expect(() => guard.assertSafe(result)).toThrow(McpOutputFailure);
  expect(() => guard.assertSafe({ ...result, text: "C:\\Tools\\Notes" })).not.toThrow();
});

it("leaves the existing no-MCP stream incremental", async () => {
  const events: SessionEvent[] = [];
  let release!: () => void;
  let first!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = new Promise<void>((resolve) => {
    first = resolve;
  });
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    yield { kind: "text-delta", text: "first" };
    await waiting;
    yield { kind: "finish", reason: "stop" };
  }
  const task = collectStream(
    stream(),
    new TurnEmitter("fixture", "turn", {
      emit: (event) => {
        events.push(event);
        first();
      },
    }),
    "fixture",
  );
  await seen;
  expect(events[0]?.delta).toBe("first");
  release();
  expect((await task).text).toBe("first");
});

it("does not publish or persist buffered model content when a protected stream is cancelled", async () => {
  const controller = new AbortController();
  const events: SessionEvent[] = [];
  const history: NeutralMessage[] = [];
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    yield { kind: "reasoning-delta", text: secret };
    controller.abort(new Error("fixture cancelled"));
    controller.signal.throwIfAborted();
  }
  await expect(
    collectStream(
      stream(),
      new TurnEmitter("fixture", "turn", { emit: (event) => events.push(event) }),
      "fixture",
      history,
      undefined,
      { guard: new McpOutputGuard([createMcpProjection([secret])]), signal: controller.signal },
    ),
  ).rejects.toThrow("fixture cancelled");
  expect(events).toEqual([]);
  expect(history.map((item) => item.role)).toEqual(["system"]);
  expect(JSON.stringify(history)).not.toContain(secret);
});

/** A synchronous, in-memory Manager observer; the Worker still owns the actual model loop. */
function projectionSource(initial: readonly McpProjection[] = []) {
  let current = [...initial];
  const listeners = new Set<(projection: McpProjection | undefined) => void>();
  return {
    capture: () => current,
    observe: (listener: (projection: McpProjection | undefined) => void) => {
      listeners.add(listener);
      for (const projection of current) listener(projection);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (projection: McpProjection | undefined) => {
      if (projection !== undefined) current.push(projection);
      for (const listener of [...listeners]) listener(projection);
    },
    remove: () => {
      current = [];
    },
    count: () => listeners.size,
  };
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("keeps an initially unconnected Chat stream incremental and unregisters its observer", async () => {
  const source = projectionSource();
  const first = latch(),
    finish = latch();
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: "live prefix" };
      await finish.promise;
      yield { kind: "finish", reason: "stop" };
    },
    onEvent(event) {
      if (event.type === "model/text-delta") first.release();
    },
  });
  const running = f.run();
  try {
    await Promise.race([
      first.promise,
      running.then(() => {
        throw new Error("missing live delta");
      }),
    ]);
    expect(source.count()).toBe(1);
    expect(
      f.events.some((event) => event.type === "model/text-delta" && event.delta === "live prefix"),
    ).toBe(true);
    finish.release();
    expect((await running).reply).toBe("live prefix");
    expect(source.count()).toBe(0);
  } finally {
    finish.release();
    await running.catch(() => undefined);
  }
});

it("retains a newly connected projection after removal and checks it across already displayed text", async () => {
  const value = "fixture_dynamic_prefix_secret_4351";
  const source = projectionSource();
  const first = latch(),
    finish = latch();
  const prefix = value.slice(0, 12);
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: prefix };
      await finish.promise;
      yield { kind: "text-delta", text: value.slice(prefix.length) };
      yield { kind: "finish", reason: "stop" };
    },
    onEvent(event) {
      if (event.type === "model/text-delta") first.release();
    },
  });
  const running = f.run();
  try {
    await Promise.race([
      first.promise,
      running.then(() => {
        throw new Error("missing live prefix");
      }),
    ]);
    source.publish(createMcpProjection([value]));
    source.remove();
    finish.release();
    await expect(running).rejects.toThrow();
    expect(f.calls).not.toHaveBeenCalled();
    expect(
      f.events.some((event) => event.type === "model/text-delta" && event.delta === prefix),
    ).toBe(true);
    expect(JSON.stringify([f.events, f.input.history])).not.toContain(value);
    expect(source.count()).toBe(0);
  } finally {
    finish.release();
    await running.catch(() => undefined);
  }
});

it("stops remaining buffered text when a projection arrives synchronously during publication", async () => {
  const value = "fixture_reentrant_secret_5627";
  const source = projectionSource([createMcpProjection(["existing_fixture_secret"])]);
  const prefix = "x".repeat(2048);
  let added = false;
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: prefix + value };
      yield { kind: "finish", reason: "stop" };
    },
    onEvent(event) {
      if (!added && event.type === "model/text-delta") {
        added = true;
        source.publish(createMcpProjection([value]));
      }
    },
  });
  await expect(f.run()).rejects.toThrow();
  expect(added).toBe(true);
  expect(f.calls).not.toHaveBeenCalled();
  expect(JSON.stringify([f.events, f.input.history])).not.toContain(value);
  expect(source.count()).toBe(0);
});

it("reports already displayed content when the final emitted piece triggers a connection", async () => {
  const value = "fixture_already_visible_6931";
  const source = projectionSource();
  let added = false;
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: value };
      yield { kind: "finish", reason: "stop" };
    },
    onEvent(event) {
      if (!added && event.type === "model/text-delta") {
        added = true;
        source.publish(createMcpProjection([value]));
      }
    },
  });
  await expect(f.run()).rejects.toThrow(/已.*(?:显示|展示|记录)|无法撤回/u);
  expect(f.events.some((event) => event.type === "model/text-delta" && event.delta === value)).toBe(
    true,
  );
  expect(f.calls).not.toHaveBeenCalled();
  expect(source.count()).toBe(0);
});

it("fails closed and unregisters when a dynamic projection is unconfirmed", async () => {
  const source = projectionSource();
  let sent = false;
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: "visible prefix" };
      yield { kind: "text-delta", text: "must not publish" };
      yield { kind: "finish", reason: "stop" };
    },
    onEvent(event) {
      if (!sent && event.type === "model/text-delta") {
        sent = true;
        source.publish(undefined);
      }
    },
  });
  await expect(f.run()).rejects.toThrow();
  expect(JSON.stringify(f.events)).not.toContain("must not publish");
  expect(f.calls).not.toHaveBeenCalled();
  expect(source.count()).toBe(0);
});

it("unregisters the observer when the original Chat stream fails", async () => {
  const source = projectionSource();
  const f = fixture([], {
    mcpDeclared: false,
    outputProjections: source.capture,
    observeOutputProjections: source.observe,
    async *stream() {
      yield { kind: "text-delta", text: "visible prefix" };
      throw new Error("fixture stream failed");
    },
  });
  await expect(f.run()).rejects.toThrow();
  expect(f.calls).not.toHaveBeenCalled();
  expect(source.count()).toBe(0);
});

it("keeps the completed result and pairs the later undispatched call when a new projection blocks the batch", async () => {
  const value = "fixture_between_tools_secret_2184";
  const source = projectionSource();
  let added = false;
  const f = fixture(
    [
      () =>
        chatStream(
          [
            { content: value },
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call-first",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"first.txt"}' },
                },
                {
                  index: 1,
                  id: "call-second",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"second.txt"}' },
                },
              ],
            },
          ],
          "tool_calls",
        ),
    ],
    {
      mcpDeclared: false,
      outputProjections: source.capture,
      observeOutputProjections: source.observe,
      onEvent(event) {
        if (!added && event.type === "tool/completed" && event.tool === "read_file") {
          added = true;
          source.publish(createMcpProjection([value]));
        }
      },
    },
  );
  await expect(f.run()).rejects.toThrow();
  expect(added).toBe(true);
  expect(f.calls).toHaveBeenCalledTimes(1);
  expect(f.calls.mock.calls[0]?.[1]).toBe('{"path":"first.txt"}');
  const tools = f.input.history.filter((message) => message.role === "tool");
  expect(tools.map((message) => message.toolCallId)).toEqual(["call-first", "call-second"]);
  expect(tools[0]).toMatchObject({ name: "read_file", content: "fixture tool result" });
  expect(tools[1]?.name).toBe("read_file");
  expect(tools[1]?.content).toMatch(/未(?:派发|执行)/u);
  expect(f.events.filter((event) => event.type === "tool/started")).toHaveLength(1);
  expect(source.count()).toBe(0);
});

it("finishes a started tool with a failure event when a projection arrives synchronously", async () => {
  const value = "fixture_during_tool_started_3715";
  const source = projectionSource();
  let added = false;
  const f = fixture(
    [
      () =>
        chatStream(
          [
            { content: value },
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call-started",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"fixture.txt"}' },
                },
              ],
            },
          ],
          "tool_calls",
        ),
    ],
    {
      mcpDeclared: false,
      outputProjections: source.capture,
      observeOutputProjections: source.observe,
      onEvent(event) {
        if (!added && event.type === "tool/started" && event.tool === "read_file") {
          added = true;
          source.publish(createMcpProjection([value]));
        }
      },
    },
  );
  await expect(f.run()).rejects.toThrow();
  expect(added).toBe(true);
  expect(f.calls).not.toHaveBeenCalled();
  const started = f.events.filter((event) => event.type === "tool/started");
  const completed = f.events.filter((event) => event.type === "tool/completed");
  expect(started).toHaveLength(1);
  expect(completed).toHaveLength(1);
  expect(completed[0]).toMatchObject({ tool: "read_file", isError: true });
  const firstStarted = started[0],
    firstCompleted = completed[0];
  if (firstStarted === undefined || firstCompleted === undefined)
    throw new Error("Expected original started and completed events");
  expect(firstCompleted.seq).toBeGreaterThan(firstStarted.seq);
  expect(completed[0]?.result).toMatch(/未(?:派发|执行)/u);
  const tools = f.input.history.filter((message) => message.role === "tool");
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ toolCallId: "call-started", name: "read_file" });
  expect(tools[0]?.content).toMatch(/未(?:派发|执行)/u);
  expect(source.count()).toBe(0);
});

it.each(["anthropic-messages", "openai-responses"] as const)(
  "does not query Chat-only protection for %s",
  async (wire) => {
    const capture = vi.fn((): readonly McpProjection[] => {
      throw new Error("must not be called");
    });
    const f = fixture([], { wire, mcpDeclared: false, outputProjections: capture });
    expect((await f.run()).reply).toBe("other wire works");
    expect(capture).not.toHaveBeenCalled();
  },
);
