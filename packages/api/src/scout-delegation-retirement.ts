import { createHash } from "node:crypto";

import {
  compileToolGlob,
  compileToolRegex,
  envelopesOf,
  scoutToolSpecs,
  taskSearchSettlements,
  taskUnsentTool,
} from "@codant/core/ant";
import type { WriteScopeRegistry } from "@codant/core/ant";
import { BusError, TERMINAL_STATUSES } from "@codant/core/bus";
import type { DelegationHistory, PheromoneBus, TaskPublicView } from "@codant/core/bus";
import type { ModelBudgetOwner, NeutralMessage } from "@codant/core/model";

import type { ScoutAntRegistration } from "./scout-ant-registration.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { ScoutSubtasks } from "./scout-subtasks.js";

type Identity = { agentId: string; generation: number };
type ReplayProof = {
  replaySafe: boolean;
  reason: string;
  /** Host evidence is incomplete; this is not a permanent rejection. */
  unconfirmed?: true;
  source:
    | {
        version: 1;
        kind: "worker-task-history";
        taskId: string;
        rootTaskId: string;
        agentId: string;
        generation: number;
        path: string | undefined;
        messages: number;
        scannedMessages: number;
        complete: boolean;
        digest: string;
      }
    | {
        version: 1;
        kind: "task-startup-failure";
        taskId: string;
        rootTaskId: string;
        parentTaskId: string;
        agentId: string;
        generation: number;
        executionStarted: false;
        factConfirmed: true;
        error: string;
      };
};
type Receipt = {
  identity: Identity;
  parentTaskId: string;
  done: Promise<void>;
  confirmed: boolean;
  certified: boolean;
  proof: ReplayProof;
};
const READS = new Set([
  "read_file",
  "grep",
  "glob",
  "list_dir",
  "memory_search",
  "memory_read",
  "git_status",
  "git_diff",
  "git_log",
  "git_blame",
  "web_fetch",
  "web_search",
]);
const WRITES = new Set(["write_file", "edit_file", "apply_patch"]);

/** Only guards reached before any tool IO are inferred from the original complete parameters. */
function invalidReadParameters(name: string, args: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return true;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  const input = value as Record<string, unknown>;
  const spec = scoutToolSpecs().find((tool) => tool.name === name);
  if (spec !== undefined) {
    const required = spec.parameters["required"];
    if (
      Array.isArray(required) &&
      required.some((key) => typeof key === "string" && !Object.hasOwn(input, key))
    )
      return true;
  }
  if (name === "read_file")
    return (
      typeof input["path"] !== "string" ||
      input["path"].length === 0 ||
      ["offset", "limit"].some(
        (key) =>
          input[key] !== undefined &&
          (typeof input[key] !== "number" ||
            !Number.isSafeInteger(input[key]) ||
            Number(input[key]) < 1),
      )
    );
  if (name === "glob" || name === "grep") {
    const pattern = input["pattern"];
    if (typeof pattern !== "string" || pattern.length === 0) return true;
    try {
      if (name === "glob") compileToolGlob(pattern);
      else {
        compileToolRegex(pattern);
        const filter = input["glob"];
        if (typeof filter === "string" && filter.length > 0) compileToolGlob(filter, true);
      }
    } catch {
      return true;
    } // The real tool rejects these pure compilation failures before IO.
  }
  return false;
}

