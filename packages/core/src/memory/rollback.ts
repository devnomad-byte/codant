import { createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";

import type { AutomaticMemoryOwner } from "./automatic-mutations.js";
import { MemoryAuditReader } from "./audit-reader.js";
import { recoveryRejection, snapshotStatus } from "./audit-record.js";
import { changedMemoryFields, readMemoryEditFields, restoreMemoryCardFields } from "./card-edit.js";
import type { MemoryRow } from "./card-file.js";
import { decodeMemoryChange, memoryAuditLine, memoryCommitReport } from "./commit-audit.js";
import {
  captureMemorySnapshot,
  decodeMemoryCommitPlan,
  encodeMemoryCommitPlan,
  memoryCommitId,
  memorySnapshotBytes,
} from "./commit-plan.js";
import type {
  MemoryCommitOp,
  MemoryCommitPlan,
  MemoryCommitSource,
  MemoryCommitSnapshot,
} from "./commit-plan.js";
import { receiptKey } from "./commit-receipts.js";
import type { MemoryCard } from "./store.js";
import type { ChangeRecord, RollbackResult } from "./workspace.js";

type Streams = Awaited<ReturnType<MemoryAuditReader["readStreams"]>>;
interface Target {
  readonly fact: ChangeRecord;
  readonly source: MemoryCommitSource;
  count: number;
}
class RollbackRefusal extends Error {}

/** The actual Store FIFO owns source validation, original recovery and the complete inverse. */
export class MemoryRollback {
  constructor(
    private readonly owner: AutomaticMemoryOwner & {
      validate(card: MemoryCard): Promise<void>;
    },
  ) {}

  #source(fact: ChangeRecord): MemoryCommitSource {
    const fingerprint = createHash("sha256").update(JSON.stringify(fact)).digest("hex");
    const source: MemoryCommitSource = {
      kind: "rollback",
      scope: fact.scope!,
      key: fact.version === 2 ? fact.changeId : `legacy-sha256:${fingerprint}`,
      version: `sha256-v1:${fingerprint}`,
    };
    memoryCommitId(source);
    return source;
  }
  #targets(streams: Streams, id: string): Map<string, Target> {
    const targets = new Map<string, Target>();
    for (const fact of [...streams.log, ...streams.jsonl]) {
      if (fact.id !== id || fact.op === "ROLLBACK") continue;
      if (
        fact.scope === undefined ||
        !fact.scope ||
        fact.scope === "." ||
        fact.scope === ".." ||
        /[\0\r\n/\\:]/u.test(fact.scope)
      )
        continue;
      const source = this.#source(fact),
        previous = targets.get(source.key);
      if (previous === undefined) targets.set(source.key, { fact, source, count: 1 });
      else {
        previous.count += 1;
        if (fact.version === 2)
          throw new RollbackRefusal("新版同一变更身份存在重复审计，未猜测撤销目标");
      }
    }
    for (const fact of [...streams.log, ...streams.jsonl])
      if (
        fact.id === id &&
        fact.version === 2 &&
        fact.op === "ROLLBACK" &&
        !targets.has(fact.targetChangeId!)
      )
        throw new RollbackRefusal("新版撤销缺少原业务目标事实，未回退旧日志");
    return targets;
  }
  #latest(streams: Streams, id: string): ChangeRecord {
    const relevant = (facts: ChangeRecord[]) =>
      facts.filter((fact) => fact.id === id && !(fact.version === 2 && fact.op === "ROLLBACK"));
    const log = relevant(streams.log),
      jsonl = relevant(streams.jsonl);
    if (log.length && jsonl.length)
      throw new RollbackRefusal("新旧日志无法证明同卡最新业务变更顺序，未猜测回滚目标");
    const fact = (log.length ? log : jsonl).at(-1);
    if (fact === undefined) throw new RollbackRefusal("该卡没有原业务变更日志（无法回滚）");
    if (fact.op === "ROLLBACK")
      throw new RollbackRefusal("旧撤销日志缺少目标身份，不能确认最新目标或已撤销状态");
    return fact;
  }
  async #original(target: Target): Promise<MemoryCommitOp | undefined> {
    if (target.count !== 1) throw new RollbackRefusal("旧事实身份重复，未猜测撤销目标");
    const fact = target.fact;
    if (fact.version !== 2) return undefined;
    const plan = await this.owner.journal.load(fact.changeId.split("/")[0]!);
    if (plan === undefined) throw new Error("新版变更缺少原受理计划，未回退旧正文恢复");
    const op = plan.ops.find((value) => value.opId === fact.changeId);
    if (
      op === undefined ||
      plan.source.kind === "rollback" ||
      JSON.stringify(decodeMemoryChange(JSON.parse(op.auditLine))) !== JSON.stringify(fact)
    )
      throw new Error("新版公共事实与原计划/op/完整原像不符");
    if (!(await this.owner.journal.facts(plan)).has(receiptKey("complete", null)))
      throw new RollbackRefusal("原业务批次尚未完整确认，未接受新逆操作");
    await this.owner.journal.release(plan);
    return op;
  }
  #match(
    plan: MemoryCommitPlan,
    target: Target,
    streams: Streams,
    original?: MemoryCommitOp,
  ): void {
    const expected =
      target.fact.op === "ADD" ? "DELETE" : target.fact.op === "DELETE" ? "ADD" : "UPDATE";
    if (
      JSON.stringify(plan.source) !== JSON.stringify(target.source) ||
      plan.ops.length !== 1 ||
      plan.ops[0]!.kind !== expected ||
      (plan.ops[0]!.after ?? plan.ops[0]!.before)!.row.id !== target.fact.id
    )
      throw new Error("原撤销计划与目标身份或完整逆操作不符，未生成替代");
    if (
      original !== undefined &&
      (plan.ops[0]!.after ?? plan.ops[0]!.before)!.logicalPath !==
        (original.after ?? original.before)!.logicalPath
    )
      throw new Error("原撤销计划不在原业务逻辑位置，未扩大路径授权");
    const published = [...streams.log, ...streams.jsonl].filter(
      (fact) =>
        fact.id === target.fact.id &&
        fact.version === 2 &&
        fact.op === "ROLLBACK" &&
        fact.targetChangeId === target.source.key,
    );
    if (
      published.length > 1 ||
      published.some(
        (fact) =>
          JSON.stringify(fact) !==
          JSON.stringify(decodeMemoryChange(JSON.parse(plan.ops[0]!.auditLine))),
      )
    )
      throw new Error("原撤销公共事实与固定计划不符，未假报已撤销");
  }
  async #verify(target: Target): Promise<void> {
    const streams = await new MemoryAuditReader(this.owner.journal.files).readStreams();
    const now = this.#targets(streams, target.fact.id).get(target.source.key);
    if (
      now === undefined ||
      now.count !== 1 ||
      now.source.version !== target.source.version ||
      this.#source(this.#latest(streams, target.fact.id)).key !== target.source.key
    )
      throw new RollbackRefusal("原目标事实或最新业务身份已变化，未执行新撤销动作");
    await this.#original(now);
  }
  async #commit(
    plan: MemoryCommitPlan,
    target: Target,
    streams: Streams,
    original?: MemoryCommitOp,
  ): Promise<RollbackResult> {
    this.#match(plan, target, streams, original);
    const complete = (await this.owner.journal.facts(plan)).has(receiptKey("complete", null));
    const result = await this.owner.engine.commit(plan, {
      assertCurrent: () => this.owner.guard(),
      verifySource: () => this.#verify(target),
    });
    return {
      ok: true,
      action: result.plan.ops[0]!.kind === "DELETE" ? "removed" : "restored",
      restoredId: target.fact.id,
      ...(complete ? { reason: "该原变更已完成撤销，未再次修改记忆" } : {}),
    };
  }
  async #current(id: string, scope: string, logical?: string): Promise<MemoryCommitSnapshot> {
    this.owner.guard();
    const row = this.owner.row(id);
    if (row === undefined) throw new RollbackRefusal("当前卡已不存在，未猜测重建");
    if (row.scope !== scope || row.manual !== 0 || (row.status ?? "active") !== "active")
      throw new RollbackRefusal("当前身份、作用域、手编或非活跃保护不允许撤销");
    const card = await this.owner.card(row);
    if (card === undefined) throw new RollbackRefusal("当前索引缺原文件，未猜测恢复");
    await this.owner.validate(card);
    const source = this.owner.sources.get(card),
      current = this.owner.row(id);
    if (source === undefined || current === undefined || current.path !== source.path)
      throw new Error("当前记忆缺本轮可信完整源");
    const path = relative(this.owner.root, source.path).split(sep).join("/");
    if (
      (logical !== undefined && path !== logical) ||
      resolve(current.path) !== resolve(join(this.owner.root, path))
    )
      throw new RollbackRefusal("当前卡已离开原逻辑位置，未扩大恢复路径");
    return captureMemorySnapshot(source.raw, current, path);
  }
  async #inverse(target: Target, original?: MemoryCommitOp): Promise<MemoryCommitPlan> {
    const fact = target.fact;
    if (fact.manual === true) throw new RollbackRefusal("手写记忆受保护，拒绝回滚");
    if (!["ADD", "UPDATE", "DELETE"].includes(fact.op))
      throw new RollbackRefusal("该最新操作不支持撤销，未选择更旧变更");
    this.owner.guard();
    let before: MemoryCommitSnapshot | null = null,
      after: MemoryCommitSnapshot | null = null;
    const kind = fact.op === "ADD" ? "DELETE" : fact.op === "DELETE" ? "ADD" : "UPDATE";
    if (original === undefined) {
      if (fact.version === 2) throw new Error("新版撤销缺完整原操作");
      if (fact.op !== "UPDATE")
        throw new RollbackRefusal("旧新增/删除日志缺完整原像、位置和属性，未删除或重建记忆");
      const rejection = recoveryRejection(fact);
      if (rejection !== undefined) throw new RollbackRefusal(rejection);
      if (snapshotStatus(fact, "after") !== "完整")
        throw new RollbackRefusal("旧后态正文缺失、截断或完整性未知，未撤销");
      before = await this.#current(fact.id, target.source.scope);
      const raw = memorySnapshotBytes(before),
        fields = readMemoryEditFields(raw);
      if (
        before.row.type !== fact.type ||
        before.row.title !== fact.title ||
        fields.fields.content!.trim() !== fact.after_content
      )
        throw new RollbackRefusal("当前记忆与旧日志后态不符，未覆盖后续修改");
      const text = raw.toString("utf8"),
        header = text.slice(0, text.length - fields.fields.content!.length);
      const restored = Buffer.from(
        header + (header.endsWith("\n") ? "" : "\n") + fact.before_content!,
      );
      after = captureMemorySnapshot(restored, before.row, before.logicalPath);
    } else {
      const snapshot = (original.after ?? original.before)!;
      const path = join(this.owner.root, snapshot.logicalPath);
      if (snapshot.row.manual !== 0 || (snapshot.row.status ?? "active") !== "active")
        throw new RollbackRefusal("原卡属性不具备自动撤销资格");
      if (fact.op === "DELETE") {
        if (
          this.owner.row(fact.id) !== undefined ||
          this.owner.db().prepare("SELECT id FROM cards WHERE path = ?").get(path) !== undefined ||
          (await this.owner.journal.files.read(snapshot.logicalPath, 16 * 1024 * 1024)) !==
            undefined
        )
          throw new RollbackRefusal("原身份或原位置已有记忆，未覆盖恢复");
        after = captureMemorySnapshot(
          memorySnapshotBytes(snapshot),
          { ...snapshot.row, path },
          snapshot.logicalPath,
        );
      } else {
        before = await this.#current(fact.id, fact.scope!, snapshot.logicalPath);
        const raw = memorySnapshotBytes(before);
        if (fact.op === "ADD") {
          const keys = [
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
          ] as const;
          if (
            !raw.equals(memorySnapshotBytes(original.after!)) ||
            keys.some((key) => before!.row[key] !== original.after!.row[key])
          )
            throw new RollbackRefusal("新增卡完整后态或知识属性已变化，未删除当前记忆");
        } else {
          const row: MemoryRow = { ...before.row };
          for (const field of ["type", "title", "importance", "modified"] as const) {
            if (!original.changedFields.includes(field)) continue;
            if (row[field] !== original.after!.row[field])
              throw new RollbackRefusal(`记忆${field}索引已被后续修改，未覆盖撤销`);
            Object.assign(row, { [field]: original.before!.row[field] });
          }
          after = captureMemorySnapshot(
            restoreMemoryCardFields(
              raw,
              memorySnapshotBytes(original.before!),
              memorySnapshotBytes(original.after!),
            ),
            row,
            before.logicalPath,
          );
        }
      }
    }
    const source = target.source,
      batchId = memoryCommitId(source),
      issuedAt = Date.now();
    const op: Omit<MemoryCommitOp, "auditLine"> = {
      opId: `${batchId}/0`,
      kind,
      before,
      after,
      changedFields:
        before !== null && after !== null
          ? changedMemoryFields(memorySnapshotBytes(before), memorySnapshotBytes(after))
          : [],
    };
    const plan = {
      version: 1 as const,
      source,
      batchId,
      issuedAt,
      ops: [
        { ...op, auditLine: memoryAuditLine({ source, batchId, issuedAt }, op, this.owner.redact) },
      ],
    };
    return decodeMemoryCommitPlan(
      encodeMemoryCommitPlan({ ...plan, report: memoryCommitReport(plan) }),
    );
  }
  async rollback(cardId: string): Promise<RollbackResult> {
    let action: RollbackResult["action"] = "restored";
    try {
      await this.owner.engine.prepareAuditRead();
      await this.owner.journal.files.drain();
      const streams = await new MemoryAuditReader(this.owner.journal.files).readStreams();
      const targets = this.#targets(streams, cardId);
      // Match metadata first. The original Journal consumes its held acceptance before SQL recovery.
      for (const target of targets.values()) {
        const pending = await this.owner.journal.pending(target.source);
        if (pending.length === 0) continue;
        const original = await this.#original(target);
        return await this.#commit(pending[0]!, target, streams, original);
      }
      const latest = this.#latest(streams, cardId);
      action = latest.op === "ADD" ? "removed" : "restored";
      if (
        latest.scope === undefined ||
        !latest.scope ||
        latest.scope === "." ||
        latest.scope === ".." ||
        /[\0\r\n/\\:]/u.test(latest.scope)
      )
        throw new RollbackRefusal("原日志缺有效作用域，未猜测恢复位置");
      const source = this.#source(latest),
        target = targets.get(source.key);
      if (target === undefined) throw new RollbackRefusal("原日志缺有效作用域或完整目标身份");
      const original = await this.#original(target);
      const known = await this.owner.journal.load(memoryCommitId(source));
      if (known !== undefined) return await this.#commit(known, target, streams, original);
      if (
        [...streams.log, ...streams.jsonl].some(
          (fact) =>
            fact.id === cardId &&
            fact.version === 2 &&
            fact.op === "ROLLBACK" &&
            fact.targetChangeId === source.key,
        )
      )
        throw new Error("撤销公共事实缺原受理计划，未假报完成或重复新动作");
      const proposal = await this.#inverse(target, original);
      await this.#verify(target);
      const result = await this.owner.engine.commit(proposal, {
        assertCurrent: () => this.owner.guard(),
        verifySource: () => this.#verify(target),
      });
      return {
        ok: true,
        action: result.plan.ops[0]!.kind === "DELETE" ? "removed" : "restored",
        restoredId: cardId,
      };
    } catch (cause) {
      if (cause instanceof RollbackRefusal) return { ok: false, action, reason: cause.message };
      throw cause;
    }
  }
}
