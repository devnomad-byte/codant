import { createHash } from "node:crypto";
import { z } from "zod";

import type { LegacyChangeRecord } from "./workspace.js";

export const SNAPSHOT_MAX_CHARS = 16_384;
export interface ChangeSnapshot {
  readonly hashAlgorithm: "sha256-utf8-v1" | null;
  readonly originalChars: number | null;
  readonly hash: string | null;
  readonly truncated: boolean | null;
}
export const UNKNOWN_SNAPSHOT: ChangeSnapshot = {
  hashAlgorithm: null,
  originalChars: null,
  hash: null,
  truncated: null,
};
const snapshot = z.strictObject({
  hashAlgorithm: z.literal("sha256-utf8-v1").nullable(),
  originalChars: z.number().int().nonnegative().nullable(),
  hash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
  truncated: z.boolean().nullable(),
});
const record = z
  .object({
    version: z.literal(1).optional(),
    ts: z.number().int().nonnegative(),
    op: z.enum(["ADD", "UPDATE", "DELETE", "MERGE", "SUPERSEDE", "ROLLBACK"]),
    id: z.string().min(1),
    title: z.string(),
    scope: z.string().optional(),
    type: z.string().optional(),
    manual: z.boolean().optional(),
    before_hash: z.string().optional(),
    after_hash: z.string().optional(),
    before_content: z.string().optional(),
    after_content: z.string().optional(),
    before_snapshot: snapshot.optional(),
    after_snapshot: snapshot.optional(),
  })
  .passthrough();
const fullHash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function validateSnapshot(content: string | undefined, value: ChangeSnapshot | undefined): void {
  if (content === undefined) {
    if (value !== undefined) throw new Error("无正文的快照元信息无效");
    return;
  }
  if (value === undefined || content.length > SNAPSHOT_MAX_CHARS)
    throw new Error("快照元信息缺失或正文超限");
  const unknown =
    value.hashAlgorithm === null &&
    value.originalChars === null &&
    value.hash === null &&
    value.truncated === null;
  if (unknown) return;
  if (
    value.hashAlgorithm === null ||
    value.originalChars === null ||
    value.hash === null ||
    value.truncated === null ||
    (value.truncated
      ? value.originalChars <= content.length
      : value.originalChars !== content.length || value.hash !== fullHash(content))
  )
    throw new Error("快照长度、指纹或截断状态不符");
}

/** Legacy records remain readable; only v1 metadata establishes content completeness. */
export function decodeChange(value: unknown): LegacyChangeRecord {
  const checked = record.parse(value) as LegacyChangeRecord;
  if (checked.version === 1) {
    validateSnapshot(checked.before_content, checked.before_snapshot);
    validateSnapshot(checked.after_content, checked.after_snapshot);
  }
  return checked;
}

/** All producers submit full bodies, or explicitly preserve an older snapshot's metadata. */
export function encodeChange(value: LegacyChangeRecord): LegacyChangeRecord {
  const checked = record.parse(value) as LegacyChangeRecord;
  const result = { ...checked, version: 1 as const };
  for (const side of ["before", "after"] as const) {
    const contentKey = `${side}_content` as const,
      snapshotKey = `${side}_snapshot` as const;
    const content = checked[contentKey];
    if (content === undefined) continue;
    let clipped = content.slice(0, SNAPSHOT_MAX_CHARS);
    if (clipped.length < content.length && /[\uD800-\uDBFF]$/u.test(clipped))
      clipped = clipped.slice(0, -1);
    result[contentKey] = clipped;
    result[snapshotKey] = checked[snapshotKey] ?? {
      hashAlgorithm: "sha256-utf8-v1",
      originalChars: content.length,
      hash: fullHash(content),
      truncated: clipped.length !== content.length,
    };
  }
  return decodeChange(result);
}

export function snapshotStatus(record: LegacyChangeRecord, side: "before" | "after"): string {
  if (record[`${side}_content`] === undefined) return "缺少";
  const snapshot = record[`${side}_snapshot`];
  if (record.version !== 1 || snapshot?.truncated === null || snapshot === undefined)
    return "完整性未知";
  return snapshot.truncated ? "已截断" : "完整";
}

/** Content eligibility only; full card identity, current protection and undo are DDD19. */
export function recoveryRejection(record: LegacyChangeRecord): string | undefined {
  if (!["UPDATE", "DELETE"].includes(record.op)) return "该操作不支持正文快照恢复";
  if (snapshotStatus(record, "before") !== "完整")
    return "日志正文快照缺失、已截断或完整性未知，未恢复";
  if (
    record.scope === undefined ||
    record.scope.length === 0 ||
    !["user", "feedback", "project", "reference", "skill", "antibody"].includes(record.type ?? "")
  )
    return "日志缺少有效作用域或记忆类型，未恢复";
  return undefined;
}
