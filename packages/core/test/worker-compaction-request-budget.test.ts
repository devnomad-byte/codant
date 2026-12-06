import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FileSystem from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";

import { runWorkerMessage } from "../src/ant/worker-message.js";
import { ImageFiles } from "../src/ant/image-files.js";
import { ReadFileState } from "../src/ant/scout.js";
import { Mailbox } from "../src/ant/mailbox.js";
import { TurnEmitter } from "../src/ant/events.js";
import * as McpRound from "../src/ant/mcp-round.js";
import type { CompactBudget } from "../src/ant/compact-enhanced.js";
import type { WorkerMessageInput } from "../src/ant/worker-types.js";
import type { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { antMailRecord, readAntMailProjection } from "../src/context/ant-mail-context.js";
import { gitWorkspaceContext } from "../src/context/git-context.js";
import { estimateText } from "../src/context/estimate.js";
import { ConfigError } from "../src/model/types.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  BoundModel,
  ModelRequest,
  NeutralMessage,
  NeutralStreamEvent,
  ToolSpec,
} from "../src/model/types.js";

// Product IO is rejected, including default exports; test-module loading is not product IO.
const io = vi.hoisted(() => {
  const calls: string[] = [];
  const block = (source: Record<string, unknown>, label: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function"
          ? () => {
              if (calls.length < 16) calls.push(`${label}.${key}`);
              throw new Error("Product IO is outside this RAM fixture");
            }
          : value,
      ]),
    );
  return { calls, block };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FilePromises>();
  return { ...io.block(actual, "fs/promises"), default: io.block(actual, "fs/promises") };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof FileSystem>();
  const blocked = io.block(actual, "fs");
  Object.assign(blocked.realpath as object, {
    native: io.block({ native: actual.realpath.native }, "fs.realpath").native,
  });
  blocked.promises = io.block(actual.promises, "fs/promises");
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  return { ...io.block(actual, "child_process"), default: io.block(actual, "child_process") };
});

type Deps = Parameters<typeof runWorkerMessage>[0];
const fixtures: {
  operations: Promise<unknown>[];
  activeStreams(): number;
  imageFiles: ImageFiles;
  mailbox: Mailbox;
  path: string;
}[] = [];
beforeEach(() => {
  io.calls.length = 0;
  vi.spyOn(McpRound, "adoptMcpRound");
});
afterEach(async () => {
  for (const f of fixtures) {
    await Promise.allSettled(f.operations);
    expect(f.activeStreams()).toBe(0);
    expect(await f.imageFiles.drain()).toEqual([]);
    expect(f.imageFiles.hasActiveWork).toBe(false);
    // An unexpected unacknowledged batch is retained; no clear/drain hides a failed test.
    expect(f.mailbox.hasUnread(f.path)).toBe(false);
  }
  expect(io.calls).toEqual([]);
  fixtures.length = 0;
  vi.restoreAllMocks();
});

