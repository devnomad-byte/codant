import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { TurnEmitter } from "../src/ant/events.js";
import type { ExecutionLease } from "../src/ant/execution-lease.js";
import { ImageFiles } from "../src/ant/image-files.js";
import type * as WorkerContext from "../src/ant/context.js";
import { runWorkerTask } from "../src/ant/worker-task.js";
import type { WorkerTaskDeps } from "../src/ant/worker-types.js";
import { ProjectMemoryEvidence, sharedMemoryProofOf } from "../src/memory/project-evidence.js";
import type * as ProjectScope from "../src/memory/project-scope.js";
import {
  captureProjectMemoryDelegation,
  consumeProjectMemoryDelegation,
  SCOUT_EXECUTION_GUIDANCE,
} from "../src/memory/project-memory-delegation.js";
import type { ModelClient } from "../src/model/client.js";
import type { BoundModel, ModelRequest, NeutralResult } from "../src/model/types.js";

vi.mock("../src/ant/context.js", async (load) => ({
  ...(await load<typeof WorkerContext>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));

vi.mock("../src/memory/project-scope.js", async (load) => ({
  ...(await load<typeof ProjectScope>()),
  projectMemoryScopes: () => [scope, "v2-fixture"],
}));

const scope = "v3-project-" + "a".repeat(64);
const args = '{"task":"Read the release checklist","caste":"scout"}';
const call = { callId: "call_orig", name: "spawn_ant", arguments: args };
const title = "Read the release checklist";

it("accepts only the same spawn invocation and the original live owner once", () => {
  const original = { signal: new AbortController().signal } as ExecutionLease;
  const token = captureProjectMemoryDelegation(scope, call, original);
  expect(consumeProjectMemoryDelegation({ ...token }, original, args, title)).toBeUndefined();
  expect(consumeProjectMemoryDelegation(token, original, args, title)).toEqual({
    scope,
    callId: call.callId,
    argumentsSHA256: createHash("sha256").update(args).digest("hex"),
  });
  expect(consumeProjectMemoryDelegation(token, original, args, title)).toBeUndefined();
});

it("rejects changed ownership, arguments, initial title, or cancelled ownership", () => {
  const controller = new AbortController();
  const original = { signal: controller.signal } as ExecutionLease;
  const other = { signal: controller.signal } as ExecutionLease;
  for (const [execution, raw, task] of [
    [other, args, title],
    [original, args + " ", title],
    [original, args, title + " elsewhere"],
  ] as const) {
    const token = captureProjectMemoryDelegation(scope, call, original);
    expect(consumeProjectMemoryDelegation(token, execution, raw, task)).toBeUndefined();
    expect(consumeProjectMemoryDelegation(token, original, args, title)).toBeUndefined();
  }
  const interrupted = captureProjectMemoryDelegation(scope, call, original);
  controller.abort();
  expect(consumeProjectMemoryDelegation(interrupted, original, args, title)).toBeUndefined();
});

it.each([
  { label: "records an original parent delegation", skill: false, child: false, proved: false },
  {
    label: "keeps earlier skill input in the delegation veto",
    skill: true,
    child: false,
    proved: false,
  },
  {
    label: "confirms an original scout's proven read and terminal response",
    skill: false,
    child: true,
    proved: true,
  },
  {
    label: "keeps the original scout exact after an unproven read",
    skill: false,
    child: true,
    proved: false,
  },
])("$label", async ({ skill, child, proved }) => {
  const history: Parameters<typeof runWorkerTask>[4]["history"] = [];
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    model: "fixture",
    apiKey: "ram-only",
    wire: "openai-chat-completions",
    baseUrl: "http://localhost:1",
    contextWindow: 32768,
    retry: { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 0 },
  };
  const requests: ModelRequest[] = [];
  const read = { name: "read_file", callId: "call_read", arguments: '{"path":"README.txt"}' };
  const outputs: NeutralResult[] = [
    {
      text: "",
      toolCalls: [{ name: "memory_list", callId: "call_list", arguments: "{}" }],
      usage: {},
      finishReason: "tool_use",
      model: bound.model,
    },
    {
      text: "",
      toolCalls: [child ? read : call],
      usage: {},
      finishReason: "tool_use",
      model: bound.model,
    },
    { text: "Delegated.", toolCalls: [], usage: {}, finishReason: "stop", model: bound.model },
  ];
  const modelClient = {
    bind: async () => bound,
    readProjectDocConfig: async () => undefined,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }),
    adapterFor: () => ({
      complete: async (_bound: BoundModel, request: ModelRequest) => {
        requests.push(request);
        const next = outputs.shift();
        if (next === undefined) throw new Error("Unexpected fixture request");
        return next;
      },
    }),
  } as unknown as ModelClient;
  const execution = { signal: new AbortController().signal } as ExecutionLease;
  let proof;
  const deps: WorkerTaskDeps = {
    rootTaskId: "root",
    caste: child ? "scout" : "worker",
    hooksEnabled: false,
    imageFiles: new ImageFiles(),
    imageDirectory: "unused",
    imageScope: {},
    modelClient,
    budgetOwner: undefined,
    workspaceRoot: "unused",
    limits: { maxTurns: 5 },
    memory: {
      summaryFor: async (_root, observe) => {
        observe?.(scope, []);
        return undefined;
      },
    },
    memoryWorkspaceRoot: "unused",
    mailbox: undefined,
    mailboxPath: undefined,
    tools: {
      turnSearch: undefined,
      writeDomainContext: () => undefined,
      authorizeHostedSearch: async () => {
        throw new Error("No hosted tools");
      },
    },
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias: async () => undefined,
    getMode: () => "confirm",
    toolSpecs: async () => ({
      tools: ["memory_list", child ? "read_file" : "spawn_ant"].map((name) => ({
        name,
        parameters: { type: "object", properties: {} },
      })),
      selections: new Map(),
      projections: new Map(),
    }),
    skillMessagesFor: async () =>
      skill && requests.length === 0
        ? [{ role: "system", content: "Unclassified skill input" }]
        : [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (messages) => [...messages],
    observeSkillRequest: () => [],
    depositSkillTrail: () => undefined,
    gitContext: async (onUnavailable) => {
      onUnavailable?.();
      return undefined;
    },
    executeTool: async (name, raw, _task, _generation, capture) => {
      const grant = capture?.projectMemoryDelegation;
      if (name === "spawn_ant" && grant !== undefined)
        proof = consumeProjectMemoryDelegation(grant, execution, raw, title);
      if (name === "read_file") expect(capture?.projectMemoryRead).toBe(true);
      return {
        output: "Fixture result",
        ...(name === "read_file" && proved
          ? {
              projectMemoryRead: {
                path: "README.txt",
                bytes: 12,
                sha256: "a".repeat(64),
                artifactId: "child-artifact",
                baselineSHA256: "b".repeat(64),
              },
            }
          : {}),
      };
    },
  };
  const evidence = ProjectMemoryEvidence.begin("unused");
  if (evidence === undefined) throw new Error("Expected fixture scope");
  const taskId = child ? "child" : "root";
  const observations = new WeakMap();
  const terminalOwner = {};
  const result = await runWorkerTask(
    deps,
    taskId,
    { title, acceptance: "Delegate the read-only check" },
    1,
    {
      execution,
      history,
      observations,
      persistHistory: async () => undefined,
      projectMemoryEvidence: evidence,
      ...(child ? { projectMemoryRead: true, scoutExecutionGuidance: true } : {}),
      confirmProjectMemory: (message) => evidence.confirm(message, terminalOwner),
    },
    TurnEmitter.forTask(taskId, 1, "ant"),
  );
  expect(result.kind).toBe("answer");
  expect(requests).toHaveLength(3);
  expect(
    requests.map((request) =>
      request.messages.some((message) => message.content === "Unclassified skill input"),
    ),
  ).toEqual([skill, false, false]);
  if (!child && !skill) expect(proof).toMatchObject({ scope, callId: call.callId });
  else expect(proof).toBeUndefined();
  if (child) {
    const guidance = history[1];
    expect(guidance).toEqual({ role: "system", content: SCOUT_EXECUTION_GUIDANCE });
    expect(observations.get(guidance)).toEqual({ kind: "scout-execution-guidance" });
    expect(
      requests[0]?.messages.some((message) => message.content === SCOUT_EXECUTION_GUIDANCE),
    ).toBe(true);
    const terminal = history.at(-1);
    if (terminal === undefined) throw new Error("Expected original terminal response");
    expect(sharedMemoryProofOf(terminal, terminalOwner)).toBe(proved ? scope : undefined);
    const readResult = history.find(
      (message) => message.role === "tool" && message.toolCallId === read.callId,
    );
    expect(observations.get(readResult)).toMatchObject({ kind: "tool-result" });
    if (proved)
      expect(observations.get(readResult)).toMatchObject({
        projectMemoryRead: {
          path: "README.txt",
          argumentsSHA256: createHash("sha256").update(read.arguments).digest("hex"),
          outputSHA256: createHash("sha256").update("Fixture result").digest("hex"),
        },
      });
  }
});
