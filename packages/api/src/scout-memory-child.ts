import { z } from "zod";

import { projectMemoryScopes } from "@codant/core/memory";
import type { VerifyChildMemorySource } from "@codant/core/memory";
import type { PheromoneBus } from "@codant/core/bus";

import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import { verifyChildMemoryParentHistory } from "./scout-memory-parent-proof.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const acceptanceSchema = z.strictObject({
  source: z.literal("hunt-delivery-confirmed"),
  artifactId: z.uuid(),
  candidateSHA256: digest,
  checkPlanSHA256: digest,
  deliverable: z.literal("answer"),
  answerSHA256: digest,
});

/** The completed child can be verified while its original parent still waits for its answer. */
export function scoutChildMemoryVerifier(
  bus: PheromoneBus,
  inventory: HuntArtifactInventory,
  directory: string,
): VerifyChildMemorySource {
  return async (source, trace, files, signal) => {
    signal?.throwIfAborted();
    const { delegation, reads, answerSHA256 } = trace;
    if (
      source.status !== "completed" ||
      source.taskId !== delegation.childTaskId ||
      source.rootTaskId !== delegation.parentTaskId ||
      projectMemoryScopes(source.workspaceRoot)[0] !== delegation.scope
    )
      return false;
    const history = bus.delegationHistory(source.taskId);
    const { task } = history;
    const originalCompletion = history.completion;
    const intent = task.originalDelegation;
    const state = task.execution;
    if (
      history.source !== "journal" ||
      !history.sourceComplete ||
      task.id !== source.taskId ||
      task.rootTaskId !== source.rootTaskId ||
      task.parentTaskId !== delegation.parentTaskId ||
      task.title !== source.title ||
      task.status !== "completed" ||
      task.retryAttempt !== undefined ||
      !task.acceptanceMet ||
      task.lease !== undefined ||
      task.nextGeneration !== source.generation ||
      task.acceptanceGeneration !== source.generation ||
      history.identity?.agentId !== source.agentId ||
      history.identity.generation !== source.generation ||
      state?.activeAction !== undefined ||
      state?.blocked !== undefined ||
      state?.cancel !== undefined ||
      state?.receipt?.outcome === "unknown" ||
      intent?.intentId !== delegation.intentId ||
      intent.parentTaskId !== delegation.parentTaskId ||
      intent.parentAgentId !== delegation.parentAgentId ||
      intent.parentGeneration !== delegation.parentGeneration ||
      intent.task !== source.title ||
      intent.caste !== "scout" ||
      intent.files.length !== 0 ||
      intent.writeDomain.kind !== "read-only" ||
      originalCompletion?.agentId !== source.agentId ||
      originalCompletion.generation !== source.generation
    )
      return false;
    let raw: unknown;
    try {
      raw = JSON.parse(originalCompletion.evidence);
    } catch {
      return false;
    }
    const acceptance = acceptanceSchema.safeParse(raw);
    if (!acceptance.success || acceptance.data.answerSHA256 !== answerSHA256) return false;

    const parent = bus.taskGet(delegation.parentTaskId).task;
    if (parent.rootTaskId !== parent.id || parent.parentTaskId !== undefined) return false;
    if (
      !(await verifyChildMemoryParentHistory(
        directory,
        delegation,
        {
          workspaceRoot: source.workspaceRoot,
          parentTitle: parent.title,
          childTitle: source.title,
        },
        signal,
        files,
      ))
    )
      return false;

    if (
      !(await inventory.verifyMemoryArtifacts(
        {
          workspaceRoot: source.workspaceRoot,
          parent: {
            taskId: delegation.parentTaskId,
            agentId: delegation.parentAgentId,
            generation: delegation.parentGeneration,
            artifactId: delegation.parentArtifactId,
          },
          child: {
            taskId: source.taskId,
            agentId: source.agentId,
            generation: source.generation,
            intentId: delegation.intentId,
            delegatedWorkspaceRoot: intent.workspaceRoot,
            artifactId: acceptance.data.artifactId,
            candidateSHA256: acceptance.data.candidateSHA256,
            checkPlanSHA256: acceptance.data.checkPlanSHA256,
          },
          reads,
        },
        signal,
      ))
    )
      return false;

    signal?.throwIfAborted();
    const current = bus.taskGet(task.id).task;
    return (
      current.status === "completed" &&
      bus.terminalTaskGeneration(task.id) === source.generation &&
      projectMemoryScopes(source.workspaceRoot)[0] === delegation.scope
    );
  };
}
