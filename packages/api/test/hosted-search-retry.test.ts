import { describe, expect, it, vi } from "vitest";
import type { WorkerTaskObservation } from "@codant/core/ant";
import type { DelegationHistory } from "@codant/core/bus";
import type { HostedSearchCall, NeutralMessage } from "@codant/core/model";

import {
  recordTaskSearchSettlements,
  recordTaskUnsentTool,
} from "../../core/dist/ant/task-search-evidence.js";
import { ScoutDelegationRetirement } from "../src/scout-delegation-retirement.js";
import { retrySubtask } from "../src/scout-subtask-decisions.js";
import type { SubtaskDecisionDeps } from "../src/scout-subtask-decisions.js";
import { selectSubtaskPlan } from "../src/scout-subtask-plan.js";

const parentId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const agentId = "ram-scout";
const workspace = "D:\\codant-ram-only";

function searchCall(status: HostedSearchCall["status"], callId = "search-1"): HostedSearchCall {
  return { callId, wire: "openai-responses", status, action: { type: "search", query: "ram" } };
}

/** Only ports are substituted: the retirement and retry decision code under test is real. */
function fixture(
  searchCalls: HostedSearchCall[] | undefined,
  options: {
    partial?: boolean;
    pendingTool?: boolean;
    pendingToolName?: "read_file" | "bash";
  } = {},
) {
  const toolName = options.pendingToolName ?? "bash";
  const assistant: Extract<NeutralMessage, { role: "assistant" }> = {
    role: "assistant",
    content: "original response",
    ...(searchCalls === undefined ? {} : { searchCalls }),
    ...(options.pendingTool
      ? {
          toolCalls: [
            {
              callId: "tool-1",
              name: toolName,
              arguments: toolName === "bash" ? '{"command":"echo ram"}' : '{"path":"ram.txt"}',
            },
          ],
        }
      : {}),
  };
  const history: NeutralMessage[] = [{ role: "user", content: "original task" }, assistant];
  const observations = new WeakMap<NeutralMessage, WorkerTaskObservation>();
  observations.set(
    assistant,
    options.partial
      ? { kind: "model-partial" }
      : { kind: "model-result", finishReason: "stop", usage: {}, model: "ram-model" },
  );
  const originalHistory = structuredClone(history);
  const identity = { agentId, generation: 1 };
  const declaration = {
    version: 1,
    intentId: "33333333-3333-4333-8333-333333333333",
    parentTaskId: parentId,
    parentAgentId: "ram-parent",
    parentGeneration: 1,
    task: "search task",
    caste: "scout",
    kind: "search",
    turns: 3,
    workspaceRoot: workspace,
    files: [],
    writeDomain: {
      root: { path: workspace, physical: workspace, key: workspace },
      kind: "read-only",
      targets: [],
    },
    permissionCeiling: "confirm",
  };
  const parent = {
    id: parentId,
    rootTaskId: parentId,
    parentTaskId: undefined,
    dependencies: [childId],
    status: "running",
  };
  const child = {
    id: childId,
    rootTaskId: parentId,
    parentTaskId: parentId,
    status: "failed",
    originalDelegation: declaration,
  };
  const source = {
    task: child,
    identity,
    actions: [],
    decisions: [],
    replaySafe: true,
    reason: "",
  };
  const retirementFact = { agentId, generation: 1 };
  let retired = false;
  const unexpected = (): never => {
    throw new Error("Unexpected RAM port invocation");
  };
  const bus = {
    taskGet: vi.fn((id: string) => {
      if (id === childId) return { task: child, signals: [] };
      if (id === parentId) return { task: parent, signals: [] };
      throw new Error(`Unexpected RAM task: ${id}`);
    }),
    executionSnapshot: vi.fn((id: string) => {
      if (id === childId) return { status: "failed", lease: undefined, execution: undefined };
      if (id === parentId) return { status: "running", lease: undefined, execution: undefined };
      throw new Error(`Unexpected RAM task: ${id}`);
    }),
    delegationHistory: vi.fn((id: string): DelegationHistory => {
      if (id !== childId) throw new Error(`Unexpected RAM history: ${id}`);
      return {
        ...source,
        ...(retired ? { retirement: retirementFact } : {}),
      } as unknown as DelegationHistory;
    }),
    retireDelegation: vi.fn(() => {
      retired = true;
      return retirementFact;
    }),
    retryChild: vi.fn(unexpected),
    abandonChild: vi.fn(unexpected),
  };
  const owner = { antId: agentId, identity, returned: true, done: Promise.resolve() };
  const tasks = { capture: vi.fn(() => owner), startupFailure: vi.fn(() => undefined) };
  const historyPort = {
    assertSettled: vi.fn(),
    closedSource: vi.fn(() => ({
      taskId: childId,
      rootTaskId: parentId,
      agentId,
      generation: 1,
      path: undefined,
      history,
      observations,
    })),
    release: vi.fn(),
  };
  const subtasks = {
    meta: new Map([[childId, { parentTaskId: parentId }]]),
    ants: new Map([[childId, agentId]]),
    reservedFiles: new Map<string, string[]>(),
    releaseParent: vi.fn(),
  };
  const registration = { unregister: vi.fn() };
  const retirement = new ScoutDelegationRetirement({
    bus,
    tasks,
    history: historyPort,
    registration,
    roots: new Map(),
    subtasks,
    scope: { release: vi.fn() },
    budget: { unload: vi.fn() },
    shutdown: new AbortController().signal,
    parentDone: () => undefined,
  } as unknown as ConstructorParameters<typeof ScoutDelegationRetirement>[0]);

  return {
    assistant,
    history,
    observations,
    originalHistory,
    parent,
    source,
    bus,
    historyPort,
    retirement,
  };
}

