import { z } from "zod";

import type { MemoryCommitPlan } from "./commit-plan.js";

const receiptSchema = z.strictObject({
  version: z.literal(1),
  batchId: z.string().regex(/^[a-f0-9]{64}$/u),
  planHash: z.string().regex(/^[a-f0-9]{64}$/u),
  phase: z.enum(["file", "index", "audit", "report", "complete"]),
  opId: z.string().nullable(),
});
export type MemoryCommitReceipt = z.infer<typeof receiptSchema>;
export type MemoryCommitPhase = MemoryCommitReceipt["phase"];

export function receiptKey(phase: MemoryCommitPhase, opId: string | null): string {
  return `${phase}:${opId ?? "batch"}`;
}

/** Each phase is an actual fact, and cannot stand in for a later phase's confirmation. */
export function decodeMemoryCommitReceipt(
  line: string,
  plan: MemoryCommitPlan,
  planHash: string,
  previous: ReadonlySet<string>,
): MemoryCommitReceipt {
  if (
    !line.endsWith("\n") ||
    line.slice(0, -1).includes("\n") ||
    Buffer.byteLength(line) > 256 * 1024
  )
    throw new Error("记忆阶段凭据不是完整有界行");
  const value = receiptSchema.parse(JSON.parse(line));
  if (value.batchId !== plan.batchId || value.planHash !== planHash)
    throw new Error("记忆阶段凭据与原计划指纹不符");
  const batchPhase = value.phase === "report" || value.phase === "complete";
  if (batchPhase ? value.opId !== null : !plan.ops.some((op) => op.opId === value.opId))
    throw new Error("记忆阶段凭据操作身份不符");
  const needs: string[] = [];
  if (value.phase === "index") needs.push(receiptKey("file", value.opId));
  if (value.phase === "audit")
    needs.push(receiptKey("file", value.opId), receiptKey("index", value.opId));
  if (batchPhase)
    for (const op of plan.ops)
      needs.push(
        receiptKey("file", op.opId),
        receiptKey("index", op.opId),
        receiptKey("audit", op.opId),
      );
  if (value.phase === "report" && plan.report === null) throw new Error("无报告计划不能确认报告");
  if (value.phase === "complete" && plan.report !== null) needs.push(receiptKey("report", null));
  if (needs.some((key) => !previous.has(key))) throw new Error("记忆阶段凭据缺少原前置事实");
  if (previous.has(receiptKey(value.phase, value.opId)))
    throw new Error("记忆阶段凭据重复，未覆盖原事实");
  if (previous.has(receiptKey("complete", null))) throw new Error("已完成记忆计划后出现新事实");
  return Object.freeze(value);
}
