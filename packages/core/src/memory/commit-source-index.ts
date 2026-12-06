import type { DatabaseSync } from "node:sqlite";

import { memoryCommitId } from "./commit-plan.js";
import type { MemoryCommitPlan, MemoryCommitSource } from "./commit-plan.js";

type State = "registered" | "accepting" | "accepted" | "complete";
export interface MemoryCommitRegistration {
  readonly batchId: string;
  readonly source: MemoryCommitSource;
  readonly state: State;
  readonly planHash: string | null;
  readonly issuedAt: number | null;
}

/** Uses the Store's existing database/FIFO; a missing plan cannot erase an accepting generation. */
export class MemoryCommitSourceIndex {
  constructor(readonly database: () => DatabaseSync) {}

  #record(value: unknown): MemoryCommitRegistration {
    if (value === null || typeof value !== "object") throw new Error("记忆来源索引不是记录");
    const row = value as Record<string, unknown>;
    if (
      typeof row.batch_id !== "string" ||
      typeof row.kind !== "string" ||
      typeof row.scope !== "string" ||
      typeof row.source_key !== "string" ||
      typeof row.source_version !== "string"
    )
      throw new Error("记忆来源索引身份无效");
    const source: MemoryCommitSource = {
      kind: row.kind as MemoryCommitSource["kind"],
      scope: row.scope,
      key: row.source_key,
      version: row.source_version,
    };
    if (row.batch_id !== memoryCommitId(source)) throw new Error("记忆来源索引指纹不符");
    if (!["registered", "accepting", "accepted", "complete"].includes(String(row.state)))
      throw new Error("记忆来源索引状态无效，未降低接受状态");
    if (
      row.state === "registered"
        ? row.plan_hash !== null || row.issued_at !== null
        : typeof row.plan_hash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(row.plan_hash) ||
          typeof row.issued_at !== "number" ||
          !Number.isSafeInteger(row.issued_at) ||
          row.issued_at < 0
    )
      throw new Error("记忆来源索引固定计划证据无效");
    return Object.freeze({
      batchId: row.batch_id,
      source: Object.freeze(source),
      state: row.state as State,
      planHash: row.plan_hash as string | null,
      issuedAt: row.issued_at as number | null,
    });
  }

  get(batchId: string): MemoryCommitRegistration | undefined {
    const row = this.database()
      .prepare("SELECT * FROM memory_commit_sources WHERE batch_id = ?")
      .get(batchId);
    return row === undefined ? undefined : this.#record(row);
  }

  pending(source: MemoryCommitSource): MemoryCommitRegistration[] {
    memoryCommitId(source);
    return this.database()
      .prepare(
        `SELECT * FROM memory_commit_sources
      WHERE kind = ? AND scope = ? AND source_key = ? AND state != 'complete' ORDER BY rowid`,
      )
      .all(source.kind, source.scope, source.key)
      .map((row) => this.#record(row));
  }

  assertSourceScope(
    source: MemoryCommitSource,
    alternateScope: string,
    expectedVersion: string,
  ): void {
    memoryCommitId(source);
    const other = this.database()
      .prepare(
        "SELECT * FROM memory_commit_sources WHERE kind = ? AND source_key = ? " +
          "AND scope NOT IN (?, ?) AND (state != 'complete' OR source_version IN (?, ?)) LIMIT 1",
      )
      .get(source.kind, source.key, source.scope, alternateScope, source.version, expectedVersion);
    if (other !== undefined) {
      this.#record(other);
      throw new Error("原记忆计划的项目范围未确认，保留原计划，未在当前范围重新规划");
    }
  }

  /** An accepted task keeps its original scope even if the workspace identity later changes. */
  taskScopes(source: MemoryCommitSource): string[] {
    memoryCommitId(source);
    if (source.kind !== "task") throw new Error("原记忆范围要求 Task 来源");
    return this.database()
      .prepare(
        "SELECT scope FROM memory_commit_sources WHERE kind = 'task' AND source_key = ? " +
          "AND (state != 'complete' OR source_version = ?) GROUP BY scope LIMIT 2",
      )
      .all(source.key, source.version)
      .map((row) => {
        if (typeof row.scope !== "string") throw new Error("原 Task 计划范围无效");
        return row.scope;
      });
  }

  register(source: MemoryCommitSource): MemoryCommitRegistration {
    const batchId = memoryCommitId(source);
    this.database()
      .prepare(
        `INSERT INTO memory_commit_sources
      (batch_id,kind,scope,source_key,source_version,state) VALUES (?,?,?,?,?,'registered')
      ON CONFLICT(batch_id) DO NOTHING`,
      )
      .run(batchId, source.kind, source.scope, source.key, source.version);
    const row = this.get(batchId);
    if (row === undefined) throw new Error("记忆来源登记未确认");
    return row;
  }

  begin(plan: MemoryCommitPlan, planHash: string): MemoryCommitRegistration {
    if (
      !/^[a-f0-9]{64}$/u.test(planHash) ||
      !Number.isSafeInteger(plan.issuedAt) ||
      plan.issuedAt < 0
    )
      throw new Error("记忆接受计划指纹或时间无效");
    const before = this.register(plan.source);
    if (before.batchId !== plan.batchId) throw new Error("记忆接受来源身份不符");
    if (before.state === "registered")
      this.database()
        .prepare(
          `UPDATE memory_commit_sources SET state='accepting',plan_hash=?,issued_at=?
        WHERE batch_id=? AND state='registered'`,
        )
        .run(planHash, plan.issuedAt, plan.batchId);
    const row = this.get(plan.batchId);
    if (
      row === undefined ||
      row.state === "registered" ||
      row.planHash !== planHash ||
      row.issuedAt !== plan.issuedAt
    )
      throw new Error("记忆原接受计划未确认或被替代，未写新计划");
    return row;
  }

  accepted(batchId: string): void {
    this.database()
      .prepare(
        "UPDATE memory_commit_sources SET state='accepted' WHERE batch_id=? AND state='accepting'",
      )
      .run(batchId);
    const row = this.get(batchId);
    if (row === undefined || !["accepted", "complete"].includes(row.state))
      throw new Error("记忆完整计划接受状态未确认");
  }

  complete(batchId: string): void {
    this.database()
      .prepare(
        "UPDATE memory_commit_sources SET state='complete' WHERE batch_id=? AND state='accepted'",
      )
      .run(batchId);
    if (this.get(batchId)?.state !== "complete") throw new Error("记忆完成状态未确认");
  }
}