function anthropicCall(status: HostedSearchCall["status"], callId = "search-1"): HostedSearchCall {
  return { ...searchCall(status, callId), wire: "anthropic-messages" };
}

function addAssistant(
  f: ReturnType<typeof fixture>,
  calls: HostedSearchCall[],
  observation: WorkerTaskObservation,
): Extract<NeutralMessage, { role: "assistant" }> {
  const message: Extract<NeutralMessage, { role: "assistant" }> = {
    role: "assistant",
    content: "later response",
    searchCalls: calls,
  };
  f.history.push(message);
  f.observations.set(message, observation);
  return message;
}

function modelObservation(): WorkerTaskObservation {
  return { kind: "model-result", finishReason: "stop", usage: {}, model: "ram-model" };
}

async function settle(f: ReturnType<typeof fixture>) {
  f.retirement.settle(childId);
  // The real receipt becomes confirmed in owner.done's microtask.
  await Promise.resolve();
  expect(f.historyPort.assertSettled).toHaveBeenCalledWith(childId);
  expect(f.historyPort.closedSource).toHaveBeenCalledWith(childId);
  expect(f.historyPort.release).toHaveBeenCalledWith(childId);
  expect(f.bus.retireDelegation).toHaveBeenCalledWith(childId, agentId, 1);
  return f.retirement.qualification(childId, f.bus.delegationHistory(childId));
}

