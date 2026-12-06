import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { originalDelegationSchema, PheromoneBus, systemClock } from "../src/bus/index.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { createWriteDomain } from "../src/ant/write-domain.js";
import { runToolStep } from "../src/ant/tool-step.js";
import type { TaskToolCapture } from "../src/ant/tool-step.js";
import type { DelegateBridge } from "../src/ant/delegate.js";
import type { WorkerToolDeps } from "../src/ant/worker-tool-deps.js";
import type { HookEngine } from "../src/hooks.js";
import type { NeutralMessage } from "../src/model/types.js";

function fixture(mode: "hunt" | "session", proof: "yes" | "no" | "storage") {
  const bus = new PheromoneBus(systemClock()),
    task = bus.submit({ title: "answer delegation" }),
    identity = bus.claim(task.id, "parent"),
    execution = new ExecutionLease({
      bus,
      taskId: task.id,
      agentId: "parent",
      generation: identity.generation,
    });
  const originalError = new BusStorageError(new Error("original storage failure"));
  const bridge: DelegateBridge = {
    spawnSubtask: async () => ({ taskId: "child", decision: "dispatch", reason: "accepted" }),
    waitSubtasks: async () => [
      {
        taskId: "child",
        status: "completed",
        summary: "",
        resourcesSettled: true,
        cancelRequested: false,
      },
    ],
    retrySubtask: async () => {
      throw new Error("not used");
    },
    abandonSubtask: async () => {
      throw new Error("not used");
    },
    consumeSafeAnswerCoordination: () => {
      if (proof === "storage") throw originalError;
      return proof === "yes";
    },
  };
  const authority = new WorkerWriteAuthority(
    bus,
    "parent",
    undefined,
    undefined,
    undefined,
    () => execution,
  );
  const tool = new WorkerToolExecution({
    bus,
    id: "parent",
    workspaceRoot: "D:/ram-workspace",
    sourceKind: mode,
    ...(mode === "hunt" ? { huntExecutionRoot: {} } : {}),
    getExecution: () => execution,
    assertCurrent: () => execution.assertCurrent(),
    readResources: { assertSettled: () => undefined },
    readScope: {},
    sessionApproved: new Set(),
    authority,
    delegate: bridge,
    delegateTaskId: task.id,
  } as unknown as WorkerToolDeps);
  const context = {
    taskId: task.id,
    generation: identity.generation,
    mode: "auto" as const,
    sessionId: "fixture",
    engine: { enabled: false } as HookEngine,
  };
  return { tool, context, execution, originalError };
}

describe("answer delegation activity", () => {
  it("keeps the original completion separate from later appended task evidence", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "codant-delegation-completion-"));
    const domain = createWriteDomain(workspace, [], "scout");
    const bus = new PheromoneBus(systemClock());
    const parent = bus.submit({ title: "Confirm the report convention" });
    const { generation } = bus.claim(parent.id, "parent");
    const title = "Read the report convention";
    const [child] = bus.decompose(parent.id, "parent", generation, [
      {
        title,
        originalDelegation: originalDelegationSchema.parse({
          version: 1,
          intentId: randomUUID(),
          parentTaskId: parent.id,
          parentAgentId: "parent",
          parentGeneration: generation,
          task: title,
          caste: "scout",
          kind: "other",
          turns: 2,
          workspaceRoot: domain.root.path,
          files: [],
          writeDomain: JSON.parse(JSON.stringify(domain)) as unknown,
          permissionCeiling: "plan",
        }),
      },
    ]);
    if (child === undefined) throw new Error("Original child missing");
    const observed = bus.claim(child.id, "child-ant");
    const evidence = JSON.stringify({ source: "hunt-delivery-confirmed", deliverable: "answer" });
    expect(bus.delegationHistory(child.id).completion).toBeUndefined();
    bus.complete(child.id, "child-ant", observed.generation, evidence);
    bus.appendEvidence(child.id, "Memory work accepted after the answer");
    const source = bus.delegationHistory(child.id);
    expect(source.task.acceptanceEvidence).toContain("Memory work accepted after the answer");
    expect(source.completion).toEqual({
      agentId: "child-ant",
      generation: observed.generation,
      evidence,
    });
  });

  it.each([
    ["hunt", "yes", 2, 0],
    ["hunt", "no", 0, 2],
    ["session", "yes", 0, 2],
  ] as const)("classifies only a host-confirmed %s answer", async (kind, proof, local, unknown) => {
    const f = fixture(kind, proof);
    try {
      await f.tool.executeWithHooksResult(
        "spawn_ant",
        '{"task":"read","caste":"scout"}',
        f.context,
      );
      await f.tool.executeWithHooksResult(
        "wait_ants",
        '{"taskIds":["child"],"timeoutS":0}',
        f.context,
      );
      expect(f.execution.activity).toMatchObject({
        toolCalls: 2,
        localCalls: local,
        unclassifiedCalls: unknown,
      });
    } finally {
      f.execution.close();
    }
  });

  it("retains the acquired child receipt before propagating the original storage failure", async () => {
    const f = fixture("hunt", "storage"),
      history: NeutralMessage[] = [];
    try {
      await expect(
        runToolStep(
          { callId: "call-1", name: "spawn_ant", arguments: '{"task":"read","caste":"scout"}' },
          history,
          () =>
            f.tool.executeWithHooksResult(
              "spawn_ant",
              '{"task":"read","caste":"scout"}',
              f.context,
            ),
        ),
      ).rejects.toBe(f.originalError);
      expect(history).toContainEqual(
        expect.objectContaining({
          role: "tool",
          toolCallId: "call-1",
          content: expect.stringContaining("taskId=child"),
        }),
      );
      expect(f.execution.activity.unclassifiedCalls).toBe(1);
    } finally {
      f.execution.close();
    }
  });

  it("persists the acquired receipt through the original task capture before propagating failure", async () => {
    const f = fixture("hunt", "storage"),
      captured: string[] = [];
    let persisted = 0;
    const capture: TaskToolCapture = {
      capture: (result) => captured.push(result.output),
      captureHook: () => undefined,
      persist: async () => {
        persisted += 1;
      },
    };
    try {
      await expect(
        runToolStep(
          { callId: "call-1", name: "spawn_ant", arguments: '{"task":"read","caste":"scout"}' },
          [],
          () =>
            f.tool.executeWithHooksResult("spawn_ant", '{"task":"read","caste":"scout"}', {
              ...f.context,
              taskCapture: capture,
            }),
          undefined,
          undefined,
          capture,
        ),
      ).rejects.toBe(f.originalError);
      expect(captured).toEqual([expect.stringContaining("taskId=child")]);
      expect(persisted).toBe(1);
      expect(f.execution.activity.unclassifiedCalls).toBe(1);
    } finally {
      f.execution.close();
    }
  });
});