/** Only the model transport and already-acquired host context are RAM substitutes. */
function fixture() {
  const path = "/queen/worker-ram",
    mailbox = new Mailbox(),
    imageFiles = new ImageFiles(),
    requests: ModelRequest[] = [],
    operations: Promise<unknown>[] = [],
    order: string[] = [];
  let active = 0;
  const bound: BoundModel = {
    alias: "ram-model",
    provider: "ram-provider",
    model: "ram-stop-model",
    wire: "openai-chat-completions",
    baseUrl: "https://unused.invalid/v1",
    apiKey: "not-a-credential",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 32_768,
    maxOutputTokens: 8192,
  };
  const tool: ToolSpec = {
    name: "ram_declared_only",
    description: "Frozen declaration " + "d".repeat(2800),
    parameters: { type: "object", properties: {}, additionalProperties: false },
  };
  const git = gitWorkspaceContext({
    branch: "ram-frozen-branch",
    detached: false,
    unborn: false,
    dirtyCount: 0,
    omittedCount: 0,
    remoteState: "omitted",
  });
  const stream = vi.fn(async function* (
    actualBound: BoundModel,
    request: ModelRequest,
  ): AsyncIterable<NeutralStreamEvent> {
    expect(actualBound).toBe(bound);
    if (requests.length >= 1) throw new Error("Only one bounded model step is allowed");
    requests.push(request);
    order.push("stream");
    active++;
    try {
      yield { kind: "text-delta", text: "RAM answer" };
      yield { kind: "finish", reason: "stop" };
    } finally {
      active--;
    }
  });
  const model = {
    bind: vi.fn(async () => bound),
    adapterFor: () => ({ stream }),
    resolveWebSearch: async () => ({ mode: "none" }),
  } as unknown as ModelClient;
  const toolSpecs = vi.fn(async () => {
    order.push("tools");
    return { tools: [tool], selections: new Map(), projections: new Map() };
  });
  const gitContext = vi.fn(async () => {
    order.push("git");
    return git;
  });
  const skillMessagesFor = vi.fn(async () => [
    { role: "system" as const, content: "FROZEN-SKILL" },
  ]);
  const observeSkillRequest = vi.fn<(messages: readonly NeutralMessage[]) => never[]>(() => {
    order.push("observe");
    return [];
  });
  const deps: Deps = {
    rootTaskId: "ram-task",
    caste: "worker",
    imageFiles,
    imageDirectory: "RAM-ONLY",
    imageScope: {},
    mailbox,
    mailboxPath: path,
    modelClient: model,
    budgetOwner: undefined,
    maxToolRounds: 1,
    readFileState: new ReadFileState(),
    memory: undefined,
    memoryWorkspaceRoot: "RAM-ONLY",
    getMode: () => "plan",
    // The loop uses only this acquired declaration; any execution is rejected below.
    tools: { writeDomainContext: () => undefined } as unknown as WorkerToolExecution,
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => "ram-model",
    toolSpecs,
    skillMessagesFor,
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (history) => [...history],
    observeSkillRequest,
    gitContext,
    depositSkillTrail: () => undefined,
    executeTool: async () => {
      throw new Error("Tool execution is outside this RAM fixture");
    },
  };
  const history: NeutralMessage[] = [
    { role: "user", content: "old user" },
    { role: "assistant", content: "OLD-UNCOMPACTED ".repeat(40) },
  ];
  const input: WorkerMessageInput = {
    sessionId: "ram-session",
    taskId: "ram-task",
    generation: 1,
    text: "current task anchor",
    history,
    projectDoc: { content: "FROZEN-DOC", files: [], truncated: false },
  };
  const run = () => {
    const operation = runWorkerMessage(
      deps,
      input,
      new TurnEmitter(input.sessionId, "ram-turn", undefined),
    );
    operations.push(operation);
    return operation;
  };
  const f = {
    bound,
    tool,
    input,
    history,
    path,
    mailbox,
    imageFiles,
    requests,
    operations,
    order,
    stream,
    toolSpecs,
    gitContext,
    skillMessagesFor,
    observeSkillRequest,
    activeStreams: () => active,
    run,
  };
  fixtures.push(f);
  return f;
}

function currentUser(history: readonly NeutralMessage[]): NeutralMessage {
  const current = history.at(-1);
  if (current?.role !== "user" || current.content !== "current task anchor")
    throw new Error("The original current-user anchor was not prepared");
  return current;
}
function budgetGuard(budget: CompactBudget | undefined): Required<CompactBudget> {
  if (budget?.assertCompactedView === undefined)
    throw new Error("Worker did not provide its current request budget and adoption guard");
  return { historyBudget: budget.historyBudget, assertCompactedView: budget.assertCompactedView };
}

