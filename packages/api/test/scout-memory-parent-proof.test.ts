import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ExecutionLease } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { NeutralMessage } from "@codant/core/model";
import { expect, it } from "vitest";

import { verifyChildMemoryParentHistory } from "../src/scout-memory-parent-proof.js";
import { ScoutTaskHistory } from "../src/scout-task-history.js";
import type { ChildProjectMemorySource } from "../src/scout-subtask-types.js";

it("verifies the original parent pair before the parent's later model call finishes", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "codant-parent-memory-proof-"));
  const parentTitle = "Delegate a read-only review";
  const childTitle = "Read the release checklist";
  const bus = new PheromoneBus(new FakeClock());
  const parent = bus.submit({ title: parentTitle });
  const parentAgentId = "parent-ant";
  const { generation: parentGeneration } = bus.claim(parent.id, parentAgentId);
  const execution = new ExecutionLease({
    bus,
    taskId: parent.id,
    generation: parentGeneration,
    agentId: parentAgentId,
  });
  const owners = new ScoutTaskHistory(bus, undefined, workspaceRoot);
  const dir = join(workspaceRoot, "task-history");
  const args = JSON.stringify({ task: childTitle, caste: "scout", files: [] });
  const source: ChildProjectMemorySource = {
    version: 1,
    scope: `v3-project-${"a".repeat(64)}`,
    parentTaskId: parent.id,
    parentAgentId,
    parentGeneration,
    parentArtifactId: randomUUID(),
    childTaskId: randomUUID(),
    intentId: randomUUID(),
    callId: "call_spawn",
    argumentsSHA256: createHash("sha256").update(args).digest("hex"),
  };
  const identity = { workspaceRoot, parentTitle, childTitle };
  try {
    const capture = owners.begin(
      parent.id,
      workspaceRoot,
      execution,
      parentAgentId,
      parentGeneration,
    );
    const spawn: NeutralMessage = {
      role: "assistant",
      content: "",
      toolCalls: [{ name: "spawn_ant", callId: source.callId, arguments: args }],
    };
    const tool: NeutralMessage = {
      role: "tool",
      name: "spawn_ant",
      toolCallId: source.callId,
      content: `子任务已排队（将自动派出）：taskId=${source.childTaskId}（等待容量）。用 wait_ants 收集结果。`,
    };
    const wait: NeutralMessage = {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          name: "wait_ants",
          callId: "call_wait",
          arguments: JSON.stringify({ taskIds: [source.childTaskId] }),
        },
      ],
    };
    const action = {
      kind: "model-result",
      finishReason: "tool_use",
      usage: {},
      model: "fixture:parent",
    } as const;
    capture.observations.set(spawn, action);
    capture.observations.set(tool, { kind: "tool-result" });
    capture.observations.set(wait, action);
    capture.history.push({ role: "user", content: parentTitle }, spawn);
    await capture.persistHistory();
    await expect(verifyChildMemoryParentHistory(dir, source, identity)).rejects.toThrow("派工回执");

    capture.history.push(tool, wait);
    await capture.persistHistory();
    await expect(verifyChildMemoryParentHistory(dir, source, identity)).resolves.toBe(true);
    for (const changed of [
      { ...source, parentGeneration: parentGeneration + 1 },
      { ...source, childTaskId: randomUUID() },
      { ...source, argumentsSHA256: "b".repeat(64) },
    ]) {
      await expect(verifyChildMemoryParentHistory(dir, changed, identity)).resolves.toBe(false);
    }
    await expect(
      verifyChildMemoryParentHistory(dir, source, {
        ...identity,
        childTitle: "Read a different file",
      }),
    ).resolves.toBe(false);
  } finally {
    try {
      await owners.close(parent.id);
    } finally {
      execution.close();
      await owners.drain();
    }
  }
});
