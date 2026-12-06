import { isDeepStrictEqual } from "node:util";

import type { BusCommands } from "./command-draft.js";
import {
  childDecisionFingerprint,
  recordDelegationFact,
  validateDelegationCommandFacts,
} from "./delegation-facts.js";
import type { ChildDecision, DelegationRetired } from "./delegation-facts.js";
import type { ExecutionControl } from "./execution-state.js";
import { projectFacts } from "./journal.js";
import type { ProjectionRow } from "./journal.js";
import { BusError } from "./signals.js";
import type { TaskCard } from "./task.js";

type StartedAction = NonNullable<ExecutionControl["activeAction"]>;
type Receipt = NonNullable<ExecutionControl["receipt"]>;
export interface DelegationAction {
  readonly started: StartedAction;
  readonly journalSeq: number;
  readonly factIndex: number;
  receipt?: Receipt;
  everUnknown: boolean;
}
export interface DelegationHistory {
  readonly source: "journal" | "committed-memory";
  readonly throughSeq: number;
  readonly sourceComplete: boolean;
  readonly task: TaskCard;
  readonly identity?: { agentId: string; generation: number };
  /** Exact acceptance from the original task.complete command, before later evidence append. */
  readonly completion?: { agentId: string; generation: number; evidence: string };
  readonly retirement?: DelegationRetired;
  readonly decisions: readonly ChildDecision[];
  readonly actions: readonly DelegationAction[];
  readonly replaySafe: boolean;
  readonly reason: string;
}

