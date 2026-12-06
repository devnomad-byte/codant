import { createHash } from "node:crypto";
import { z } from "zod";

import type { MemoryRow } from "./card-file.js";
import {
  assertMemoryFieldEdit,
  changedMemoryFields,
  MEMORY_EDIT_FIELDS,
  MEMORY_RAW_BYTES,
  readMemoryEditFields,
} from "./card-edit.js";

const PLAN_BYTES = 64 * 1024 * 1024;
const TOTAL_RAW_BYTES = 32 * 1024 * 1024;
const AUDIT_BYTES = 256 * 1024;
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const segment = z
  .string()
  .min(1)
  .refine((value) => value !== "." && value !== ".." && !/[\0\r\n/\\:]/u.test(value));
const sourceSchema = z.strictObject({
  kind: z.enum(["session", "task", "antibody", "rollback", "direct"]),
  scope: segment,
  key: z.string().min(1),
  version: z.string().min(1),
});
const rowSchema = z.strictObject({
  id: z.string().min(1),
  scope: segment,
  topic: z.string(),
  type: z.string(),
  title: z.string(),
  importance: z.number().finite(),
  strength: z.number().finite(),
  created: z.string(),
  modified: z.string(),
  origin_session: z.string().nullable(),
  manual: z.union([z.literal(0), z.literal(1)]),
  path: z.string().min(1),
  last_used: z.number().finite(),
  status: z.string().nullable(),
  replaced_by: z.string().nullable(),
  usage_count: z.number().int().nonnegative(),
});
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  logicalPath: z.string().min(1),
  bytes: z.number().int().nonnegative().max(MEMORY_RAW_BYTES),
  sha256: fingerprint,
  base64: z.string().max(4 * Math.ceil(MEMORY_RAW_BYTES / 3)),
  row: rowSchema,
});
const opSchema = z.strictObject({
  opId: z.string().min(1),
  kind: z.enum(["ADD", "UPDATE", "DELETE"]),
  before: snapshotSchema.nullable(),
  after: snapshotSchema.nullable(),
  changedFields: z.array(z.enum(MEMORY_EDIT_FIELDS)).max(MEMORY_EDIT_FIELDS.length),
  auditLine: z.string().min(1),
});
const planSchema = z.strictObject({
  version: z.literal(1),
  source: sourceSchema,
  batchId: fingerprint,
  issuedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ops: z.array(opSchema).max(64),
  report: z.strictObject({ name: z.string(), body: z.string(), sha256: fingerprint }).nullable(),
});
export type MemoryCommitSource = z.infer<typeof sourceSchema>;
export type MemoryCommitSnapshot = z.infer<typeof snapshotSchema>;
export type MemoryCommitOp = z.infer<typeof opSchema>;
export type MemoryCommitPlan = z.infer<typeof planSchema>;

/** Scope validation is shared with preflight callers before they can refresh an index. */
export function assertMemoryCommitScope(scope: string): void {
  segment.parse(scope);
}

/** A source identity and its content generation are separate; discovery uses the former. */
export function memoryCommitId(source: MemoryCommitSource): string {
  const value = sourceSchema.parse(source);
  if (
    value.kind === "task" &&
    (value.key !== value.key.trim() ||
      value.key === "." ||
      value.key === ".." ||
      /[\0\r\n/\\:]/u.test(value.key) ||
      !/^sha256-v1:[a-f0-9]{64}$/u.test(value.version))
  )
    throw new Error("记忆计划实际Task来源或内容代次无效");
  if (
    value.kind === "session" &&
    (!value.key.endsWith(".jsonl") ||
      value.key === ".jsonl" ||
      value.key !== value.key.trim() ||
      /[\0\r\n/\\:]/u.test(value.key) ||
      !/^sha256-v1:[a-f0-9]{64}$/u.test(value.version))
  )
    throw new Error("记忆计划实际会话来源或内容代次无效");
  return hash(JSON.stringify([value.kind, value.scope, value.key, value.version]));
}

