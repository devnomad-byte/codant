import { isDeepStrictEqual } from "node:util";
import { projectFacts } from "@codant/core/bus";
import type { ProjectionRow, TaskCard } from "@codant/core/bus";
import type { HuntColdOrigin } from "@codant/core/ant";
import { queryDigest } from "./task-query-source.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

type Started = NonNullable<NonNullable<TaskCard["execution"]>["activeAction"]>;
type Receipt = NonNullable<NonNullable<TaskCard["execution"]>["receipt"]>;
export type HuntReuseTaskProof = Readonly<{
  prefix: TaskQueryPrefix;
  rootTaskId: string;
  taskIds: readonly string[];
  sha256: string;
}>;
/** Full root and descendant actions, including root cards without originalDelegation. No tools are replayed. */
export class HuntReuseTaskFacts {
  readonly #issued = new WeakSet<HuntReuseTaskProof>();
  constructor(
    private readonly source: TaskQuerySource,
    private readonly guard: () => void,
  ) {}
  async read(origin: HuntColdOrigin, signal?: AbortSignal): Promise<HuntReuseTaskProof> {
    this.guard();
    const prefix = this.source.prefix(),
      rows = new Map<string, ProjectionRow>();
    const claims = new Map<string, { agentId: string; generation: number }>();
    const actions = new Map<
      string,
      { taskId: string; started: Started; receipt?: Receipt; everUnknown: boolean }
    >();
    const lookup = (kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined =>
      rows.get(kind + ":" + id);
    let retainedBytes = 0;
    const budget = (value: unknown): void => {
      retainedBytes += Buffer.byteLength(JSON.stringify(value));
      if (retainedBytes > 32 * 1024 * 1024 || rows.size > 100000 || actions.size > 100000)
        throw new Error("旧完整Task/Action来源超过原描述预算，未截为完整");
    };
    for await (const entry of this.source.entries(prefix, signal))
      for (const fact of entry.facts) {
        this.guard();
        if (fact.kind === "task.create" && fact.task.rootTaskId === origin.rootTaskId) {
          if (rows.has("task:" + fact.task.id)) throw new Error("旧root原Task创建事实重复");
          budget(fact.task);
          for (const row of projectFacts(
            [fact],
            lookup,
            entry.recordedAt,
            entry.command,
            entry.journalSeq,
          ))
            rows.set(row.kind + ":" + row.value.id, row);
          continue;
        }
        if (fact.kind !== "task.patch" || !rows.has("task:" + fact.id)) continue;
        if (fact.set.lease !== undefined) claims.set(fact.id, fact.set.lease);
        const control = fact.set.execution,
          started = control?.activeAction;
        if (started !== undefined) {
          const key = fact.id + "\0" + started.actionId,
            existing = actions.get(key),
            claim = claims.get(fact.id);
          if (existing !== undefined && !isDeepStrictEqual(existing.started, started))
            throw new Error("旧root Action原身份冲突");
          if (existing === undefined) {
            if (
              entry.command !== "action.begin" ||
              claim?.agentId !== started.agentId ||
              claim.generation !== started.generation
            )
              throw new Error("旧root Action缺原dispatch/claim来源");
            budget(started);
            actions.set(key, { taskId: fact.id, started, everUnknown: false });
          }
        }
        const receipt = control?.receipt;
        if (receipt !== undefined) {
          const action = actions.get(fact.id + "\0" + receipt.actionId);
          if (
            action === undefined ||
            action.started.agentId !== receipt.agentId ||
            action.started.generation !== receipt.generation ||
            action.started.fingerprint !== receipt.fingerprint
          )
            throw new Error("旧root原Action receipt缺同原派发来源");
          if (!isDeepStrictEqual(action.receipt, receipt)) {
            if (!["action.settle", "daemon.recoverInterrupted"].includes(entry.command))
              throw new Error("旧root outcome没有原settlement事实");
            budget(receipt);
            action.receipt = receipt;
          }
          action.everUnknown ||= receipt.outcome === "unknown";
        }
        for (const row of projectFacts(
          [fact],
          lookup,
          entry.recordedAt,
          entry.command,
          entry.journalSeq,
        ))
          rows.set(row.kind + ":" + row.value.id, row);
      }
    const tasks = [...rows.values()].filter(
      (row): row is Extract<ProjectionRow, { kind: "task" }> => row.kind === "task",
    );
    if (
      tasks.length === 0 ||
      !tasks.some((row) => row.value.id === origin.taskId) ||
      !tasks.some((row) => row.value.id === origin.rootTaskId)
    )
      throw new Error("旧工件缺原root/完整Task树");
    for (const row of tasks) {
      const task = row.value;
      if (
        !["completed", "failed", "cancelled"].includes(task.status) ||
        task.lease !== undefined ||
        task.execution?.activeAction !== undefined ||
        task.execution?.blocked?.reason === "unknown" ||
        this.source.deps.live(task.id).owned
      )
        throw new Error("旧root/后代仍活动或原资源未知；按旧TaskID查询，未受理复用");
      if (task.parentTaskId !== undefined && !rows.has("task:" + task.parentTaskId))
        throw new Error("旧root完整后代谱系未闭合");
    }
    for (const action of actions.values()) {
      const outcome = action.receipt?.outcome;
      if (action.everUnknown || outcome === undefined || outcome === "unknown")
        throw new Error("旧Action曾unknown/未首次收束，不能由terminal清除");
      if (["bash", "mcp", "hook"].includes(action.started.kind) && outcome !== "notDispatched")
        throw new Error("旧执行Action缺原OS全writer关闭证据；DDD16未知保持deny，旧成果仍可读取");
    }
    const proof: HuntReuseTaskProof = Object.freeze({
      prefix: Object.freeze(prefix),
      rootTaskId: origin.rootTaskId,
      taskIds: Object.freeze(tasks.map((row) => row.value.id).sort()),
      sha256: queryDigest({ root: origin.rootTaskId, tasks, actions: [...actions.values()] }),
    });
    this.#issued.add(proof);
    this.assert(proof);
    return proof;
  }
  assert(proof: HuntReuseTaskProof): void {
    this.guard();
    if (!this.#issued.has(proof)) throw new Error("冷复用Task proof缺同原source发行");
    this.source.prefix(proof.prefix.throughSeq, proof.prefix.fingerprint);
    const store = this.source.deps.store;
    if (store === undefined) throw new Error("冷复用原完整TaskStore不可用");
    const ids = new Set(proof.taskIds),
      through = store.watermarks.lastJournalSeq;
    for (let next = proof.prefix.throughSeq + 1; next <= through;) {
      const page = store.readJournal(next, Math.min(128, through - next + 1));
      if (
        page.length !== Math.min(128, through - next + 1) ||
        page.some((entry, index) => entry.journalSeq !== next + index)
      )
        throw new Error("冷复用原增量journal不完整");
      for (const entry of page)
        for (const fact of entry.facts) {
          if (
            (fact.kind === "task.create" && fact.task.rootTaskId === proof.rootTaskId) ||
            (fact.kind === "task.patch" && ids.has(fact.id)) ||
            (fact.kind === "task.evidence" && ids.has(fact.taskId)) ||
            ((fact.kind === "task.delegationRetired" || fact.kind === "task.childDecision") &&
              ids.has(fact.taskId)) ||
            (fact.kind === "signal.add" && ids.has(fact.signal.taskId))
          )
            throw new Error("冷复用已冻结的旧root事实发生变化；未重放/重派");
        }
      next += page.length;
    }
    for (const id of proof.taskIds)
      if (this.source.deps.live(id).owned) throw new Error("旧root已有原活动owner；不能复用");
  }
}
