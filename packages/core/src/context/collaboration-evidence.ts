import { z } from "zod";
import { antMessageSchema } from "./ant-mail-context.js";

const collaborationId = z.string().min(1).max(256);

/** Shared with the API's durable accepted-message reader. */
export const collaborationAcceptedSchema = z.strictObject({
  kind: z.literal("accepted"),
  category: z.enum(["message", "terminal"]),
  key: z.string().min(1).max(1024),
  rootTaskId: collaborationId,
  senderTaskId: collaborationId,
  senderGeneration: z.int().nonnegative(),
  targetTaskId: collaborationId,
  targetGeneration: z.int().nonnegative().optional(),
  message: antMessageSchema,
  note: z.string().max(1000),
});
export const collaborationReceiptSchema = z.strictObject({
  kind: z.literal("receipt"),
  rootTaskId: collaborationId,
  messageId: z.uuid(),
  state: z.enum(["queued", "recipient-unavailable", "queue-rejected", "recorded", "model-request"]),
  at: z.int().nonnegative(),
  visibleBytes: z.int().nonnegative().optional(),
  totalBytes: z.int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  note: z.string().max(1000),
});
export type CollaborationAccepted = z.infer<typeof collaborationAcceptedSchema>;
export type CollaborationReceipt = z.infer<typeof collaborationReceiptSchema>;

export function recoveredNoticeChildId(key: unknown): string | undefined {
  const prefix = "terminal:",
    suffix = ":0:failed";
  if (typeof key === "string" && key.startsWith(prefix) && key.endsWith(suffix))
    return key.slice(prefix.length, -suffix.length);
  return undefined;
}

/** The payload is validated by its API owner; this envelope authenticates the host writer. */
export const collaborationEvidenceSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal("host-collaboration"),
  taskId: z.string().min(1).max(512),
  fact: z.record(z.string(), z.unknown()),
});

export interface CollaborationEvidence {
  readonly taskId: string;
  readonly text: string;
}
const issued = new WeakSet<CollaborationEvidence>();

/** Freeze the serialized bytes: callers cannot mutate an issued fact through nested objects. */
export function issueCollaborationEvidence(
  taskId: string,
  fact: Record<string, unknown>,
): CollaborationEvidence {
  const text = JSON.stringify(
    collaborationEvidenceSchema.parse({ version: 1, source: "host-collaboration", taskId, fact }),
  );
  if (Buffer.byteLength(text, "utf8") > 512 * 1024) throw new Error("协作证据超过原持久记录上限");
  const evidence = Object.freeze({ taskId, text });
  issued.add(evidence);
  return evidence;
}

export function assertIssuedCollaborationEvidence(evidence: CollaborationEvidence): void {
  if (!issued.has(evidence)) throw new Error("协作证据缺少原宿主签发身份");
}

export function isCollaborationEvidenceText(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "source" in value &&
    value.source === "host-collaboration"
  );
}
