import type * as Files from "node:fs";
import type * as FilesAsync from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";

import type * as WorkerContext from "../src/ant/context.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { ImageFiles } from "../src/ant/image-files.js";
import { projectPersistedMessage } from "../src/ant/mcp-audit.js";
import { zhipuSearchObservationOf } from "../src/ant/zhipu-search-audit.js";
import { runWorkerTask } from "../src/ant/worker-task.js";
import type { WorkerTaskObservation } from "../src/ant/worker-types.js";
import type { McpToolSelection } from "../src/mcp/manager.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { adapterForWire } from "../src/model/client.js";
import type { ModelClient } from "../src/model/client.js";
import { ModelFailure } from "../src/model/types.js";
import type {
  BoundModel,
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  ToolSpec,
} from "../src/model/types.js";

const external = vi.hoisted(() => ({
  attempts: 0,
  deny(): never {
    external.attempts += 1;
    throw new Error("Unexpected filesystem, process or network IO in RAM fixture");
  },
}));
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Files>()),
  openSync: external.deny,
  writeFileSync: external.deny,
  appendFileSync: external.deny,
  mkdirSync: external.deny,
  renameSync: external.deny,
  copyFileSync: external.deny,
  unlinkSync: external.deny,
  rmSync: external.deny,
  rmdirSync: external.deny,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof FilesAsync>()),
  open: external.deny,
  writeFile: external.deny,
  appendFile: external.deny,
  mkdir: external.deny,
  rename: external.deny,
  copyFile: external.deny,
  unlink: external.deny,
  rm: external.deny,
  rmdir: external.deny,
}));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof WorkerContext>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  expect(external.attempts).toBe(0);
});

it("keeps hosted search uncertainty through MCP-safe task failure after a physical send", async () => {
  vi.stubGlobal("fetch", external.deny);
  const modelSecret = "RAM-model-credential";
  const mcpSecret = "RAM-mcp-credential";
  const toolName = "mcp__fixture__query";
  const bound: BoundModel = {
    alias: "fixture",
    provider: "bigmodel",
    wire: "openai-chat-completions",
    model: "fixture",
    apiKey: modelSecret,
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 128_000,
    retry: { maxRetries: 1, initialDelayMs: 0, maxDelayMs: 0 },
  };
  const hosted: HostedToolSpec = {
    type: "web_search",
    vendor: "zhipu",
    settings: { engine: "search_std" },
  };
  const mcpTool: ToolSpec = {
    name: toolName,
    parameters: { type: "object", properties: { query: { type: "string" } } },
  };
  const selection: McpToolSelection = {
    server: "fixture",
    rawTool: "query",
    connectionId: "ram-connection",
    catalogRevision: "ram-catalog",
    schemaEpoch: 1,
  };
  const projection = createMcpProjection([mcpSecret]);
  const owner = new ModelCapacityOwner();
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { bigmodel: { base_url: bound.baseUrl } },
      { fixture: { provider: bound.provider } },
    ),
  );
  const reference = {
    owner,
    binding: owner.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: { purpose: "subtask" as const, taskId: "ram-task", rootTaskId: "ram-root" },
  };
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input) !== `${bound.baseUrl}/chat/completions` || init?.method !== "POST")
      return external.deny();
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    // Error text is intentionally hostile; it must never reach the MCP-safe caller or audit.
    throw new TypeError(`RAM transport failed ${modelSecret} ${mcpSecret}`);
  };
  const adapter = adapterForWire(bound.wire, fetchImpl, () => reference);
  const modelClient = {
    bind: async () => bound,
    adapterFor: () => adapter,
    readProjectDocConfig: async () => undefined,
    resolveWebSearch: async () => ({ mode: "hosted" as const, tool: hosted }),
  } as unknown as ModelClient;
  const imageFiles = new ImageFiles();
  const originalFact: NeutralMessage = { role: "assistant", content: "Earlier task fact" };
  const history: NeutralMessage[] = [{ role: "user", content: "Earlier question" }, originalFact];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  const persisted: unknown[] = [];
  const events: SessionEvent[] = [];
  const emitter = TurnEmitter.forTask("ram-task", 1, "ram-agent", {
    emit: (event) => events.push(event),
  });
  const executeTool = vi.fn(async () => {
    throw new Error("No local tool may execute after the failed model request");
  });
  const deps = {
    rootTaskId: "ram-root",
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
      // This loop-only fixture substitutes approval; real Worker authorization is tested separately.
      authorizeHostedSearch: async (_bound: BoundModel, request: ModelRequest) => ({
        tools: request.tools ?? [],
        assertBeforeSend: () => undefined,
      }),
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
  let failure: unknown;
  try {
    try {
      await runWorkerTask(
        deps,
        "ram-task",
        { title: "Search for a public answer", acceptance: "Answer briefly" },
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
    } catch (error) {
      failure = error;
    }

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.["tools"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "web_search" }),
        expect.objectContaining({
          type: "function",
          function: expect.objectContaining({ name: toolName }),
        }),
      ]),
    );
    expect(executeTool).not.toHaveBeenCalled();
    expect(history).toContain(originalFact);
    expect(history.some((message) => message.role === "tool")).toBe(false);
    expect(history.some((message) => message.role === "assistant" && message.content === "")).toBe(
      false,
    );
    const sourceMarker = history.find(
      (message) => message.role === "system" && zhipuSearchObservationOf(message) !== undefined,
    );
    expect(sourceMarker && zhipuSearchObservationOf(sourceMarker)).toMatchObject({
      state: "unconfirmed",
      responseComplete: false,
      batches: [],
    });
    expect(sourceMarker && observations.get(sourceMarker)).toEqual({
      kind: "hosted-search-dispatch-unconfirmed",
    });
    expect(failure).toBeInstanceOf(ModelFailure);
    const safe = failure as ModelFailure;
    expect(safe.code).toBe("TRANSPORT");
    expect(safe.message).toContain("本次新本地工具未派发");
    expect(safe.message).toContain("搜索");
    expect(safe.message).toContain("未确认");
    expect(safe.message).toMatch(/(?:不|未)自动重试/u);
    const visible = JSON.stringify({
      error: { code: safe.code, message: safe.message },
      history,
      persisted,
      events,
      observations: history.map((message) => observations.get(message)),
    });
    expect(visible).not.toContain(modelSecret);
    expect(visible).not.toContain(mcpSecret);
  } finally {
    owner.close();
    await owner.drain();
    expect(owner.hasActiveWork).toBe(false);
    expect(await imageFiles.drain()).toEqual([]);
    expect(imageFiles.hasActiveWork).toBe(false);
  }
});