/** Qualify the original full tools, never repaired model pairs or the last action receipt. */
function replayProof(
  raw: ReturnType<ScoutTaskHistory["closedSource"]>,
  original: DelegationHistory,
): ReplayProof {
  const pending = new Map<
    string,
    { name: string; arguments: string; source: Extract<NeutralMessage, { role: "assistant" }> }
  >();
  const seen = new Set<string>();
  const digest = createHash("sha256");
  const notDispatched = new Map<string, number>();
  for (const { started, receipt, everUnknown } of original.actions)
    if (receipt?.outcome === "notDispatched" && !everUnknown)
      notDispatched.set(started.kind, (notDispatched.get(started.kind) ?? 0) + 1);
  let bytes = 0,
    writes = 0,
    scannedMessages = 0,
    reason = "";
  let unconfirmedDispatch = false;
  let unconfirmedOutputSafety = false;
  let unmatchableSearch = false;
  const pendingSearches = new Map<object, Set<string>>();
  const historyEnvelopes = envelopesOf(raw.history);
  const recordIds = new Map(historyEnvelopes.map((item) => [item.message, item.id]));
  if (
    raw.taskId !== original.task.id ||
    raw.rootTaskId !== original.task.rootTaskId ||
    raw.agentId !== original.identity?.agentId ||
    raw.generation !== original.identity?.generation
  )
    reason = "原工具轨迹与真实claim来源不一致，不能补猜资格";
  if (
    raw.generation !== 1 ||
    original.actions.some(({ started }) => started.generation !== raw.generation)
  )
    reason ||= "原卡存在先前执行世代，缺所有世代完整工具轨迹，不能凭最后一次关闭来源重试";
  for (const item of historyEnvelopes) {
    const message = item.message;
    const observation = raw.observations.get(message);
    const record = JSON.stringify({ envelope: item, observation });
    bytes += Buffer.byteLength(record);
    if (bytes > 128 * 1024 * 1024 || seen.size > 16384) {
      reason ||= "原工具资格核查超过有界容量，原完整历史保留供核查";
      break;
    }
    digest.update(record).update("\n");
    scannedMessages += 1;
    if (item.source === "model-repair") reason ||= "模型配对补位不是执行事实";
    if (
      observation?.kind === "hosted-search-dispatch-unconfirmed" ||
      ((observation?.kind === "model-result" || observation?.kind === "model-partial") &&
        observation.hostedDispatchUnconfirmed === true)
    )
      unconfirmedDispatch = true;
    if (message.role === "assistant") {
      if (observation?.kind !== "model-result" && observation?.kind !== "model-partial")
        reason ||= "原模型结果缺宿主取得来源，不能据正文确认工具未执行";
      const pendingHere = new Set<string>();
      const searchIds = new Set<string>();
      for (const call of message.searchCalls ?? []) {
        const key = JSON.stringify([call.wire, call.callId]);
        if (searchIds.has(key) || typeof call.callId !== "string" || call.callId.length === 0) {
          unmatchableSearch = true;
          continue;
        }
        searchIds.add(key);
        if (call.status !== "completed" && call.status !== "failed") pendingHere.add(key);
      }
      if (pendingHere.size > 0) pendingSearches.set(message, pendingHere);
      for (const link of taskSearchSettlements(observation)) {
        const key = JSON.stringify(["anthropic-messages", link.callId]);
        const source = pendingSearches.get(link.source);
        const completed = message.searchCalls?.filter(
          (call) =>
            call.wire === "anthropic-messages" &&
            call.callId === link.callId &&
            (call.status === "completed" || call.status === "failed"),
        );
        if (link.source === message || source?.has(key) !== true || completed?.length !== 1)
          continue;
        source.delete(key);
        if (source.size === 0) pendingSearches.delete(link.source);
        digest
          .update(
            JSON.stringify(["hosted-search-settlement", recordIds.get(link.source), item.id, key]),
          )
          .update("\n");
      }
      for (const call of message.toolCalls ?? []) {
        if (
          !call.callId ||
          !call.name ||
          typeof call.arguments !== "string" ||
          seen.has(call.callId)
        )
          reason ||= "原工具调用标识或完整参数冲突";
        seen.add(call.callId);
        pending.set(call.callId, { ...call, source: message });
      }
    } else if (message.role === "tool") {
      const call = pending.get(message.toolCallId);
      if (call?.name !== message.name) {
        reason ||= "原工具调用/结果缺完整宿主配对";
        continue;
      }
      if (observation?.kind === "tool-not-dispatched") {
        const proof = taskUnsentTool(observation);
        const parent = raw.observations.get(call.source);
        if (
          proof?.source !== call.source ||
          proof.callId !== message.toolCallId ||
          proof.name !== message.name ||
          observation.callId !== message.toolCallId ||
          observation.name !== message.name ||
          (parent?.kind !== "model-partial" && parent?.kind !== "model-result")
        ) {
          reason ||= "原未派发工具缺同一模型响应的宿主来源，保留原成果核查";
          continue;
        }
        pending.delete(message.toolCallId);
        if (parent?.kind === "model-result") unconfirmedOutputSafety = true;
        digest
          .update(JSON.stringify(["tool-not-dispatched", recordIds.get(proof.source), item.id]))
          .update("\n");
        continue;
      }
      if (observation?.kind !== "tool-result") {
        reason ||= "原工具调用/结果缺完整宿主配对";
        continue;
      }
      pending.delete(message.toolCallId);
      const name = call.name;
      const opaqueKind = name === "bash" ? "bash" : name.startsWith("mcp__") ? "mcp" : undefined;
      const confirmedNotDispatched =
        opaqueKind !== undefined && (notDispatched.get(opaqueKind) ?? 0) > 0;
      if (confirmedNotDispatched && opaqueKind !== undefined)
        notDispatched.set(opaqueKind, (notDispatched.get(opaqueKind) ?? 0) - 1);
      const confirmedReadRejection =
        READS.has(name) &&
        (observation.readFailure?.kind === "unavailable" ||
          (observation.readFailure === undefined && invalidReadParameters(name, call.arguments)));
      if (
        observation.readFailure?.kind === "unconfirmed" ||
        observation.doubt === true ||
        (observation.isError === true && !confirmedReadRejection && !confirmedNotDispatched) ||
        (observation.readFailure !== undefined && !confirmedReadRejection)
      )
        reason ||= "原工具失败/读取关闭来源不足，不能靠没有action或最后receipt重试；保留原成果核查";
      if (WRITES.has(name)) writes += 1;
      else if (!READS.has(name) && !confirmedNotDispatched)
        reason ||= "原外部工具副作用缺可重放证明，保留原成果与工具历史";
    }
  }
  if (pending.size > 0) reason ||= "原工具已声明但缺取得结果，执行/关闭仍无法证明";
  const successfulWrites = original.actions.filter(
    ({ started, receipt, everUnknown }) =>
      ["file", "patch"].includes(started.kind) && receipt?.outcome === "succeeded" && !everUnknown,
  ).length;
  if (writes > successfulWrites) reason ||= "原文件结果缺对应成功动作来源，不能补猜未登记IO关闭";
  const unconfirmedSearch = unconfirmedDispatch || unmatchableSearch || pendingSearches.size > 0;
  const unconfirmed = unconfirmedOutputSafety || unconfirmedSearch;
  const unconfirmedReason = [
    ...(unconfirmedOutputSafety
      ? [
          "原模型输出安全状态未确认，原成果保留，本次未重试；此前已执行的动作及已显示或保存的内容不会撤回。",
        ]
      : []),
    ...(unconfirmedSearch ? ["原子任务的厂商搜索状态未确认；保留原任务，暂不重发。"] : []),
  ].join(" ");
  return {
    replaySafe: reason === "" && !unconfirmed,
    reason: reason || unconfirmedReason,
    ...(reason === "" && unconfirmed ? { unconfirmed: true as const } : {}),
    source: {
      version: 1,
      kind: "worker-task-history",
      taskId: raw.taskId,
      rootTaskId: raw.rootTaskId,
      agentId: raw.agentId,
      generation: raw.generation,
      path: raw.path,
      messages: raw.history.length,
      scannedMessages,
      complete: scannedMessages === raw.history.length,
      digest: digest.digest("hex"),
    },
  };
}