describe("hosted-search evidence during original delegation retirement", () => {
  it.each(["in_progress", "searching", "incomplete", "unknown"] as const)(
    "holds %s as unconfirmed without changing the original history",
    async (status) => {
      const f = fixture([searchCall(status)], { partial: true });
      const proof = await settle(f);
      expect(proof).toMatchObject({
        replaySafe: false,
        unconfirmed: true,
        source: { kind: "worker-task-history", generation: 1, complete: true, messages: 2 },
      });
      expect(proof.reason).not.toBe("");
      expect(f.history).toEqual(f.originalHistory);
      expect(f.history[1]).toBe(f.assistant);
    },
  );

  it.each(["completed", "failed"] as const)(
    "preserves prior replay qualification for terminal %s search",
    async (status) => {
      const f = fixture([searchCall(status)]);
      const proof = await settle(f);
      expect(proof.replaySafe).toBe(true);
      expect(proof.unconfirmed).toBeUndefined();
      expect(f.history).toEqual(f.originalHistory);
    },
  );

  it("preserves qualification for legacy assistant history without searchCalls", async () => {
    const f = fixture(undefined);
    const proof = await settle(f);
    expect(proof.replaySafe).toBe(true);
    expect(proof.unconfirmed).toBeUndefined();
    expect(f.history).toEqual(f.originalHistory);
  });

  it("holds the whole original when any of several search calls is unconfirmed", async () => {
    const f = fixture([searchCall("completed", "one"), searchCall("unknown", "two")]);
    const proof = await settle(f);
    expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
    expect(f.history).toEqual(f.originalHistory);
  });

  it("does not infer a settlement from an identical call ID without a host link", async () => {
    const f = fixture([anthropicCall("unknown")]);
    addAssistant(f, [anthropicCall("completed")], modelObservation());
    const before = structuredClone(f.history);
    const proof = await settle(f);
    expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
    expect(f.history).toEqual(before);
  });

  it.each(["completed", "failed"] as const)(
    "settles the original assistant and ID only with a later host-linked %s outcome",
    async (status) => {
      const f = fixture([anthropicCall("unknown")]);
      const observation = modelObservation();
      const later = addAssistant(f, [anthropicCall(status)], observation);
      recordTaskSearchSettlements(observation, [{ source: f.assistant, callId: "search-1" }]);
      const before = structuredClone(f.history);
      const proof = await settle(f);
      expect(proof.replaySafe).toBe(true);
      expect(proof.unconfirmed).toBeUndefined();
      expect(f.history).toEqual(before);
      expect(f.history[1]).toBe(f.assistant);
      expect(f.history[2]).toBe(later);
    },
  );

  it.each(["other object", "other ID"] as const)(
    "does not settle an original search when the host link names an %s",
    async (mismatch) => {
      const f = fixture([anthropicCall("unknown")]);
      const observation = modelObservation();
      addAssistant(f, [anthropicCall("completed")], observation);
      recordTaskSearchSettlements(observation, [
        {
          source: mismatch === "other object" ? structuredClone(f.assistant) : f.assistant,
          callId: mismatch === "other ID" ? "other-search" : "search-1",
        },
      ]);
      const before = structuredClone(f.history);
      const proof = await settle(f);
      expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
      expect(f.history).toEqual(before);
    },
  );

  it("does not let an earlier host-linked result settle a later original search", async () => {
    const f = fixture([anthropicCall("unknown")]);
    const observation = modelObservation();
    const earlier = addAssistant(f, [anthropicCall("completed")], observation);
    recordTaskSearchSettlements(observation, [{ source: f.assistant, callId: "search-1" }]);
    f.history.pop();
    f.history.splice(1, 0, earlier);
    const before = structuredClone(f.history);
    const proof = await settle(f);
    expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
    expect(f.history).toEqual(before);
  });

  it.each(["model-result", "model-partial", "system"] as const)(
    "keeps %s hosted dispatch uncertainty despite a host-linked search outcome",
    async (kind) => {
      const f = fixture([anthropicCall("unknown")]);
      const observation: WorkerTaskObservation =
        kind === "model-result"
          ? {
              kind: "model-result",
              finishReason: "stop",
              usage: {},
              model: "ram-model",
              hostedDispatchUnconfirmed: true,
            }
          : kind === "model-partial"
            ? { kind: "model-partial", hostedDispatchUnconfirmed: true }
            : modelObservation();
      addAssistant(f, [anthropicCall("completed")], observation);
      recordTaskSearchSettlements(observation, [{ source: f.assistant, callId: "search-1" }]);
      if (kind === "system") {
        const marker: NeutralMessage = { role: "system", content: "dispatch unconfirmed" };
        f.history.push(marker);
        f.observations.set(marker, { kind: "hosted-search-dispatch-unconfirmed" });
      }
      const before = structuredClone(f.history);
      const proof = await settle(f);
      expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
      expect(f.history).toEqual(before);
    },
  );

  it("does not relabel an independent unsafe tool history as a temporary search hold", async () => {
    const f = fixture([searchCall("unknown")], { pendingTool: true });
    const proof = await settle(f);
    expect(proof.replaySafe).toBe(false);
    expect(proof.unconfirmed).toBeUndefined();
    expect(proof.reason).not.toBe("");
    expect(f.history).toEqual(f.originalHistory);
  });

  it.each(["read_file", "bash"] as const)(
    "keeps the search temporarily unconfirmed when %s has matching not-dispatched evidence",
    async (name) => {
      const f = fixture([searchCall("unknown")], {
        partial: true,
        pendingTool: true,
        pendingToolName: name,
      });
      const tool: NeutralMessage = {
        role: "tool",
        toolCallId: "tool-1",
        name,
        content: "not dispatched",
      };
      f.history.push(tool);
      const observation = {
        kind: "tool-not-dispatched",
        callId: "tool-1",
        name,
      } as unknown as WorkerTaskObservation;
      recordTaskUnsentTool(observation, { source: f.assistant, callId: "tool-1", name });
      f.observations.set(tool, observation);
      const before = structuredClone(f.history);
      const proof = await settle(f);
      expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
      expect(f.history).toEqual(before);
      expect(f.history[1]).toBe(f.assistant);
      expect(f.history[2]).toBe(tool);
    },
  );

  it.each(["read_file", "bash"] as const)(
    "keeps %s permanently unsafe when its not-dispatched evidence is missing or mismatched",
    async (name) => {
      for (const mismatch of [
        "missing",
        "unlinked",
        "source",
        "linkCallId",
        "linkName",
        "observationCallId",
        "observationName",
      ] as const) {
        const f = fixture([searchCall("unknown")], {
          partial: true,
          pendingTool: true,
          pendingToolName: name,
        });
        const tool: NeutralMessage = {
          role: "tool",
          toolCallId: "tool-1",
          name,
          content: "not dispatched",
        };
        f.history.push(tool);
        if (mismatch !== "missing") {
          const otherName = name === "bash" ? "read_file" : "bash";
          const observation = {
            kind: "tool-not-dispatched",
            callId: mismatch === "observationCallId" ? "other-tool" : "tool-1",
            name: mismatch === "observationName" ? otherName : name,
          } as unknown as WorkerTaskObservation;
          if (mismatch !== "unlinked")
            recordTaskUnsentTool(observation, {
              source: mismatch === "source" ? structuredClone(f.assistant) : f.assistant,
              callId: mismatch === "linkCallId" ? "other-tool" : "tool-1",
              name: mismatch === "linkName" ? otherName : name,
            });
          f.observations.set(tool, observation);
        }
        const before = structuredClone(f.history);
        const proof = await settle(f);
        expect(proof.replaySafe, mismatch).toBe(false);
        expect(proof.unconfirmed, mismatch).toBeUndefined();
        expect(proof.reason, mismatch).not.toBe("");
        expect(f.history, mismatch).toEqual(before);
      }
    },
  );

  it.each(["missing", "source", "callId", "name", "duplicate"] as const)(
    "keeps a complete result permanently unsafe when unsent evidence has %s",
    async (mismatch) => {
      const f = fixture(undefined, { pendingTool: true, pendingToolName: "bash" });
      const call = f.assistant.toolCalls?.[0];
      if (call === undefined) throw new Error("missing fixture call");
      if (mismatch === "duplicate") f.assistant.toolCalls?.push({ ...call });
      const tool: NeutralMessage = {
        role: "tool",
        toolCallId: call.callId,
        name: call.name,
        content: "not dispatched",
      };
      f.history.push(tool);
      if (mismatch !== "missing") {
        const observation: WorkerTaskObservation = {
          kind: "tool-not-dispatched",
          callId: call.callId,
          name: call.name,
        };
        recordTaskUnsentTool(observation, {
          source: mismatch === "source" ? structuredClone(f.assistant) : f.assistant,
          callId: mismatch === "callId" ? "other-call" : call.callId,
          name: mismatch === "name" ? "read_file" : call.name,
        });
        f.observations.set(tool, observation);
      }
      const proof = await settle(f);
      expect(proof.replaySafe).toBe(false);
      expect(proof.unconfirmed).toBeUndefined();
      expect(proof.reason).not.toBe("");
    },
  );

  it("keeps an earlier dispatched external tool permanently unsafe", async () => {
    const f = fixture(undefined, { pendingTool: true, pendingToolName: "read_file" });
    f.assistant.toolCalls?.unshift({
      callId: "earlier-call",
      name: "bash",
      arguments: '{"command":"echo ram"}',
    });
    const completed: NeutralMessage = {
      role: "tool",
      toolCallId: "earlier-call",
      name: "bash",
      content: "completed",
    };
    const unsent: NeutralMessage = {
      role: "tool",
      toolCallId: "tool-1",
      name: "read_file",
      content: "not dispatched",
    };
    f.history.push(completed, unsent);
    f.observations.set(completed, { kind: "tool-result" });
    const observation: WorkerTaskObservation = {
      kind: "tool-not-dispatched",
      callId: "tool-1",
      name: "read_file",
    };
    recordTaskUnsentTool(observation, {
      source: f.assistant,
      callId: "tool-1",
      name: "read_file",
    });
    f.observations.set(unsent, observation);
    const proof = await settle(f);
    expect(proof.replaySafe).toBe(false);
    expect(proof.unconfirmed).toBeUndefined();
    expect(proof.reason).toContain("外部工具副作用");
  });

  it("reports both output and hosted search uncertainty", async () => {
    const f = fixture([searchCall("unknown")], {
      pendingTool: true,
      pendingToolName: "read_file",
    });
    const tool: NeutralMessage = {
      role: "tool",
      toolCallId: "tool-1",
      name: "read_file",
      content: "not dispatched",
    };
    const observation: WorkerTaskObservation = {
      kind: "tool-not-dispatched",
      callId: "tool-1",
      name: "read_file",
    };
    f.history.push(tool);
    recordTaskUnsentTool(observation, { source: f.assistant, callId: "tool-1", name: "read_file" });
    f.observations.set(tool, observation);
    const proof = await settle(f);
    expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
    expect(proof.reason).toContain("模型输出安全状态未确认");
    expect(proof.reason).toContain("厂商搜索状态未确认");
  });

  it.each(["unknown hosted search", "protected complete model result"] as const)(
    "returns a temporary retry rejection for %s without an attempt, abandonment or parent cancellation",
    async (scenario) => {
      const f =
        scenario === "unknown hosted search"
          ? fixture([searchCall("unknown")], { partial: true })
          : fixture(undefined, { pendingTool: true, pendingToolName: "bash" });
      if (scenario === "protected complete model result") {
        const tool: NeutralMessage = {
          role: "tool",
          toolCallId: "tool-1",
          name: "bash",
          content: "not dispatched",
        };
        const observation: WorkerTaskObservation = {
          kind: "tool-not-dispatched",
          callId: "tool-1",
          name: "bash",
        };
        f.history.push(tool);
        recordTaskUnsentTool(observation, { source: f.assistant, callId: "tool-1", name: "bash" });
        f.observations.set(tool, observation);
      }
      const before = structuredClone(f.history);
      const proof = await settle(f);
      expect(proof).toMatchObject({ replaySafe: false, unconfirmed: true });
      const readConfig = vi.fn(async (): Promise<never> => {
        throw new Error("The RAM scout does not read configuration");
      });
      const selection = await selectSubtaskPlan(
        {
          task: "search task",
          caste: "scout",
          kind: "search",
          turns: 3,
          files: [],
          parentTaskId: parentId,
          parentSignal: undefined,
          workspaceRoot: workspace,
        },
        {
          taskId: parentId,
          kind: "session",
          semanticRoot: workspace,
          sourceExecutionRoot: workspace,
          execution: {} as never,
          assertCurrent: () => undefined,
        },
        "confirm",
        readConfig,
      );
      if (!("plan" in selection)) throw new Error(selection.reason);
      const cancel = vi.fn(async () => undefined);
      const accept = vi.fn(async () => {
        throw new Error("Unexpected attempt admission");
      });
      const reserve = vi.fn(() => {
        throw new Error("Unexpected attempt reservation");
      });
      const qualify = vi.fn((id: string, source: DelegationHistory) =>
        f.retirement.qualification(id, source),
      );
      const deps = {
        bus: f.bus,
        queue: { reserve },
        budget: undefined,
        registry: undefined,
        scope: {},
        config: {},
        canDispatch: () => true,
        capture: () => ({
          identity: { agentId: "ram-parent", generation: 1 },
          assertCurrent: () => undefined,
          signals: [],
          ancestors: [parentId],
        }),
        descendants: () => [],
        qualify,
        cancel,
        onError: vi.fn(),
        planForRetry: () => selection.plan,
        accept,
      } as unknown as SubtaskDecisionDeps;
      const result = await retrySubtask(
        {
          taskId: childId,
          decisionId: "44444444-4444-4444-8444-444444444444",
          reason: "original search outcome unknown",
          methodChange: "inspect the original result before selecting another method",
        },
        { parentTaskId: parentId, parentSignal: undefined, workspaceRoot: workspace },
        deps,
      );
      expect(result).toMatchObject({
        kind: "rejected",
        taskId: childId,
        created: false,
        cancelRequested: false,
        parentStatus: "running",
        reason: proof.reason,
      });
      expect(qualify).toHaveBeenCalledOnce();
      expect(readConfig).not.toHaveBeenCalled();
      expect(f.bus.retryChild).not.toHaveBeenCalled();
      expect(f.bus.abandonChild).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(accept).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(f.parent.dependencies).toEqual([childId]);
      expect(f.source.decisions).toEqual([]);
      expect(f.history).toEqual(before);
    },
  );
});