export function memorySnapshotBytes(snapshot: MemoryCommitSnapshot): Buffer {
  const value = snapshotSchema.parse(snapshot);
  if (value.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value.base64))
    throw new Error("记忆原像base64格式无效");
  const raw = Buffer.from(value.base64, "base64");
  if (
    raw.toString("base64") !== value.base64 ||
    raw.length !== value.bytes ||
    hash(raw) !== value.sha256
  )
    throw new Error("记忆完整原像长度或指纹不符");
  const fields = readMemoryEditFields(raw);
  if (fields.id !== value.row.id) throw new Error("记忆原像与原索引身份不一致");
  for (const field of ["type", "title", "importance", "modified"] as const) {
    const text = fields.fields[field];
    if (text !== undefined && (field === "importance" ? Number(text) : text) !== value.row[field])
      throw new Error(`记忆原像与索引字段${field}不一致`);
  }
  const prefix =
    value.row.scope === "user" ? "user/topics/" : `projects/${value.row.scope}/topics/`;
  const name = value.logicalPath.slice(prefix.length);
  if (
    !value.logicalPath.startsWith(prefix) ||
    !name.endsWith(".md") ||
    name === ".md" ||
    !/^[^\0\r\n/\\:]+$/u.test(name)
  )
    throw new Error("记忆原像逻辑路径越出原作用域");
  return raw;
}

export function captureMemorySnapshot(
  raw: Buffer,
  row: MemoryRow,
  logicalPath: string,
): MemoryCommitSnapshot {
  if (raw.length > MEMORY_RAW_BYTES) throw new Error("记忆原像超过16MiB，未截断保存");
  const value = snapshotSchema.parse({
    version: 1,
    logicalPath,
    bytes: raw.length,
    sha256: hash(raw),
    base64: raw.toString("base64"),
    row,
  });
  memorySnapshotBytes(value);
  Object.freeze(value.row);
  return Object.freeze(value);
}

function auditMatches(plan: MemoryCommitPlan, op: MemoryCommitOp): void {
  if (
    Buffer.byteLength(op.auditLine) > AUDIT_BYTES ||
    !op.auditLine.endsWith("\n") ||
    op.auditLine.slice(0, -1).includes("\n")
  )
    throw new Error("记忆固定审计行不完整或超过256KiB");
  const value: unknown = JSON.parse(op.auditLine);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("记忆审计不是记录");
  const fact = value as Record<string, unknown>,
    row = (op.after ?? op.before)!.row;
  if (
    fact.version !== 2 ||
    fact.changeId !== op.opId ||
    fact.ts !== plan.issuedAt ||
    fact.id !== row.id ||
    fact.scope !== plan.source.scope ||
    fact.op !== (plan.source.kind === "rollback" ? "ROLLBACK" : op.kind)
  )
    throw new Error("记忆固定审计事实与原计划不一致");
  if (plan.source.kind === "rollback" && fact.targetChangeId !== plan.source.key)
    throw new Error("记忆撤销审计缺少原目标变更身份");
  for (const side of ["before", "after"] as const) {
    const snapshot = op[side],
      ref = fact[`${side}_ref`];
    if (snapshot === null) {
      if (ref !== undefined) throw new Error("不存在的记忆原像不能有审计引用");
    } else {
      if (ref === null || typeof ref !== "object" || Array.isArray(ref))
        throw new Error("记忆完整原像引用缺失");
      const r = ref as Record<string, unknown>;
      if (
        r.version !== 1 ||
        r.batchId !== plan.batchId ||
        r.opId !== op.opId ||
        r.side !== side ||
        r.bytes !== snapshot.bytes ||
        r.sha256 !== snapshot.sha256
      )
        throw new Error("记忆审计原像引用与固定来源不一致");
    }
  }
}