/** One finite receipt is bound to the original done, not inferred from a missing owner. */
export class ScoutDelegationRetirement {
  readonly #receipts = new Map<string, Receipt>();
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      tasks: ScoutTaskOwner;
      history: ScoutTaskHistory;
      registration: ScoutAntRegistration;
      roots: Map<string, string>;
      subtasks: ScoutSubtasks;
      scope: WriteScopeRegistry;
      budget: ModelBudgetOwner;
      shutdown: AbortSignal;
      parentDone: (taskId: string) => Promise<unknown> | undefined;
    },
  ) {}

  settle(taskId: string): void {
    const { bus, tasks, history, subtasks } = this.deps;
    const owner = tasks.capture(taskId);
    if (owner === undefined) throw new Error("原物理监督者缺失，不能确认退休");
    history.assertSettled(taskId);
    const current = bus.executionSnapshot(taskId);
    const identity = owner.identity;
    const metadata = subtasks.meta.get(taskId);
    const superseded =
      owner.returned &&
      identity !== undefined &&
      identity.agentId.length > 0 &&
      Number.isSafeInteger(identity.generation) &&
      identity.generation > 0 &&
      current.lease !== undefined &&
      current.lease.generation > identity.generation;
    if (
      current.lease !== undefined &&
      (identity === undefined ||
        current.lease.agentId !== identity.agentId ||
        current.lease.generation !== identity.generation) &&
      !superseded
    )
      throw new Error("原物理身份与现租约失配，保留owner核查");
    const rootAnt = this.deps.roots.get(taskId);
    const childAnt = subtasks.ants.get(taskId);
    const files = subtasks.reservedFiles.get(taskId);
    const agentId = identity?.agentId;
    const generation = identity?.generation;
    const assertOriginal = (): void => {
      if (
        tasks.capture(taskId) !== owner ||
        owner.identity !== identity ||
        identity?.agentId !== agentId ||
        identity?.generation !== generation ||
        this.deps.roots.get(taskId) !== rootAnt ||
        subtasks.ants.get(taskId) !== childAnt ||
        subtasks.meta.get(taskId) !== metadata ||
        subtasks.reservedFiles.get(taskId) !== files ||
        (rootAnt !== undefined && rootAnt !== owner.antId) ||
        (childAnt !== undefined && childAnt !== owner.antId)
      )
        throw new Error("原物理退休登记已变化，保留owner核查");
    };
    if (superseded) assertOriginal();
    let receipt = this.#receipts.get(taskId);
    let cancellationTaken = false;
    let id: string | undefined = taskId;
    while (id !== undefined) {
      const card: TaskPublicView = bus.taskGet(id).task;
      cancellationTaken ||= bus.executionSnapshot(id).execution?.cancel !== undefined;
      id = card.parentTaskId;
    }
    if (!superseded && metadata !== undefined && identity !== undefined && !cancellationTaken) {
      if (receipt === undefined) {
        if (this.#receipts.size >= 4096)
          throw new Error("原宿主退休收据容量已满，保留owner未假签确认");
        const original = bus.delegationHistory(taskId);
        if (original.task.originalDelegation !== undefined) {
          const startup = tasks.startupFailure(taskId, owner);
          let proof: ReplayProof;
          if (startup !== undefined) {
            if (
              startup.taskId !== original.task.id ||
              original.task.parentTaskId !== metadata.parentTaskId ||
              original.task.rootTaskId !== bus.taskGet(metadata.parentTaskId).task.rootTaskId ||
              startup.agentId !== original.identity?.agentId ||
              startup.generation !== original.identity?.generation ||
              original.task.status !== "failed" ||
              current.status !== "failed" ||
              current.lease !== undefined
            )
              throw new Error("原准备失败与委派/执行身份未匹配，不能确认退休");
            proof = {
              replaySafe: false,
              reason: "原准备阶段已失败，未开始模型执行；保留原成果与原因，不允许自动重放",
              source: {
                version: 1,
                kind: "task-startup-failure",
                taskId,
                rootTaskId: original.task.rootTaskId,
                parentTaskId: metadata.parentTaskId,
                agentId: startup.agentId,
                generation: startup.generation,
                executionStarted: false,
                factConfirmed: true,
                error: String(startup.failure),
              },
            };
          } else proof = replayProof(history.closedSource(taskId), original);
          receipt = {
            identity,
            parentTaskId: metadata.parentTaskId,
            done: owner.done,
            confirmed: false,
            certified: false,
            proof,
          };
          this.#receipts.set(taskId, receipt);
          const captured = receipt;
          void owner.done.then(() => {
            captured.confirmed = true;
          });
          const parentDone = this.deps.parentDone(metadata.parentTaskId);
          if (parentDone !== undefined)
            void parentDone.then(() => {
              this.#receipts.delete(taskId);
            });
        }
      } else if (
        receipt.done !== owner.done ||
        receipt.identity.agentId !== identity.agentId ||
        receipt.identity.generation !== identity.generation
      )
        throw new Error("原退休owner身份冲突，未替换证明");
    }
    // TaskOwner calls only after its original resource gates and lease close. A newer
    // claim fences business writes; it does not own this runtime's old physical record.
    const antId = superseded ? owner.antId : (owner.antId ?? rootAnt ?? childAnt);
    this.deps.registration.unregister(antId, this.deps.shutdown.aborted ? "shutdown" : "settled");
    if (superseded) assertOriginal();
    history.release(taskId);
    if (superseded) assertOriginal();
    this.deps.roots.delete(taskId);
    subtasks.ants.delete(taskId);
    subtasks.reservedFiles.delete(taskId);
    this.deps.scope.release(taskId);
    subtasks.releaseParent(taskId, false);
    if (!superseded && bus.taskGet(taskId).task.rootTaskId === taskId)
      this.deps.budget.unload(taskId);
    if (!superseded && receipt !== undefined && !cancellationTaken) {
      if (!TERMINAL_STATUSES.has(current.status) || current.lease !== undefined)
        throw new Error("原委派未终态或租约未关闭，不能签发可retry退休");
      const retired = bus.retireDelegation(
        taskId,
        receipt.identity.agentId,
        receipt.identity.generation,
      );
      if (retired === undefined) throw new Error("原委派退休来源未提交，保留owner");
      receipt.certified = true;
    }
  }

  qualification(taskId: string, original: DelegationHistory): ReplayProof {
    const receipt = this.#receipts.get(taskId);
    if (receipt === undefined)
      throw new BusError(
        "invalidTaskState",
        "缺原owner.done与完整工具轨迹收据；不从owner缺席补猜资格，保留原ID/成果核查",
      );
    if (!receipt.confirmed || !receipt.certified || original.retirement === undefined)
      throw new BusError(
        "invalidTaskState",
        "原宿主物理done/退休尚未确认，保留原owner等待实际关闭",
      );
    if (
      original.retirement.agentId !== receipt.identity.agentId ||
      original.retirement.generation !== receipt.identity.generation
    )
      throw new BusError("invalidTaskState", "原退休与工具轨迹身份冲突，不能重试");
    return receipt.proof;
  }
}
