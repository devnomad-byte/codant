import { createHash } from "node:crypto";
import type { HistoryByteReader } from "./history-source.js";

import { ConfigError } from "../model/types.js";
import { sessionGuidanceAdoptionSchema } from "../context/session-guidance-schema.js";
import type {
  SessionGuidancePrepared,
  SessionGuidanceRecovery,
} from "../context/session-guidance-schema.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import {
  isUserFileSidecar,
  readUserFileFields,
  userFileSidecarSchema,
} from "../context/user-file-history.js";
import { readSessionGuidanceSource } from "./session-guidance-recovery.js";
import { readHistoryBytes } from "./session-history-source.js";

// Covers escaped 256KiB text twice (image projection) and the existing eight bounded file facts.
// Image bytes themselves are stored as original imageRef records before guidance is written.
export const SESSION_GUIDANCE_RECORD_BYTES = 8 * 1024 * 1024;
interface Row {
  readonly value: Record<string, unknown>;
  readonly hash: string;
  readonly end: number;
}

/** One selected row only; no complete history read, and no retained body in the result. */
async function rowAt(
  file: HistoryByteReader,
  size: number,
  start: number,
): Promise<Row | undefined> {
  if (start === size) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = createHash("sha256");
  const parts: string[] = [];
  let offset = start;
  while (offset < size) {
    const bytes = await readHistoryBytes(file, offset, Math.min(64 * 1024, size - offset));
    const newline = bytes.indexOf(10);
    const used = newline < 0 ? bytes.length : newline + 1;
    if (offset + used - start > SESSION_GUIDANCE_RECORD_BYTES)
      throw new ConfigError("原指导单条审计超过8MiB界限，未截断或猜测采用结果");
    hash.update(bytes.subarray(0, used));
    parts.push(decoder.decode(bytes.subarray(0, used), { stream: true }));
    offset += used;
    if (newline < 0) continue;
    parts.push(decoder.decode());
    const value: unknown = JSON.parse(parts.join(""));
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new ConfigError("原指导定位记录不是JSON对象，未猜测采用结果");
    return { value: value as Record<string, unknown>, hash: hash.digest("hex"), end: offset };
  }
  throw new ConfigError("原指导定位记录末行未完整，原保存尚未确认");
}

/** The caller owns the original FD, confirms the prefix and rechecks source/close after reading. */
export async function readSessionGuidance(
  file: HistoryByteReader,
  size: number,
  prepared: SessionGuidancePrepared,
): Promise<SessionGuidanceRecovery> {
  const { source, base } = prepared;
  let user = await rowAt(file, size, base.bytes);
  if (user === undefined) return { state: "absent" };
  const original = readSessionGuidanceSource(user.value, source.activity.sessionId);
  if (original === undefined) {
    if (user.value.name === "codant_guidance_adoption" || isUserFileSidecar(user.value))
      throw new ConfigError("原指导基点缺首用户记录，不能单凭后续标记确认采用");
    return { state: "absent" };
  }
  if (JSON.stringify(original) !== JSON.stringify(source))
    throw new ConfigError("原指导基点的输入、版本、用户ID或活动身份不符");
  const files = readUserFileFields(user.value, source.activity.sessionId)?.files;
  const identity =
    files !== undefined && user.value.source === "session-task-history" ? user.value : undefined;
  if (
    identity !== undefined &&
    (identity.taskId !== source.activity.taskId ||
      identity.agentId !== source.activity.agentId ||
      identity.generation !== source.activity.generation)
  )
    throw new ConfigError("原指导用户行与活动身份不符，未确认采用");
  const submissionId = identity?.submissionId;
  if (user.value.contentParts !== undefined) imageContentSchema.parse(user.value.contentParts);
  const userHash = user.hash;
  const afterUser = user.end;
  user = undefined;
  let next = await rowAt(file, size, afterUser);
  let attachmentHash: string | undefined;
  if (next !== undefined && isUserFileSidecar(next.value)) {
    const sidecar = userFileSidecarSchema.parse(next.value);
    if (
      files === undefined ||
      sidecar.sessionId !== source.activity.sessionId ||
      sidecar.userRecordId !== source.userRecordId ||
      JSON.stringify(sidecar.files) !== JSON.stringify(files) ||
      sidecar.facts.some(
        (fact) =>
          fact.taskId !== source.activity.taskId ||
          fact.rootTaskId !== source.activity.taskId ||
          (submissionId !== undefined && fact.submissionId !== submissionId),
      )
    )
      throw new ConfigError("原指导附件与指定用户或任务不符，未确认采用");
    attachmentHash = next.hash;
    const afterSidecar = next.end;
    next = undefined;
    next = await rowAt(file, size, afterSidecar);
  }
  if (next?.value.name !== "codant_guidance_adoption") return { state: "historySaved" };
  const adoption = sessionGuidanceAdoptionSchema.parse(next.value);
  if (
    JSON.stringify(adoption.source) !== JSON.stringify(source) ||
    JSON.stringify(adoption.base) !== JSON.stringify(base) ||
    adoption.result.userRecordSha256 !== userHash ||
    adoption.result.attachmentSha256 !== attachmentHash ||
    (files !== undefined && attachmentHash === undefined)
  )
    throw new ConfigError("指定指导的采用标记与原基点或确定结果不符");
  return { state: "viewAdopted", adoption };
}
