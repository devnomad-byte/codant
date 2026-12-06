import { expect, it, vi } from "vitest";

import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import type * as WorkerContext from "../src/ant/context.js";
import { ImageFiles } from "../src/ant/image-files.js";
import { projectPersistedMessage } from "../src/ant/mcp-audit.js";
import { taskSearchSettlements, taskUnsentTool } from "../src/ant/task-search-evidence.js";
import { runWorkerTask } from "../src/ant/worker-task.js";
import type { WorkerTaskObservation } from "../src/ant/worker-types.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import type { McpProjection } from "../src/mcp/redaction.js";
import type { McpToolSelection } from "../src/mcp/manager.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { adapterForWire } from "../src/model/client.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  BoundModel,
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  ToolSpec,
} from "../src/model/types.js";

// These loop-only fixtures substitute the host approval; real Worker authorization is tested separately.
const approveHostedFixture = async (_bound: BoundModel, request: ModelRequest) => ({
  tools: request.tools ?? [],
  assertBeforeSend: () => undefined,
});

// No project filesystem is touched; the loop, request view and model adapter remain real.
vi.mock("../src/ant/context.js", async (loadOriginal) => ({
  ...(await loadOriginal<typeof WorkerContext>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));

const thinking = "private-thinking-RAM-ONLY";
const signature = "private-signature-RAM-ONLY";
const apiKey = "model-key-RAM-ONLY";
const mcpCredential = "mcp-credential-RAM-ONLY";
const toolName = "mcp__fixture__query";
const searchId = "search-one";

function sse(events: readonly unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function firstResponse(): Response {
  return sse([
    { type: "message_start", message: { model: "fixture", usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "server_tool_use", id: searchId, name: "web_search", input: {} },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"query":"public search"}' },
    },
    { type: "content_block_stop", index: 1 },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "mcp-one", name: toolName, input: {} },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"query":"public input"}' },
    },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}

function secondResponse(): Response {
  return sse([
    { type: "message_start", message: { model: "fixture", usage: { input_tokens: 12 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "web_search_tool_result", tool_use_id: searchId, content: [] },
    },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Done." } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]);
}

it("links the original task's private MCP/search continuation without exposing private blocks", async () => {
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "anthropic-messages",
    model: "fixture",
    apiKey,
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const hosted: HostedToolSpec = { type: "web_search", vendor: "anthropic", settings: {} };
  const mcpTool: ToolSpec = {
    name: toolName,
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };
  const selection: McpToolSelection = {
    server: "fixture",
    rawTool: "query",
    connectionId: "ram-connection",
    catalogRevision: "ram-catalog",
    schemaEpoch: 1,
  };
  const projection = createMcpProjection([mcpCredential]);
  const owner = new ModelCapacityOwner();
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { fixture: { provider: bound.provider } },
    ),
  );
  const capacity = {
    owner,
    binding: owner.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: { purpose: "subtask" as const, taskId: "task", rootTaskId: "root" },
  };
  const requests: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (requests.length === 1) return firstResponse();
    if (requests.length === 2) return secondResponse();
    throw new Error("Unexpected RAM model request");
  };
  const adapter = adapterForWire("anthropic-messages", fetchImpl, () => capacity);
  const modelClient = {
    bind: async () => bound,
    adapterFor: () => adapter,
    readProjectDocConfig: async () => undefined,
    resolveWebSearch: async () => ({ mode: "hosted" as const, tool: hosted }),
  } as unknown as ModelClient;
  const imageFiles = new ImageFiles();
  const history: NeutralMessage[] = [];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  const persisted: unknown[] = [];
  const events: SessionEvent[] = [];
  const emitter = TurnEmitter.forTask("task", 1, "ram-agent", {
    emit: (event) => events.push(event),
  });
  const executeTool = vi.fn(
    async (
      name: string,
      args: string,
      taskId: string,
      generation: number,
      capture?: { mcpSelection?: McpToolSelection; mcpProjection?: unknown },
    ) => {
      expect(name).toBe(toolName);
      expect(JSON.parse(args)).toEqual({ query: "public input" });
      expect({ taskId, generation }).toEqual({ taskId: "task", generation: 1 });
      expect(capture?.mcpSelection).toBe(selection);
      expect(capture?.mcpProjection).toBe(projection);
      return { output: "RAM MCP result" };
    },
  );
  const deps = {
    rootTaskId: "root",
    caste: "worker" as const,
    imageFiles,
    imageDirectory: "D:\\codant-ram-only",
    imageScope: {},
    modelClient,
    budgetOwner: undefined,
    workspaceRoot: "D:\\codant-ram-only",
    limits: { maxTurns: 5 },
    memory: undefined,
    memoryWorkspaceRoot: "D:\\codant-ram-only",
    mailbox: undefined,
    mailboxPath: undefined,
    tools: {
      turnSearch: undefined,
      writeDomainContext: () => undefined,
      authorizeHostedSearch: approveHostedFixture,
    },
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => undefined,
    getMode: () => "confirm" as const,
    toolSpecs: async () => ({
      tools: [mcpTool, hosted],
      selections: new Map([[toolName, selection]]),
      projections: new Map([[toolName, projection]]),
    }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (messages: readonly NeutralMessage[]) => [...messages],
    observeSkillRequest: () => [],
    depositSkillTrail: () => undefined,
    gitContext: async () => undefined,
    executeTool,
  };

  try {
    const result = await runWorkerTask(
      deps,
      "task",
      { title: "Find a public answer", acceptance: "Answer briefly" },
      1,
      {
        history,
        observations,
        persistHistory: async () => {
          persisted.push(structuredClone(history.map(projectPersistedMessage)));
        },
      },
      emitter,
    );
    expect(result).toMatchObject({ kind: "answer", reply: "Done.", hadToolActivity: true });
    expect(requests).toHaveLength(2);
    expect(executeTool).toHaveBeenCalledOnce();
    const assistants = history.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(2);
    const [first, second] = assistants;
    if (first?.role !== "assistant" || second?.role !== "assistant")
      throw new Error("Expected both original assistant records");
    expect(first.searchCalls).toEqual([
      expect.objectContaining({ callId: searchId, status: "in_progress" }),
    ]);
    expect(second.searchCalls).toEqual([
      expect.objectContaining({ callId: searchId, status: "completed" }),
    ]);
    const secondObservation = observations.get(second);
    expect(secondObservation).toMatchObject({ kind: "model-result" });
    const links = taskSearchSettlements(secondObservation);
    expect(links).toHaveLength(1);
    expect(links[0]?.callId).toBe(searchId);
    expect(links[0]?.source).toBe(first);
    const messages = requests[1]?.["messages"] as
      { role?: string; content?: unknown }[] | undefined;
    const originalBlocks = messages?.find(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((block: { id?: string }) => block.id === searchId),
    )?.content;
    expect(originalBlocks).toEqual(
      expect.arrayContaining([
        { type: "thinking", thinking, signature },
        {
          type: "server_tool_use",
          id: searchId,
          name: "web_search",
          input: { query: "public search" },
        },
        { type: "tool_use", id: "mcp-one", name: toolName, input: { query: "public input" } },
      ]),
    );
    expect(JSON.stringify(messages)).toContain("RAM MCP result");
    const recorded = JSON.stringify({
      history,
      persisted,
      events,
      observations: history.map((message) => observations.get(message)),
    });
    for (const secret of [thinking, signature, apiKey, mcpCredential])
      expect(recorded).not.toContain(secret);
  } finally {
    owner.close();
    await owner.drain();
    expect(owner.hasActiveWork).toBe(false);
    expect(await imageFiles.drain()).toEqual([]);
    expect(imageFiles.hasActiveWork).toBe(false);
  }
});

it("checks a credential added and removed while a real Chat task waits for complete", async () => {
  const secret = "fixture_task_dynamic_secret_7236";
  const projection = createMcpProjection([secret]);
  let current: McpProjection[] = [];
  const listeners = new Set<(value: McpProjection | undefined) => void>();
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "openai-chat-completions",
    model: "fixture",
    apiKey: "RAM-only-model-key",
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 32_768,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const modelClient = {
    bind: async () => bound,
    adapterFor: () => ({
      complete: async () => {
        started();
        await waiting;
        return {
          text: `unsafe ${secret}`,
          toolCalls: [],
          usage: {},
          finishReason: "stop",
          model: "fixture",
        };
      },
    }),
    readProjectDocConfig: async () => undefined,
    resolveWebSearch: async () => ({ mode: "none" as const, reason: "fixture" }),
  } as unknown as ModelClient;
  const imageFiles = new ImageFiles();
  const history: NeutralMessage[] = [];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  const persisted: unknown[] = [],
    events: SessionEvent[] = [];
  const executeTool = vi.fn(async () => ({ output: "not expected" }));
  const deps = {
    rootTaskId: "ram-root",
    caste: "worker" as const,
    imageFiles,
    imageDirectory: "D:\\codant-ram-only",
    imageScope: {},
    modelClient,
    budgetOwner: undefined,
    workspaceRoot: "D:\\codant-ram-only",
    limits: { maxTurns: 2 },
    memory: undefined,
    memoryWorkspaceRoot: "D:\\codant-ram-only",
    mailbox: undefined,
    mailboxPath: undefined,
    tools: {
      turnSearch: undefined,
      writeDomainContext: () => undefined,
      authorizeHostedSearch: approveHostedFixture,
    },
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => undefined,
    getMode: () => "confirm" as const,
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    outputProjections: () => current,
    observeOutputProjections: (listener: (value: McpProjection | undefined) => void) => {
      listeners.add(listener);
      for (const value of current) listener(value);
      return () => {
        listeners.delete(listener);
      };
    },
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (messages: readonly NeutralMessage[]) => [...messages],
    observeSkillRequest: () => [],
    depositSkillTrail: () => undefined,
    gitContext: async () => undefined,
    executeTool,
  };
  const running = runWorkerTask(
    deps,
    "ram-task",
    { title: "Complete the fixture", acceptance: "Answer briefly" },
    1,
    {
      history,
      observations,
      persistHistory: async () => {
        persisted.push(structuredClone(history.map(projectPersistedMessage)));
      },
    },
    TurnEmitter.forTask("ram-task", 1, "ram-agent", { emit: (event) => events.push(event) }),
  );
  try {
    await Promise.race([
      begun,
      running.then(() => {
        throw new Error("missing model request");
      }),
    ]);
    expect(listeners.size).toBe(1);
    current = [projection];
    for (const listener of [...listeners]) listener(projection);
    current = [];
    release();
    await expect(running).rejects.toThrow();
    expect(executeTool).not.toHaveBeenCalled();
    expect(
      JSON.stringify({
        history,
        persisted,
        events,
        observations: history.map((item) => observations.get(item)),
      }),
    ).not.toContain(secret);
    expect(listeners.size).toBe(0);
  } finally {
    release();
    await running.catch(() => undefined);
    expect(await imageFiles.drain()).toEqual([]);
    expect(imageFiles.hasActiveWork).toBe(false);
  }
});

it("preserves an acquired Task result and marks the later batch call as not dispatched", async () => {
  const secret = "fixture_task_between_tools_4726";
  const projection = createMcpProjection([secret]);
  const listeners = new Set<(value: McpProjection | undefined) => void>();
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "openai-chat-completions",
    model: "fixture",
    apiKey: "RAM-only-model-key",
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 32_768,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const firstArgs = '{"path":"first.txt"}';
  const modelClient = {
    bind: async () => bound,
    adapterFor: () => ({
      complete: async () => ({
        text: secret,
        toolCalls: [
          { callId: "call-first", name: "read_file", arguments: firstArgs },
          { callId: "call-second", name: "read_file", arguments: '{"path":"second.txt"}' },
        ],
        usage: {},
        finishReason: "tool_use",
        model: "fixture",
      }),
    }),
    readProjectDocConfig: async () => undefined,
    resolveWebSearch: async () => ({ mode: "none" as const, reason: "fixture" }),
  } as unknown as ModelClient;
  const imageFiles = new ImageFiles();
  const history: NeutralMessage[] = [];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  const persisted: NeutralMessage[][] = [],
    events: SessionEvent[] = [];
  const executeTool = vi.fn<(name: string, args: string) => Promise<{ output: string }>>(
    async () => ({ output: "the original acquired task result" }),
  );
  const deps = {
    rootTaskId: "ram-root",
    caste: "worker" as const,
    imageFiles,
    imageDirectory: "D:\\codant-ram-only",
    imageScope: {},
    modelClient,
    budgetOwner: undefined,
    workspaceRoot: "D:\\codant-ram-only",
    limits: { maxTurns: 2 },
    memory: undefined,
    memoryWorkspaceRoot: "D:\\codant-ram-only",
    mailbox: undefined,
    mailboxPath: undefined,
    tools: {
      turnSearch: undefined,
      writeDomainContext: () => undefined,
      authorizeHostedSearch: approveHostedFixture,
    },
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => undefined,
    getMode: () => "confirm" as const,
    toolSpecs: async () => ({
      tools: [{ name: "read_file", parameters: { type: "object", properties: {} } }],
      selections: new Map(),
      projections: new Map(),
    }),
    outputProjections: (): readonly McpProjection[] => [],
    observeOutputProjections: (listener: (value: McpProjection | undefined) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (messages: readonly NeutralMessage[]) => [...messages],
    observeSkillRequest: () => [],
    depositSkillTrail: () => undefined,
    gitContext: async () => undefined,
    executeTool,
  };
  let added = false;
  const emitter = TurnEmitter.forTask("ram-task", 1, "ram-agent", {
    emit: (event) => {
      events.push(event);
      if (!added && event.type === "tool/completed" && event.tool === "read_file") {
        added = true;
        for (const listener of [...listeners]) listener(projection);
      }
    },
  });
  try {
    await expect(
      runWorkerTask(
        deps,
        "ram-task",
        { title: "Complete the fixture", acceptance: "Answer briefly" },
        1,
        {
          history,
          observations,
          persistHistory: async () => {
            persisted.push(structuredClone(history.map(projectPersistedMessage)));
          },
        },
        emitter,
      ),
    ).rejects.toThrow();
    expect(added).toBe(true);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool.mock.calls[0]?.[1]).toBe(firstArgs);
    const tools = history.filter((message) => message.role === "tool");
    expect(tools.map((message) => message.toolCallId)).toEqual(["call-first", "call-second"]);
    expect(tools[0]).toMatchObject({
      name: "read_file",
      content: "the original acquired task result",
    });
    expect(tools[1]?.name).toBe("read_file");
    expect(tools[1]?.content).toMatch(/未(?:派发|执行)/u);
    const firstTool = tools[0],
      secondTool = tools[1];
    if (firstTool === undefined || secondTool === undefined)
      throw new Error("Expected both original task tool records");
    expect(observations.get(firstTool)).toMatchObject({ kind: "tool-result" });
    expect(observations.get(secondTool)).toEqual({
      kind: "tool-not-dispatched",
      callId: "call-second",
      name: "read_file",
    });
    expect(
      persisted
        .at(-1)
        ?.filter((message) => message.role === "tool")
        .map((message) => message.toolCallId),
    ).toEqual(["call-first", "call-second"]);
    expect(listeners.size).toBe(0);
  } finally {
    expect(await imageFiles.drain()).toEqual([]);
    expect(imageFiles.hasActiveWork).toBe(false);
  }
});

it("does not pair or certify sensitive and ambiguous identities when a batch is stopped", async () => {
  for (const variant of ["call-id", "tool-name", "duplicate-id"] as const) {
    const secret = "fixture_batch_private_41829",
      trigger = "fixture_projection_trigger_41829";
    const listeners = new Set<(value: McpProjection | undefined) => void>();
    const unsafe =
      variant === "tool-name"
        ? { callId: "call-unsafe", name: secret, arguments: "{}" }
        : { callId: secret, name: "read_file", arguments: "{}" };
    const calls = [
      { callId: "call-first", name: "read_file", arguments: '{"path":"first.txt"}' },
      unsafe,
      {
        callId: "call-mcp",
        name: "mcp__fixture__query",
        arguments: JSON.stringify({ password: secret }),
      },
      { callId: "call-safe", name: "read_file", arguments: '{"path":"safe.txt"}' },
      ...(variant === "duplicate-id"
        ? [
            { callId: "call-duplicate", name: "read_file", arguments: "{}" },
            { callId: "call-duplicate", name: "write_file", arguments: "{}" },
          ]
        : []),
    ];
    const bound: BoundModel = {
      alias: "fixture",
      provider: "fixture",
      wire: "openai-chat-completions",
      model: "fixture",
      apiKey: "RAM-only-model-key",
      baseUrl: "https://fixture.invalid/v1",
      contextWindow: 32_768,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    };
    const modelClient = {
      bind: async () => bound,
      adapterFor: () => ({
        complete: async () => ({
          text: trigger,
          toolCalls: calls,
          usage: {},
          finishReason: "tool_use",
          model: "fixture",
        }),
      }),
      readProjectDocConfig: async () => undefined,
      resolveWebSearch: async () => ({ mode: "none" as const, reason: "fixture" }),
    } as unknown as ModelClient;
    const imageFiles = new ImageFiles();
    const history: NeutralMessage[] = [];
    const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
    const persisted: NeutralMessage[][] = [];
    const executeTool = vi.fn<(name: string, args: string) => Promise<{ output: string }>>(
      async () => ({ output: "original first result" }),
    );
    const deps = {
      rootTaskId: "ram-root",
      caste: "worker" as const,
      imageFiles,
      imageDirectory: "D:\\codant-ram-only",
      imageScope: {},
      modelClient,
      budgetOwner: undefined,
      workspaceRoot: "D:\\codant-ram-only",
      limits: { maxTurns: 2 },
      memory: undefined,
      memoryWorkspaceRoot: "D:\\codant-ram-only",
      mailbox: undefined,
      mailboxPath: undefined,
      tools: {
        turnSearch: undefined,
        writeDomainContext: () => undefined,
        authorizeHostedSearch: approveHostedFixture,
      },
      signal: undefined,
      assertCurrent: () => undefined,
      resolveAlias: async () => undefined,
      getMode: () => "confirm" as const,
      toolSpecs: async () => ({
        tools: [{ name: "read_file", parameters: { type: "object", properties: {} } }],
        selections: new Map(),
        projections: new Map(),
      }),
      outputProjections: (): readonly McpProjection[] => [],
      observeOutputProjections: (listener: (value: McpProjection | undefined) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      skillMessagesFor: async () => [],
      skillMessagesAreCurrent: () => true,
      projectSkillHistory: (messages: readonly NeutralMessage[]) => [...messages],
      observeSkillRequest: () => [],
      depositSkillTrail: () => undefined,
      gitContext: async () => undefined,
      executeTool,
    };
    let added = false;
    const emitter = TurnEmitter.forTask("ram-task", 1, "ram-agent", {
      emit: (event) => {
        if (!added && event.type === "tool/completed" && event.tool === "read_file") {
          added = true;
          const projection = createMcpProjection([trigger]);
          for (const listener of [...listeners]) listener(projection);
        }
      },
    });
    try {
      await expect(
        runWorkerTask(
          deps,
          "ram-task",
          { title: "Complete the fixture", acceptance: "Answer briefly" },
          1,
          {
            history,
            observations,
            persistHistory: async () => {
              persisted.push(structuredClone(history.map(projectPersistedMessage)));
            },
          },
          emitter,
        ),
      ).rejects.toThrow();
      expect(added).toBe(true);
      expect(executeTool).toHaveBeenCalledTimes(1);
      const source = history.find(
        (message): message is Extract<NeutralMessage, { role: "assistant" }> =>
          message.role === "assistant" &&
          message.toolCalls?.some((call) => call.callId === "call-first") === true,
      );
      expect(source).toBeDefined();
      const tools = history.filter((message) => message.role === "tool");
      expect(tools[0]).toMatchObject({
        toolCallId: "call-first",
        name: "read_file",
        content: "original first result",
      });
      expect(JSON.stringify(tools)).not.toContain(secret);
      expect(tools.some((message) => message.toolCallId === "call-duplicate")).toBe(false);
      for (const message of tools.slice(1)) {
        expect(calls.filter((call) => call.callId === message.toolCallId)).toHaveLength(1);
        expect(
          calls.some((call) => call.callId === message.toolCallId && call.name === message.name),
        ).toBe(true);
        const observation = observations.get(message);
        if (observation?.kind === "tool-not-dispatched")
          expect(taskUnsentTool(observation)).toEqual({
            source,
            callId: message.toolCallId,
            name: message.name,
          });
      }
      const savedTools = persisted.flatMap((snapshot) =>
        snapshot.filter((message) => message.role === "tool"),
      );
      expect(JSON.stringify(savedTools)).not.toContain(secret);
      expect(savedTools.some((message) => message.toolCallId === "call-duplicate")).toBe(false);
      expect(listeners.size).toBe(0);
    } finally {
      expect(await imageFiles.drain()).toEqual([]);
      expect(imageFiles.hasActiveWork).toBe(false);
    }
  }
});
