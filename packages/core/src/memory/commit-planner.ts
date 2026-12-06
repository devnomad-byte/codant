import { basename, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { assertAutomaticRow, serializeCard, topicSlug } from "./card-file.js";
import type { MemoryRow, MemorySource } from "./card-file.js";
import { changedMemoryFields, patchMemoryCard } from "./card-edit.js";
import { memoryAuditLine, memoryCommitReport } from "./commit-audit.js";
import {
  captureMemorySnapshot,
  decodeMemoryCommitPlan,
  encodeMemoryCommitPlan,
  memoryCommitId,
} from "./commit-plan.js";
import type { MemoryCommitPlan, MemoryCommitSnapshot, MemoryCommitSource } from "./commit-plan.js";
import type { MemoryCard, MemoryCardInput, MemoryType } from "./store.js";

export type MemoryCommitMutation =
  | { kind: "ADD"; input: MemoryCardInput }
  | {
      kind: "UPDATE";
      before: MemoryCard;
      input: Pick<MemoryCardInput, "type" | "title" | "content" | "importance">;
    }
  | { kind: "DELETE"; before: MemoryCard };
interface MemoryPlannerOwner {
  readonly root: string;
  readonly sources: WeakMap<MemoryCard, MemorySource>;
  readonly types: readonly MemoryType[];
  cardId(input: MemoryCardInput): string;
  redact(text: string): string;
  guard(signal?: AbortSignal): void;
  validate(input: MemoryCard | MemoryCardInput, signal?: AbortSignal): Promise<void>;
  selectAddition(
    input: MemoryCardInput,
    id: string,
    source: MemoryCommitSource,
    signal?: AbortSignal,
  ): Promise<{ id: string; path: string }>;
  db(): DatabaseSync;
  row(id: string): MemoryRow | undefined;
  card(row: MemoryRow): Promise<MemoryCard | undefined>;
}

/** Called only inside the Store's existing FIFO, before accepting or applying any operation. */
export class MemoryCommitPlanner {
  constructor(private readonly owner: MemoryPlannerOwner) {}
  async #before(card: MemoryCard, signal?: AbortSignal): Promise<MemoryCommitSnapshot> {
    await this.owner.validate(card, signal);
    this.owner.guard(signal);
    const row = this.owner.row(card.id),
      source = this.owner.sources.get(card);
    assertAutomaticRow(row, card);
    if (source === undefined || row.path !== source.path) throw new Error("记忆原计划缺可信完整源");
    return captureMemorySnapshot(
      source.raw,
      row,
      relative(this.owner.root, source.path).split(sep).join("/"),
    );
  }
  #input(input: MemoryCardInput, scope: string): void {
    if (
      input.scope !== scope ||
      input.manual === true ||
      !this.owner.types.includes(input.type) ||
      !input.title.trim() ||
      input.title.length > 80 ||
      /[\r\n\0]/u.test(input.title) ||
      !input.content.trim() ||
      !Number.isFinite(input.importance ?? 5) ||
      (input.importance ?? 5) < 1 ||
      (input.importance ?? 5) > 10
    )
      throw new Error("自动记忆计划输入无效、越界或要求手编授权");
  }
  async #add(
    input: MemoryCardInput,
    issuedAt: number,
    source: MemoryCommitSource,
    signal?: AbortSignal,
  ): Promise<{ id: string; snapshot: MemoryCommitSnapshot | null }> {
    let id = this.owner.cardId(input);
    const content = this.owner.redact(input.content.trim());
    const rows = this.owner
      .db()
      .prepare("SELECT * FROM cards WHERE id = ? OR (scope = ? AND type = ? AND title = ?)")
      .all(id, input.scope, input.type, input.title) as unknown as MemoryRow[];
    for (const row of rows) {
      if (row.scope !== input.scope) continue;
      const existing = await this.owner.card(row);
      if (
        existing?.manual &&
        (existing.status === undefined || existing.status === "active") &&
        existing.type === input.type &&
        existing.title === input.title &&
        existing.content === content
      )
        return { id: row.id, snapshot: null };
    }
    for (const row of rows) {
      if (row.scope !== input.scope) throw new Error("记忆新增身份已属于其它作用域，整批未接受");
      const before = await this.owner.card(row);
      if (before === undefined) throw new Error("记忆新增冲突索引缺原文件，未猜为空");
      const same =
        before.scope === input.scope &&
        before.type === input.type &&
        before.title === input.title &&
        before.content === content;
      if (row.id !== id && !same) continue;
      await this.#before(before, signal);
      if (!same) throw new Error("记忆新增身份与原知识冲突，整批未接受");
      return { id: row.id, snapshot: null };
    }
    await this.owner.validate(input, signal);
    const selected = await this.owner.selectAddition(input, id, source, signal);
    id = selected.id;
    this.owner.guard(signal);
    const now = new Date(issuedAt).toISOString();
    const card: MemoryCard = {
      id,
      scope: input.scope,
      topic: topicSlug(input.title),
      type: input.type,
      title: input.title,
      content,
      importance: input.importance ?? 5,
      strength: 3,
      created: now,
      modified: now,
      manual: false,
      ...(input.originSession !== undefined ? { originSession: input.originSession } : {}),
    };
    const name = basename(selected.path);
    const row: MemoryRow = {
      id,
      scope: card.scope,
      topic: card.topic,
      type: card.type,
      title: card.title,
      importance: card.importance,
      strength: card.strength,
      created: now,
      modified: now,
      origin_session: card.originSession ?? null,
      manual: 0,
      path: selected.path,
      last_used: issuedAt,
      status: "active",
      replaced_by: null,
      usage_count: 0,
    };
    const logical =
      card.scope === "user" ? `user/topics/${name}` : `projects/${card.scope}/topics/${name}`;
    return { id, snapshot: captureMemorySnapshot(Buffer.from(serializeCard(card)), row, logical) };
  }
  async prepare(
    source: MemoryCommitSource,
    mutations: readonly MemoryCommitMutation[],
    signal?: AbortSignal,
  ): Promise<MemoryCommitPlan> {
    this.owner.guard(signal);
    if (mutations.length > 64) throw new Error("记忆单批超过64操作，整批未接受");
    const batchId = memoryCommitId(source),
      issuedAt = Date.now();
    const ops: MemoryCommitPlan["ops"] = [],
      ids = new Set<string>(),
      additionIds = new Set<string>();
    for (const mutation of mutations) {
      this.owner.guard(signal);
      let before: MemoryCommitSnapshot | null = null,
        after: MemoryCommitSnapshot | null = null;
      let id: string;
      if (mutation.kind === "ADD") {
        this.#input(mutation.input, source.scope);
        const originalId = this.owner.cardId(mutation.input);
        if (additionIds.has(originalId)) throw new Error("记忆整批重复新增身份，未接受任何操作");
        additionIds.add(originalId);
        const addition = await this.#add(mutation.input, issuedAt, source, signal);
        id = addition.id;
        after = addition.snapshot;
      } else {
        if (mutation.before.scope !== source.scope)
          throw new Error("记忆计划目标越出当前来源作用域");
        before = await this.#before(mutation.before, signal);
        id = before.row.id;
        if (mutation.kind === "UPDATE") {
          const input = { ...mutation.input, scope: source.scope };
          this.#input(input, source.scope);
          const row = {
            ...before.row,
            type: input.type,
            title: input.title,
            importance: input.importance ?? before.row.importance,
            modified: new Date(issuedAt).toISOString(),
          };
          const original = this.owner.sources.get(mutation.before);
          if (original === undefined) throw new Error("记忆更新缺少可信原文");
          const raw = patchMemoryCard(original.raw, {
            type: row.type,
            title: row.title,
            importance: row.importance,
            modified: row.modified,
            content: this.owner.redact(input.content.trim()),
          });
          after = captureMemorySnapshot(raw, row, before.logicalPath);
        }
      }
      if (ids.has(id)) throw new Error("记忆整批重复卡片身份，未接受任何操作");
      ids.add(id);
      if (before === null && after === null) continue;
      const op = {
        opId: `${batchId}/${ops.length}`,
        kind: mutation.kind,
        before,
        after,
        changedFields:
          before !== null && after !== null
            ? changedMemoryFields(
                Buffer.from(before.base64, "base64"),
                Buffer.from(after.base64, "base64"),
              )
            : [],
      };
      ops.push({
        ...op,
        auditLine: memoryAuditLine({ source, batchId, issuedAt }, op, this.owner.redact),
      });
    }
    this.owner.guard(signal);
    const plan = { version: 1 as const, source, batchId, issuedAt, ops };
    return decodeMemoryCommitPlan(
      encodeMemoryCommitPlan({ ...plan, report: memoryCommitReport(plan) }),
    );
  }
}
