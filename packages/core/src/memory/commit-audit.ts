import { createHash } from "node:crypto";
import { z } from "zod";

import { readMemoryEditFields } from "./card-edit.js";
import { memorySnapshotBytes } from "./commit-plan.js";
import type { MemoryCommitOp, MemoryCommitPlan, MemoryCommitSnapshot } from "./commit-plan.js";

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const changeId = z.string().regex(/^[a-f0-9]{64}\/(?:[0-9]|[1-5][0-9]|6[0-3])$/u);
const reference = z.strictObject({
  version: z.literal(1),
  batchId: fingerprint,
  opId: changeId,
  side: z.enum(["before", "after"]),
  bytes: z
    .number()
    .int()
    .nonnegative()
    .max(16 * 1024 * 1024),
  sha256: fingerprint,
});
const preview = z.strictObject({
  hashAlgorithm: z.literal("sha256-utf8-v1"),
  originalChars: z.number().int().nonnegative(),
  hash: fingerprint,
  truncated: z.boolean(),
});
const record = z.strictObject({
  version: z.literal(2),
  changeId,
  ts: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  op: z.enum(["ADD", "UPDATE", "DELETE", "ROLLBACK"]),
  id: z.string().min(1),
  title: z.string().max(80),
  scope: z.string().min(1),
  type: z.enum(["user", "feedback", "project", "reference", "skill", "antibody"]),
  manual: z.literal(false),
  targetChangeId: z.string().min(1).optional(),
  before_ref: reference.optional(),
  after_ref: reference.optional(),
  before_content: z.string().max(16_384).optional(),
  after_content: z.string().max(16_384).optional(),
  before_snapshot: preview.optional(),
  after_snapshot: preview.optional(),
});
export type MemoryChangeRecord = z.infer<typeof record>;

/** Public evidence contains bounded redacted previews and refs, never private backup bytes. */
export function decodeMemoryChange(value: unknown): MemoryChangeRecord {
  const fact = record.parse(value);
  if ((fact.op === "ROLLBACK") !== (fact.targetChangeId !== undefined))
    throw new Error("记忆撤销审计缺少原目标身份或普通审计携带撤销身份");
  if (
    (fact.op === "ADD" && (fact.before_ref !== undefined || fact.after_ref === undefined)) ||
    (fact.op === "DELETE" && (fact.before_ref === undefined || fact.after_ref !== undefined)) ||
    (fact.op === "UPDATE" && (fact.before_ref === undefined || fact.after_ref === undefined)) ||
    (fact.before_ref === undefined && fact.after_ref === undefined)
  )
    throw new Error("记忆审计实际before/after引用不完整");
  for (const side of ["before", "after"] as const) {
    const ref = fact[`${side}_ref`],
      text = fact[`${side}_content`],
      meta = fact[`${side}_snapshot`];
    if (ref === undefined) {
      if (text !== undefined || meta !== undefined) throw new Error("无原像不能伪造正文preview");
      continue;
    }
    if (
      ref.opId !== fact.changeId ||
      ref.batchId !== fact.changeId.split("/")[0] ||
      ref.side !== side ||
      text === undefined ||
      meta === undefined ||
      (meta.truncated
        ? meta.originalChars <= text.length
        : meta.originalChars !== text.length || meta.hash !== hash(text))
    )
      throw new Error("记忆审计原像引用或preview长度/指纹不符");
  }
  if (Buffer.byteLength(JSON.stringify(fact) + "\n") > 256 * 1024)
    throw new Error("记忆审计超过单行完整预算");
  return fact;
}

export function memoryAuditLine(
  plan: Pick<MemoryCommitPlan, "source" | "batchId" | "issuedAt">,
  op: Omit<MemoryCommitOp, "auditLine">,
  redact: (text: string) => string,
): string {
  const row = (op.after ?? op.before)!.row;
  const fact: Record<string, unknown> = {
    version: 2,
    changeId: op.opId,
    ts: plan.issuedAt,
    op: plan.source.kind === "rollback" ? "ROLLBACK" : op.kind,
    id: row.id,
    title: redact(row.title).slice(0, 80),
    scope: row.scope,
    type: row.type,
    manual: false,
    ...(plan.source.kind === "rollback" ? { targetChangeId: plan.source.key } : {}),
  };
  for (const side of ["before", "after"] as const) {
    const snapshot: MemoryCommitSnapshot | null = op[side];
    if (snapshot === null) continue;
    const full = redact(readMemoryEditFields(memorySnapshotBytes(snapshot)).fields.content ?? "");
    let text = full.slice(0, 16_384);
    if (text.length < full.length && /[\uD800-\uDBFF]$/u.test(text)) text = text.slice(0, -1);
    fact[`${side}_ref`] = {
      version: 1,
      batchId: plan.batchId,
      opId: op.opId,
      side,
      bytes: snapshot.bytes,
      sha256: snapshot.sha256,
    };
    fact[`${side}_content`] = text;
    fact[`${side}_snapshot`] = {
      hashAlgorithm: "sha256-utf8-v1",
      originalChars: full.length,
      hash: hash(full),
      truncated: text.length !== full.length,
    };
  }
  return JSON.stringify(decodeMemoryChange(fact)) + "\n";
}

/** Issued time, content and public name are frozen before acceptance, including retries. */
export function memoryCommitReport(
  plan: Omit<MemoryCommitPlan, "report">,
): MemoryCommitPlan["report"] {
  if (plan.ops.length === 0) return null;
  const name = `diff-v2-${plan.batchId}.md`;
  const lines = [
    `# 记忆变更报告 ${name.slice(0, -3)}`,
    `受理时间：${new Date(plan.issuedAt).toISOString()}`,
    `变更数：${plan.ops.length}`,
    "",
  ];
  for (const op of plan.ops) {
    const fact = decodeMemoryChange(JSON.parse(op.auditLine));
    lines.push(
      `- [${fact.op}] ${fact.title} (${fact.id})`,
      `  变更身份：${fact.changeId}`,
      `  原卡完整原像已保存；/memory rollback ${fact.id}`,
    );
    for (const side of ["before", "after"] as const) {
      if (fact[`${side}_ref`] === undefined) continue;
      lines.push(
        `  ${side} 正文预览（${fact[`${side}_snapshot`]!.truncated ? "已截断" : "完整脱敏预览"}）：`,
        "",
        fact[`${side}_content`]!,
        "",
      );
    }
  }
  lines.push("正文预览已脱敏；完整恢复依据私有版本原像及当前卡片保护。", "");
  const body = lines.join("\n");
  return { name, body, sha256: hash(body) };
}