describe("WIKI127 actual Worker compaction request-budget boundary", () => {
  it("reserves output and tool definitions before prepare and observes only the final frozen view", async () => {
    const f = fixture();
    let observedBudget: number | undefined;
    const summary: NeutralMessage = { role: "assistant", content: "COMPACT-SUMMARY" };
    f.input.prepareContext = async (window, budget) => {
      f.order.push("prepare");
      expect(window).toBe(f.bound.contextWindow);
      const checked = budgetGuard(budget);
      observedBudget = checked.historyBudget;
      const candidate = [summary, currentUser(f.input.history)];
      checked.assertCompactedView(candidate, [summary]);
      return candidate;
    };
    expect(await f.run()).toMatchObject({ reply: "RAM answer" });
    const output = f.bound.maxOutputTokens;
    if (output === undefined) throw new Error("The fixture requires an explicit output reserve");
    const toolCost = 16 + estimateText(JSON.stringify(f.tool));
    expect(observedBudget).toBe(Math.floor((f.bound.contextWindow - output - toolCost - 64) / 4));
    expect(observedBudget).toBeLessThan(Math.floor((f.bound.contextWindow - output) / 4));
    expect(f.toolSpecs).toHaveBeenCalledOnce();
    expect(f.gitContext).toHaveBeenCalledOnce();
    expect(f.skillMessagesFor).toHaveBeenCalledOnce();
    expect(f.observeSkillRequest).toHaveBeenCalledOnce();
    expect(McpRound.adoptMcpRound).toHaveBeenCalledOnce();
    expect(f.order.indexOf("tools")).toBeLessThan(f.order.indexOf("prepare"));
    expect(f.order.indexOf("prepare")).toBeLessThan(f.order.indexOf("observe"));
    const request = f.requests[0];
    if (request === undefined) throw new Error("No final model request was acquired");
    expect(request.tools).toEqual([f.tool]);
    expect(request.maxOutputTokens).toBe(output);
    expect(f.observeSkillRequest.mock.calls[0]?.[0]).toEqual(request.messages);
    expect(request.messages).toContainEqual(summary);
    expect(request.messages).toContainEqual({ role: "user", content: "current task anchor" });
    expect(request.messages.some((m) => m.content === "FROZEN-DOC")).toBe(true);
    expect(request.messages.some((m) => m.content === "FROZEN-SKILL")).toBe(true);
    expect(
      request.messages.some(
        (m) => typeof m.content === "string" && m.content.includes("ram-frozen-branch"),
      ),
    ).toBe(true);
    expect(
      request.messages.some(
        (m) => typeof m.content === "string" && m.content.includes("OLD-UNCOMPACTED"),
      ),
    ).toBe(false);
  });

  it.each(["oversized", "wrong-role"])(
    "rejects %s required system evidence before adoption or model dispatch",
    async (kind) => {
      const f = fixture();
      let adopted = false;
      const evidence: NeutralMessage = {
        role: "system",
        content: kind === "oversized" ? "源".repeat(4000) : "REQUIRED-SYSTEM-EVIDENCE",
      };
      f.input.prepareContext = async (_window, budget) => {
        const candidateEvidence: NeutralMessage =
          kind === "wrong-role" ? { role: "assistant", content: evidence.content } : evidence;
        const candidate = [candidateEvidence, currentUser(f.input.history)];
        budgetGuard(budget).assertCompactedView(candidate, [evidence]);
        adopted = true;
        return candidate;
      };
      await expect(f.run()).rejects.toBeInstanceOf(ConfigError);
      expect(adopted).toBe(false);
      expect(f.input.history).toBe(f.history);
      expect(f.input.history).not.toContainEqual(evidence);
      expect(f.stream).not.toHaveBeenCalled();
      expect(f.observeSkillRequest).not.toHaveBeenCalled();
      expect(McpRound.adoptMcpRound).not.toHaveBeenCalled();
    },
  );

  it("restages unpersisted old mail after prepare so acknowledgement follows actual request adoption", async () => {
    const f = fixture();
    f.mailbox.accept({
      id: "eb8e6e45-772c-47ea-9ead-34bfc1be0a2b",
      from: "/queen/scout-sender",
      to: f.path,
      content: "ORIGINAL-UNPERSISTED-MAIL",
      deliveryMode: "queue",
      sentAt: 100,
    });
    const original = f.mailbox.peek(f.path)[0];
    if (original === undefined) throw new Error("No original mailbox object was acquired");
    f.input.history.push(antMailRecord(original));
    f.input.prepareContext = async (_window, budget) => {
      expect(f.mailbox.peek(f.path)[0]).toBe(original);
      const summary: NeutralMessage = { role: "assistant", content: "MAIL-COMPACT-SUMMARY" };
      const candidate = [summary, currentUser(f.input.history)];
      budgetGuard(budget).assertCompactedView(candidate, [summary]);
      return candidate;
    };
    expect(await f.run()).toMatchObject({ reply: "RAM answer" });
    const request = f.requests[0];
    if (request === undefined) throw new Error("No actual final model request was acquired");
    const projections = request.messages.flatMap((message) => {
      const value = readAntMailProjection(message);
      return value === undefined ? [] : [value];
    });
    expect(projections).toHaveLength(1);
    expect(projections[0]?.message.id).toBe(original.id);
    expect(projections[0]?.message.content).toBe(original.content);
    expect(projections[0]?.visibleBytes).toBe(Buffer.byteLength(original.content));
    expect(projections[0]?.truncated).toBe(false);
    expect(f.mailbox.hasUnread(f.path)).toBe(false);
  });
});