/** Full original generations, not the last TaskCard receipt or a model-authored JSON note. */
export function readDelegationHistory(commands: BusCommands, taskId: string): DelegationHistory {
  return commands.guardStorage(() => {
    const header = commands.authoritative("task", taskId);
    if (header?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
    const source = commands.delegationReceipts;
    const throughSeq = source.throughSeq;
    const rows = new Map<string, ProjectionRow>();
    const selected = new Set([taskId, header.value.parentTaskId ?? taskId]);
    if (header.value.retryAttempt !== undefined)
      selected.add(header.value.retryAttempt.previousTaskId);
    const actions = new Map<string, DelegationAction>();
    const seen = new Set<string>();
    const decisions: ChildDecision[] = [];
    let identity: { agentId: string; generation: number } | undefined;
    let retirement: DelegationRetired | undefined;
    let completion: DelegationHistory["completion"];
    const lookup = (kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined =>
      kind === "task" ? rows.get(id) : undefined;
    for (const entry of source.entries(throughSeq)) {
      if (
        ((entry.command === "task.retryChild" || entry.command === "task.abandonChild") &&
          entry.facts.some((fact) => fact.kind === "task.patch" && selected.has(fact.id))) ||
        entry.facts.some(
          (fact) =>
            (fact.kind === "task.childDecision" && fact.taskId === taskId) ||
            (fact.kind === "task.create" &&
              fact.task.retryAttempt !== undefined &&
              (fact.task.id === taskId || fact.task.retryAttempt.previousTaskId === taskId)),
        )
      )
        validateDelegationCommandFacts(
          entry.facts,
          (id) => {
            const task = rows.get(id);
            return task?.kind === "task" ? task.value : undefined;
          },
          entry.command,
        );
      for (const [factIndex, fact] of entry.facts.entries()) {
        if (
          (fact.kind === "task.create" && selected.has(fact.task.id)) ||
          (fact.kind === "task.patch" && selected.has(fact.id))
        ) {
          if (fact.kind === "task.create" && fact.task.originalDelegation !== undefined) {
            const original = fact.task.originalDelegation;
            const parent = rows.get(original.parentTaskId);
            const actor = fact.task.retryAttempt;
            if (
              parent?.kind !== "task" ||
              parent.value.lease?.agentId !== (actor?.agentId ?? original.parentAgentId) ||
              parent.value.lease.generation !== (actor?.generation ?? original.parentGeneration)
            )
              throw new Error("Delegation creation lacks its actual original parent claim prefix");
          }
          for (const row of projectFacts(
            [fact],
            lookup,
            entry.recordedAt,
            entry.command,
            entry.journalSeq,
          ))
            rows.set(row.value.id, row);
          if (fact.kind !== "task.patch" || fact.id !== taskId) continue;
          if (fact.set.lease !== undefined) identity = fact.set.lease;
          if (header.value.originalDelegation === undefined) continue; // Legacy cards remain readable, never acquire invented eligibility.
          if (
            entry.command === "task.complete" &&
            identity !== undefined &&
            fact.set.acceptanceGeneration === identity.generation &&
            fact.set.acceptanceMet === true &&
            fact.clear?.includes("lease") &&
            fact.set.acceptanceEvidence !== undefined &&
            entry.facts
              .slice(factIndex + 1)
              .some(
                (next) =>
                  next.kind === "task.patch" &&
                  next.id === taskId &&
                  next.set.status === "completed",
              )
          ) {
            if (completion !== undefined)
              throw new Error("Duplicate original delegation completion");
            completion = Object.freeze({
              agentId: identity.agentId,
              generation: identity.generation,
              evidence: fact.set.acceptanceEvidence,
            });
          }
          const control = fact.set.execution;
          const started = control?.activeAction;
          if (started !== undefined) {
            const previous = actions.get(started.actionId);
            if (previous !== undefined && !isDeepStrictEqual(previous.started, started))
              throw new Error("Conflicting original action identity");
            if (previous === undefined) {
              if (
                entry.command !== "action.begin" ||
                identity?.agentId !== started.agentId ||
                identity.generation !== started.generation
              )
                throw new Error("Action has no original dispatch and claim source");
              actions.set(started.actionId, {
                started,
                journalSeq: entry.journalSeq,
                factIndex,
                everUnknown: false,
              });
            }
          }
          const receipt = control?.receipt;
          if (receipt !== undefined) {
            const action = actions.get(receipt.actionId);
            if (
              !action ||
              action.started.agentId !== receipt.agentId ||
              action.started.generation !== receipt.generation ||
              action.started.fingerprint !== receipt.fingerprint
            )
              throw new Error("Action receipt lacks its original dispatch identity");
            if (!isDeepStrictEqual(action.receipt, receipt)) {
              if (
                entry.command !== "action.settle" &&
                entry.command !== "daemon.recoverInterrupted"
              )
                throw new Error("Action outcome has no original settlement command");
              action.receipt = receipt;
            }
            action.everUnknown ||= receipt.outcome === "unknown";
          }
          continue;
        }
        if (
          (fact.kind !== "task.delegationRetired" && fact.kind !== "task.childDecision") ||
          fact.taskId !== taskId
        )
          continue;
        recordDelegationFact(fact, seen);
        if (fact.kind === "task.delegationRetired") {
          projectFacts([fact], lookup, entry.recordedAt, entry.command, entry.journalSeq);
          if (
            identity?.agentId !== fact.agentId ||
            identity.generation !== fact.generation ||
            fact.actionThroughSeq !== entry.journalSeq - 1
          )
            throw new Error(
              "Retirement does not cover its original identity and full action prefix",
            );
          retirement = fact;
        } else {
          projectFacts([fact], lookup, entry.recordedAt, entry.command, entry.journalSeq);
          if (
            entry.command !== "task.abandonChild" ||
            fact.parentTaskId !== header.value.parentTaskId ||
            fact.logicalTaskId !== (header.value.retryAttempt?.logicalTaskId ?? taskId) ||
            fact.requestFingerprint !== childDecisionFingerprint(fact)
          )
            throw new Error("Decision lacks its original successful command receipt");
          decisions.push(fact);
        }
      }
    }
    const original = rows.get(taskId);
    const parent = rows.get(header.value.parentTaskId ?? taskId);
    const sourceComplete =
      original?.kind === "task" &&
      parent?.kind === "task" &&
      isDeepStrictEqual(original.value, header.value);
    if (header.value.originalDelegation !== undefined && !sourceComplete)
      throw new Error("Delegation original history disagrees with its current projection");
    let reason = !sourceComplete
      ? "缺实际父/子创建或完整提交前缀，不能补猜决定来源"
      : header.value.originalDelegation === undefined
        ? "旧任务缺完整原委派，不能补猜重试资格"
        : "";
    for (const action of actions.values()) {
      const outcome = action.receipt?.outcome;
      if (action.everUnknown || outcome === undefined || outcome === "unknown")
        reason ||= "原动作 active/unknown 或缺完整结算，成果须保留核查";
      else if (outcome !== "notDispatched" && !["file", "patch"].includes(action.started.kind))
        reason ||= "原外部命令/MCP/hook/merge 已派发，副作用无法证明可重放";
      else if (outcome === "failed")
        reason ||= "原文件/补丁失败缺完整关闭或部分写证明，不能靠最后 receipt 重试";
    }
    return {
      source: source.source,
      throughSeq,
      sourceComplete,
      task: header.value,
      actions: [...actions.values()],
      decisions,
      ...(identity === undefined ? {} : { identity }),
      ...(sourceComplete && completion !== undefined ? { completion } : {}),
      ...(retirement === undefined ? {} : { retirement }),
      replaySafe: reason === "",
      reason,
    };
  });
}
