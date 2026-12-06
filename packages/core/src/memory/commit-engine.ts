import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { MemoryRow } from "./card-file.js";
import { MEMORY_RAW_BYTES, readMemoryEditFields } from "./card-edit.js";
import { decodeMemoryChange } from "./commit-audit.js";
import type { MemoryCommitCards } from "./commit-cards.js";
import { MemoryCommitEffects } from "./commit-effects.js";
import type { MemoryCommitJournal } from "./commit-journal.js";
import { memoryCommitId, memorySnapshotBytes } from "./commit-plan.js";
import type {
  MemoryCommitOp,
  MemoryCommitPlan,
  MemoryCommitSnapshot,
  MemoryCommitSource,
} from "./commit-plan.js";
import { receiptKey } from "./commit-receipts.js";
import type { MemorySearchIndex } from "./search-index.js";

export interface MemoryCommitControl {
  readonly signal?: AbortSignal;
  assertCurrent(): void;
  verifySource(): Promise<void>;
}
interface MemoryCommitOwner {
  db(): DatabaseSync;
  index(): MemorySearchIndex;
  guard(signal?: AbortSignal): void;
  refreshIndex(scope: string): Promise<void>;
}
export interface MemoryCommitResult {
  readonly plan: MemoryCommitPlan;
  readonly added: number;
  readonly updated: number;
  readonly deleted: number;
}

/** A new generation is deferred only after its older accepted generation has finished. */
export class MemoryCommitDeferredError extends Error {
  constructor() {
    super("原记忆批次已结清，当前来源新代次留待下一次合法处理");
    this.name = "MemoryCommitDeferredError";
  }
}

