import { z } from "zod";

const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().min(1).max(256);
const cursor = z.string().min(1).max(8192);
export const taskChangeIdentitySchema = z.strictObject({
  taskId: z.uuid(),
  rootTaskId: z.uuid(),
  agentId: id,
  generation: z.int().positive(),
  turnId: id.nullable(),
  callId: id.nullable(),
  actionId: id.nullable(),
  workspaceRoot: z.string().min(1).max(4096),
});
export const taskChangeDeliverySchema = z.strictObject({
  kind: z.enum(["publication", "handoff"]),
  target: z.enum(["workspace", "parent"]),
  targetTaskId: z.uuid().nullable(),
  publicationId: id.nullable(),
  actionId: id,
  fingerprint: hash,
  status: z.enum(["prepared", "started", "confirmed", "unknown"]),
  resourcesClosed: z.boolean(),
});
export const taskChangeProvenanceSchema = z.strictObject({
  artifactId: z.uuid(),
  candidateSHA256: hash,
  baseSHA256: hash,
  oursSHA256: hash,
  theirsSHA256: hash,
});
export const taskChangeContentSchema = z.strictObject({
  file: z.string().regex(/^[a-f0-9-]{36}\.(?:before|after|diff)$/u),
  bytes: count,
  sha256: hash,
  text: z.boolean(),
  lines: count.nullable(),
  mode: z.string().max(32).exactOptional(),
  kind: z.enum(["file", "symlink", "directory"]).exactOptional(),
});
export const taskChangeStatsSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    added: count,
    deleted: count,
    algorithm: z.enum(["line-alignment", "full-replacement", "equal"]),
  }),
  z.strictObject({ kind: z.enum(["binary", "unknown"]), reason: z.string().max(512) }),
]);
export const taskChangeRowSchema = z
  .strictObject({
    entryId: z.uuid(),
    identity: taskChangeIdentitySchema,
    source: z.enum(["writes", "candidate", "delivered"]),
    path: z.string().min(1).max(4096),
    operation: z.enum(["add", "modify", "delete", "move", "mode", "type"]),
    createdAt: count,
    state: z.enum(["prepared", "confirmed", "unknown"]),
    before: taskChangeContentSchema.nullable(),
    after: taskChangeContentSchema.nullable(),
    stats: taskChangeStatsSchema,
    provenance: taskChangeProvenanceSchema.exactOptional(),
    delivery: taskChangeDeliverySchema.exactOptional(),
    previousEntryId: z.uuid().exactOptional(),
    continuity: z.enum(["first", "continuous", "external-change"]),
    supersededBy: z.uuid().exactOptional(),
  })
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 16 * 1024);
export const taskChangeListResultSchema = z.strictObject({
  status: z.enum(["found", "missing", "unsupported", "source-changed"]),
  taskId: z.uuid(),
  data: z.array(taskChangeRowSchema).max(16),
  prefix: z.strictObject({ bytes: count, sha256: hash }).nullable(),
  coverage: z.enum(["file-tools-only", "candidate-tree", "delivery-facts"]),
  notice: z.string().max(1024),
  nextCursor: cursor.exactOptional(),
});
export const taskChangeReadResultSchema = z.strictObject({
  status: z.enum(["found", "missing", "unsupported", "source-changed"]),
  taskId: z.uuid(),
  entryId: z.uuid(),
  part: z.enum(["diff", "before", "after"]),
  row: taskChangeRowSchema.exactOptional(),
  encoding: z.enum(["utf8", "base64"]),
  body: z.string().max(24576),
  offset: count,
  bytes: count,
  totalBytes: count,
  sha256: hash.nullable(),
  startLine: count.nullable(),
  notice: z.string().max(1024),
  nextCursor: cursor.exactOptional(),
});
export type TaskChangeIdentity = z.infer<typeof taskChangeIdentitySchema>;
export type TaskChangeDelivery = z.infer<typeof taskChangeDeliverySchema>;
export type TaskChangeProvenance = z.infer<typeof taskChangeProvenanceSchema>;
export type TaskChangeContent = z.infer<typeof taskChangeContentSchema>;
export type TaskChangeRow = z.infer<typeof taskChangeRowSchema>;
export type TaskChangeStats = z.infer<typeof taskChangeStatsSchema>;
export type TaskChangeListResult = z.infer<typeof taskChangeListResultSchema>;
export type TaskChangeReadResult = z.infer<typeof taskChangeReadResultSchema>;
export interface TaskChangeListInput {
  taskId: string;
  generation?: number;
  turnId?: string;
  source: "writes" | "candidate" | "delivered";
  cursor?: string;
  limit?: number;
}
export interface TaskChangeReadInput {
  taskId: string;
  entryId: string;
  part: "diff" | "before" | "after";
  cursor?: string;
}
