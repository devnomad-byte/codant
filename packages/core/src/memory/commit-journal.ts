import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { SessionHistoryWriter } from "../ant/session-history-writer.js";
import { MemoryCommitFiles } from "./commit-files.js";
import { decodeMemoryCommitPlan, encodeMemoryCommitPlan, memoryCommitId } from "./commit-plan.js";
import type { MemoryCommitPlan, MemoryCommitSource } from "./commit-plan.js";
import { decodeMemoryCommitReceipt, receiptKey } from "./commit-receipts.js";
import type { MemoryCommitPhase } from "./commit-receipts.js";
import { MemoryCommitSourceIndex } from "./commit-source-index.js";

const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const PLAN_BYTES = 64 * 1024 * 1024;

/** One Store owns all streams and failed-close handles; callers use its existing mutation FIFO. */
export class MemoryCommitJournal {
  readonly files: MemoryCommitFiles;
  readonly #sources: MemoryCommitSourceIndex;
  readonly #writers = new Map<string, SessionHistoryWriter>();
  readonly #requests = new Map<string, string>();
  #plans = new WeakMap<MemoryCommitPlan, string>();
  #dirty = false;
  #discovered = false;

  constructor(root: string, database: () => DatabaseSync) {
    this.files = new MemoryCommitFiles(root);
    this.#sources = new MemoryCommitSourceIndex(database);
  }
  get hasResources(): boolean {
    return this.#dirty || this.files.hasResources || this.#requests.size !== 0;
  }
  #relative(batchId: string): string {
    if (!/^[a-f0-9]{64}$/u.test(batchId)) throw new Error("记忆计划目录身份无效");
    return `changes/${batchId}`;
  }
  async #writer(
    batchId: string,
    name: "plan" | "receipts",
    create = false,
  ): Promise<SessionHistoryWriter> {
    const relative = this.#relative(batchId);
    const actual = await this.files.directory(relative, create);
    const key = `${batchId}/${name}`;
    let writer = this.#writers.get(key);
    if (writer === undefined) {
      writer = new SessionHistoryWriter(actual ?? join(this.files.root, "changes", batchId), name);
      this.#writers.set(key, writer);
    }
    this.#dirty = true;
    return writer;
  }
  async #intent(batchId: string, name: "plan" | "receipts"): Promise<boolean> {
    const relative = `${this.#relative(batchId)}/.writes/${name}`;
    const directory = await this.files.directory(relative);
    if (directory === undefined) return false;
    const names = await readdir(directory);
    if ((await this.files.directory(relative)) !== directory)
      throw new Error("记忆接受元件目录在发现期间变化");
    return names.length !== 0;
  }
  async #readPlan(batchId: string): Promise<MemoryCommitPlan> {
    const row = this.#sources.get(batchId);
    const raw = await this.files.read(`${this.#relative(batchId)}/plan.jsonl`, PLAN_BYTES);
    if (row === undefined || row.state === "registered" || raw === undefined)
      throw new Error("记忆已开始接受的原计划缺失，未重派模型或生成替代计划");
    const planHash = hash(raw);
    if (planHash !== row.planHash) throw new Error("记忆原受理计划指纹不符，原字节保留");
    const plan = decodeMemoryCommitPlan(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    );
    if (plan.batchId !== batchId || plan.issuedAt !== row.issuedAt)
      throw new Error("记忆原计划与来源索引固定身份不符");
    this.#plans.set(plan, planHash);
    return plan;
  }
  async #confirm(batchId: string, payload: string): Promise<MemoryCommitPlan> {
    const accepted = decodeMemoryCommitPlan(payload);
    this.#sources.begin(accepted, hash(payload));
    const writer = await this.#writer(batchId, "plan", true);
    await writer.append(payload);
    const plan = await this.#readPlan(batchId);
    this.#sources.accepted(batchId);
    this.#requests.delete(batchId);
    return plan;
  }

  async accept(proposal: MemoryCommitPlan): Promise<MemoryCommitPlan> {
    const plan = decodeMemoryCommitPlan(encodeMemoryCommitPlan(proposal));
    const payload = encodeMemoryCommitPlan(plan);
    const previous = this.#sources.get(plan.batchId);
    if (!this.#requests.has(plan.batchId)) {
      const original = await this.load(plan.batchId);
      if (previous !== undefined && previous.state !== "registered") {
        if (
          previous.planHash !== hash(payload) ||
          previous.issuedAt !== plan.issuedAt ||
          original === undefined
        )
          throw new Error("记忆冷恢复不能以新请求替代原受理计划");
        return original;
      }
    }
    const request = this.#requests.get(plan.batchId);
    if (request !== undefined && request !== payload)
      throw new Error("记忆原owner仍持有不同接受内容");
    this.#requests.set(plan.batchId, payload);
    this.#dirty = true;
    return this.#confirm(plan.batchId, payload);
  }

  async load(batchId: string): Promise<MemoryCommitPlan | undefined> {
    const request = this.#requests.get(batchId);
    if (request !== undefined) return this.#confirm(batchId, request);
    const row = this.#sources.get(batchId);
    const writer = await this.#writer(batchId, "plan");
    if (row === undefined || row.state === "registered") {
      const intent = await this.#intent(batchId, "plan");
      const pending = await writer.hasPending();
      const raw = await this.files.read(`${this.#relative(batchId)}/plan.jsonl`, PLAN_BYTES);
      if (intent || pending || raw !== undefined)
        throw new Error("记忆未受理来源却存在接受元件，保原证据并拒绝替代");
      this.#writers.delete(`${batchId}/plan`);
      this.#dirty = this.#writers.size !== 0 || this.#requests.size !== 0;
      return undefined;
    }
    if (!(await this.#intent(batchId, "plan")))
      throw new Error("记忆接受中或已确认计划缺原受理元件，未以空目录猜未受理");
    await writer.recover();
    const plan = await this.#readPlan(batchId);
    if (row.state === "accepting") this.#sources.accepted(batchId);
    const facts = await this.#facts(plan);
    if (row.state === "complete" && !facts.has(receiptKey("complete", null)))
      throw new Error("记忆完成索引缺原完整凭据，未假报完成");
    if (facts.has(receiptKey("complete", null))) this.#sources.complete(batchId);
    return plan;
  }

  async pending(
    source: MemoryCommitSource,
    alternateScope?: string,
    expectedVersion = source.version,
  ): Promise<MemoryCommitPlan[]> {
    const owned: string[] = [];
    for (const [batchId, payload] of this.#requests) {
      const held = decodeMemoryCommitPlan(payload).source;
      if (held.kind !== source.kind || held.key !== source.key) continue;
      if (held.scope === source.scope) owned.push(batchId);
      else if (alternateScope !== undefined && held.scope !== alternateScope)
        throw new Error("原记忆计划的项目范围未确认，保留原计划，未在当前范围重新规划");
    }
    if (!this.#discovered) {
      const directory = await this.files.directory("changes");
      if (directory !== undefined)
        for (const batchId of await readdir(directory)) {
          this.#relative(batchId);
          if (this.#sources.get(batchId) === undefined)
            throw new Error("记忆原计划目录缺来源索引，保留原证据，未重派模型");
        }
      if (directory !== undefined && (await this.files.directory("changes")) !== directory)
        throw new Error("记忆原计划目录在发现期间变化");
      this.#discovered = true;
    }
    if (alternateScope !== undefined)
      this.#sources.assertSourceScope(source, alternateScope, expectedVersion);
    for (const batchId of owned) await this.load(batchId);
    const result: MemoryCommitPlan[] = [];
    for (const row of this.#sources.pending(source)) {
      const plan = await this.load(row.batchId);
      if (plan !== undefined) result.push(plan);
    }
    if (alternateScope !== undefined && alternateScope !== source.scope) {
      const alternate = await this.pending({ ...source, scope: alternateScope });
      if (result.length > 0 && alternate.length > 0)
        throw new Error("同一来源有两个范围的待结计划，保留原计划，未重新规划");
      if (result.length === 0) return alternate;
    }
    return result;
  }

  async originalTaskPlan(source: MemoryCommitSource): Promise<MemoryCommitPlan | undefined> {
    const scopes = new Set(this.#sources.taskScopes(source));
    for (const payload of this.#requests.values()) {
      const pending = decodeMemoryCommitPlan(payload).source;
      if (pending.kind === "task" && pending.key === source.key) scopes.add(pending.scope);
    }
    const scope = scopes.values().next().value;
    if (
      scopes.size > 1 ||
      (scope !== undefined &&
        scope !== source.scope &&
        !/^v3-[a-z0-9_-]{1,24}-[a-f0-9]{64}$/u.test(scope))
    )
      throw new Error("原 Task 计划范围冲突，保留原计划，未重新规划");
    const original = { ...source, scope: scope ?? source.scope };
    return (await this.pending(original, original.scope))[0] ?? this.load(memoryCommitId(original));
  }
  #planHash(plan: MemoryCommitPlan): string {
    const row = this.#sources.get(plan.batchId),
      verifiedHash = this.#plans.get(plan);
    if (
      verifiedHash === undefined ||
      row?.planHash === null ||
      row === undefined ||
      row.planHash !== verifiedHash
    )
      throw new Error("记忆阶段确认不是当前owner核实的原计划");
    return row.planHash;
  }
  async #facts(plan: MemoryCommitPlan): Promise<Set<string>> {
    const planHash = this.#planHash(plan),
      writer = await this.#writer(plan.batchId, "receipts");
    await writer.recover();
    const intent = await this.#intent(plan.batchId, "receipts");
    const facts = new Set<string>();
    const present = await this.files.scan(
      `${this.#relative(plan.batchId)}/receipts.jsonl`,
      (line) => {
        const value = decodeMemoryCommitReceipt(line, plan, planHash, facts);
        facts.add(receiptKey(value.phase, value.opId));
      },
    );
    if (present && facts.size !== 0 && !intent) throw new Error("记忆阶段原受理元件缺失");
    return facts;
  }
  facts(plan: MemoryCommitPlan): Promise<Set<string>> {
    return this.#facts(plan);
  }
  async receipt(
    plan: MemoryCommitPlan,
    phase: MemoryCommitPhase,
    opId: string | null = null,
  ): Promise<void> {
    const planHash = this.#planHash(plan),
      facts = await this.#facts(plan),
      key = receiptKey(phase, opId);
    if (facts.has(key)) {
      if (phase === "complete") this.#sources.complete(plan.batchId);
      return;
    }
    const line =
      JSON.stringify({ version: 1, batchId: plan.batchId, planHash, phase, opId }) + "\n";
    decodeMemoryCommitReceipt(line, plan, planHash, facts);
    await (await this.#writer(plan.batchId, "receipts", true)).append(line);
    const confirmed = await this.#facts(plan);
    if (!confirmed.has(key)) throw new Error("记忆原阶段事实追加未确认");
    if (phase === "complete") this.#sources.complete(plan.batchId);
  }

  /** Release only a fully confirmed batch; a failed writer remains owned for explicit drain. */
  async release(plan: MemoryCommitPlan): Promise<void> {
    this.#planHash(plan);
    if (this.#sources.get(plan.batchId)?.state !== "complete")
      throw new Error("记忆原批次尚未完整确认，不能释放接受内容");
    const keys = [`${plan.batchId}/plan`, `${plan.batchId}/receipts`];
    for (const key of keys) {
      const writer = this.#writers.get(key);
      if (writer === undefined) continue;
      await writer.drain();
      if (await writer.hasPending()) throw new Error("记忆原批次接受内容尚未结清，保原owner");
    }
    for (const key of keys) this.#writers.delete(key);
    this.#plans.delete(plan);
    this.#dirty = this.#writers.size !== 0 || this.#requests.size !== 0;
  }

  /** Finishes only original accepted storage bytes; no model, card action or business continuation. */
  async drain(): Promise<void> {
    for (const [batchId, payload] of this.#requests) await this.#confirm(batchId, payload);
    for (const writer of this.#writers.values()) {
      await writer.drain();
      if (await writer.hasPending()) throw new Error("记忆接受元件仍未确认，原owner保留");
    }
    await this.files.drain();
    this.#writers.clear();
    this.#plans = new WeakMap();
    this.#dirty = false;
  }
}