/** One Store mutation owns the whole commit; other producers never replace its accepted plan. */
export class MemoryCommitEngine {
  readonly #effects: MemoryCommitEffects;
  constructor(
    readonly journal: MemoryCommitJournal,
    readonly cards: MemoryCommitCards,
    private readonly owner: MemoryCommitOwner,
  ) {
    this.#effects = new MemoryCommitEffects(journal.files);
  }
  get hasResources(): boolean {
    return this.#effects.hasResources;
  }
  drain(): Promise<void> {
    return this.#effects.drain();
  }
  prepareAuditRead(): Promise<void> {
    return this.#effects.prepareAuditRead();
  }
  #guard(control: MemoryCommitControl): void {
    control.assertCurrent();
    this.owner.guard(control.signal);
  }
  #path(op: MemoryCommitOp): string {
    return join(this.journal.files.root, (op.after ?? op.before)!.logicalPath);
  }
  #rowState(op: MemoryCommitOp, beforeOnly = false): "before" | "after" {
    const snapshot = (op.after ?? op.before)!,
      id = snapshot.row.id;
    const db = this.owner.db();
    const current = db.prepare("SELECT * FROM cards WHERE id = ?").get(id) as MemoryRow | undefined;
    const position = db.prepare("SELECT id FROM cards WHERE path = ?").get(this.#path(op)) as
      { id: string } | undefined;
    if (position !== undefined && position.id !== id) throw new Error("记忆原位置已被其它身份占用");
    const matches = (value: MemoryCommitSnapshot | null): boolean => {
      if (value === null) return current === undefined;
      if (
        current === undefined ||
        current.path !== this.#path(op) ||
        current.manual !== 0 ||
        (current.status ?? "active") !== "active" ||
        (value.row.status ?? "active") !== "active"
      )
        return false;
      return (
        [
          "id",
          "scope",
          "topic",
          "type",
          "title",
          "importance",
          "created",
          "modified",
          "origin_session",
          "manual",
          "replaced_by",
        ] as const
      ).every((key) => current[key] === value.row[key]);
    };
    if (beforeOnly && matches(op.before)) return "before";
    const fts = db.prepare("SELECT title,content FROM cards_search WHERE id = ?").get(id) as
      { title: string; content: string } | undefined;
    const after =
      matches(op.after) &&
      (op.after === null
        ? fts === undefined
        : fts !== undefined &&
          fts.title === op.after.row.title &&
          fts.content.trim() ===
            readMemoryEditFields(memorySnapshotBytes(op.after)).fields.content!.trim());
    if (after) return "after";
    if (matches(op.before)) return "before";
    throw new Error("记忆索引/全文检索不是原计划before/after或已受保护，原计划保留");
  }
  async known(source: MemoryCommitSource): Promise<MemoryCommitPlan | undefined> {
    return this.journal.load(memoryCommitId(source));
  }

  async commit(
    proposal: MemoryCommitPlan,
    control: MemoryCommitControl,
  ): Promise<MemoryCommitResult> {
    if (memoryCommitId(proposal.source) !== proposal.batchId)
      throw new Error("记忆提交请求来源身份不符，未应用");
    await this.#effects.drain();
    let plan = await this.journal.load(proposal.batchId);
    if (plan === undefined) {
      this.#guard(control);
      await control.verifySource();
      for (const op of proposal.ops) {
        decodeMemoryChange(JSON.parse(op.auditLine));
        const raw = await this.journal.files.read(
          (op.after ?? op.before)!.logicalPath,
          MEMORY_RAW_BYTES,
        );
        if (op.before === null ? raw !== undefined : !raw?.equals(memorySnapshotBytes(op.before)))
          throw new Error("记忆整批目标已变化，尚未接受任何卡片动作");
        if (this.#rowState(op, true) !== "before") throw new Error("记忆整批原索引已变化，未接受");
      }
      this.#guard(control);
      await control.verifySource();
      this.#guard(control);
      plan = await this.journal.accept(proposal);
    }
    for (const op of plan.ops) decodeMemoryChange(JSON.parse(op.auditLine));
    const facts = await this.journal.facts(plan);
    if (!facts.has(receiptKey("complete", null))) {
      for (const op of plan.ops) {
        const fileKey = receiptKey("file", op.opId),
          indexKey = receiptKey("index", op.opId);
        if (!facts.has(fileKey)) {
          const state = await this.cards.state(op);
          if (state === "before") {
            this.#guard(control);
            await control.verifySource();
            await this.cards.apply(
              op,
              () => {
                this.#guard(control);
                if (this.#rowState(op, true) !== "before")
                  throw new Error("记忆文件操作前原索引已变化");
              },
              () => control.verifySource(),
            );
          }
          // The file effect is now known: persist it before inspecting a subsequent cancellation.
          await this.journal.receipt(plan, "file", op.opId);
          facts.add(fileKey);
        }
        if (!facts.has(indexKey)) {
          if ((await this.cards.state(op)) !== "after")
            throw new Error("记忆文件已偏离已确认后态，未覆盖待确认索引");
          if (this.#rowState(op) !== "after") {
            // The confirmed file is authoritative even when its historical source has moved on.
            this.#guard(control);
            this.owner.index().commit(op, this.#path(op));
          }
          await this.journal.receipt(plan, "index", op.opId);
          facts.add(indexKey);
        }
        if (!facts.has(receiptKey("audit", op.opId))) {
          await this.#effects.audit(op);
          await this.journal.receipt(plan, "audit", op.opId);
          facts.add(receiptKey("audit", op.opId));
        }
      }
      if (plan.ops.length !== 0) await this.owner.refreshIndex(plan.source.scope);
      if (plan.report !== null && !facts.has(receiptKey("report", null))) {
        await this.#effects.report(plan);
        await this.journal.receipt(plan, "report");
      }
      await this.journal.receipt(plan, "complete");
    }
    await this.#effects.drain();
    await this.journal.release(plan);
    return {
      plan,
      added: plan.ops.filter((op) => op.kind === "ADD").length,
      updated: plan.ops.filter((op) => op.kind === "UPDATE").length,
      deleted: plan.ops.filter((op) => op.kind === "DELETE").length,
    };
  }
}