/** Decode a complete bounded immutable plan, never a replacement proposal for a lost plan. */
export function decodeMemoryCommitPlan(payload: string): MemoryCommitPlan {
  if (
    Buffer.byteLength(payload) > PLAN_BYTES ||
    !payload.endsWith("\n") ||
    payload.slice(0, -1).includes("\n")
  )
    throw new Error("记忆计划不完整或超过64MiB，未截断接受");
  const plan = planSchema.parse(JSON.parse(payload));
  if (plan.batchId !== memoryCommitId(plan.source)) throw new Error("记忆计划来源指纹不符");
  const ids = new Set<string>();
  let bytes = 0;
  for (const [index, op] of plan.ops.entries()) {
    if (
      op.opId !== `${plan.batchId}/${index}` ||
      (op.kind === "ADD"
        ? op.before !== null || op.after === null
        : op.kind === "DELETE"
          ? op.before === null || op.after !== null
          : op.before === null || op.after === null)
    )
      throw new Error("记忆操作身份或before/after不符");
    const identity = (op.after ?? op.before)!.row.id;
    if (ids.has(identity)) throw new Error("记忆计划不能重复修改同一卡片");
    ids.add(identity);
    for (const snapshot of [op.before, op.after]) {
      if (snapshot === null) continue;
      if (snapshot.row.id !== identity || snapshot.row.scope !== plan.source.scope)
        throw new Error("记忆计划卡片身份或作用域不一致");
      bytes += snapshot.bytes;
      if (bytes > TOTAL_RAW_BYTES) throw new Error("记忆完整原像总量超过32MiB");
      memorySnapshotBytes(snapshot);
      Object.freeze(snapshot.row);
      Object.freeze(snapshot);
    }
    if (op.kind === "UPDATE") {
      for (const key of Object.keys(op.before!.row) as (keyof MemoryRow)[]) {
        if (
          ["type", "title", "importance", "modified"].includes(key) &&
          op.before!.row[key] !== op.after!.row[key] &&
          !op.changedFields.includes(key as "type" | "title" | "importance" | "modified")
        )
          throw new Error("记忆索引字段变化没有对应原文字段变化");
        if (
          !["type", "title", "importance", "modified"].includes(key) &&
          op.before!.row[key] !== op.after!.row[key]
        )
          throw new Error("记忆字段计划改变了无关原索引属性");
      }
      if (
        op.before!.logicalPath !== op.after!.logicalPath ||
        op.before!.row.path !== op.after!.row.path
      )
        throw new Error("记忆更新不能移动原卡位置");
      const changed = changedMemoryFields(
        memorySnapshotBytes(op.before!),
        memorySnapshotBytes(op.after!),
      );
      assertMemoryFieldEdit(memorySnapshotBytes(op.before!), memorySnapshotBytes(op.after!));
      if (JSON.stringify(changed) !== JSON.stringify(op.changedFields))
        throw new Error("记忆计划变更字段与完整原像不一致");
    } else if (op.changedFields.length !== 0) throw new Error("整卡操作不能伪称字段更新");
    auditMatches(plan, op);
    Object.freeze(op.changedFields);
    Object.freeze(op);
  }
  if (plan.ops.length === 0 ? plan.report !== null : plan.report === null)
    throw new Error("记忆实际变更与固定报告不一致");
  if (plan.report !== null) {
    if (
      plan.report.name !== `diff-v2-${plan.batchId}.md` ||
      hash(plan.report.body) !== plan.report.sha256
    )
      throw new Error("记忆固定报告名称或内容指纹不符");
    Object.freeze(plan.report);
  }
  Object.freeze(plan.source);
  Object.freeze(plan.ops);
  return Object.freeze(plan);
}

export function encodeMemoryCommitPlan(plan: MemoryCommitPlan): string {
  const payload = JSON.stringify(plan) + "\n";
  decodeMemoryCommitPlan(payload);
  return payload;
}
