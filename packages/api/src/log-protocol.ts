import { z } from "zod";
import { modelRequestLogEventSchema } from "@codant/core/model-request-log";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(256);
export const logKindSchema = z.enum(["model", "daemon", "network"]);
export const daemonLogCodeSchema = z.enum([
  "starting",
  "ready",
  "startup_failed",
  "storage_failed",
  "closing",
  "resources_closed",
  "close_failed",
  "unstructured_omitted",
  "diagnostic",
]);
export const memoryDiagnosticSchema = z.strictObject({
  component: z.literal("memory"),
  reason: z.enum([
    "registry_unavailable",
    "registration_failed",
    "cleanup_unconfirmed",
    "archive_failed",
    "job_failed",
    "queue_unavailable",
    "sweep_failed",
    "task_source_unavailable",
    "task_source_unclassified",
  ]),
  failure: z
    .strictObject({
      kind: z.enum(["memory-phase1", "memory-session-exit", "memory-antibody", "memory-task"]),
      jobId: z.string().regex(/^sha256-v1:[a-f0-9]{64}$/u),
      runId: z.uuid(),
      reason: z.enum([
        "extract_response_invalid",
        "consolidate_response_invalid",
        "processing_failed",
      ]),
    })
    .optional(),
});
export type MemoryDiagnostic = z.infer<typeof memoryDiagnosticSchema>;
export const shutdownDiagnosticSchema = z.strictObject({
  component: z.literal("shutdown"),
  resource: z.enum([
    "model_discovery",
    "queen",
    "exec",
    "scout",
    "task_history",
    "artifact_inventory",
    "changes",
    "input_coordinator",
    "checker_host",
    "sandbox",
    "sandbox_diagnostics",
    "hooks",
    "mcp",
    "network",
    "http_proxy",
    "network_log",
    "memory",
    "model_setup",
    "model_client",
    "input_queue",
    "job_queue",
    "compaction_audit",
    "task_store",
    "command_rules",
    "budget",
    "timer",
    "sweep_timer",
    "swarm_hub",
    "exec_transfers",
    "swarm",
    "daemon",
    "transport",
    "logs",
    "lock",
    "session_inputs",
  ]),
  phase: z.enum(["stop", "drain", "close", "verify"]),
  reason: z.enum(["rejected", "unconfirmed", "fatal"]),
  resourcesConfirmed: z.boolean().optional(),
});
export type ShutdownDiagnostic = z.infer<typeof shutdownDiagnosticSchema>;
export const daemonLogRecordSchema = z
  .object({
    version: z.literal(1),
    source: z.literal("daemon"),
    runtimeId: z.uuid(),
    atMs: count,
    code: daemonLogCodeSchema,
    bytes: count.optional(),
    diagnostic: z.union([memoryDiagnosticSchema, shutdownDiagnosticSchema]).optional(),
  })
  .strict()
  .refine((record) => record.diagnostic === undefined || record.code === "diagnostic");
export const networkLogRecordSchema = z
  .object({
    version: z.literal(1),
    source: z.literal("network"),
    runtimeId: z.uuid(),
    ownerId: z.uuid(),
    policyId: z.string().regex(/^[a-f0-9]{64}$/u),
    configSource: z.string().regex(/^user-config:[a-f0-9]{64}$/u),
    atMs: count,
    kind: z.enum(["network_decision", "network_decision_dropped"]),
    host: z.string().max(1024).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    decision: z.enum(["allow", "deny"]).optional(),
    reason: z
      .string()
      .regex(/^[a-z_]{1,64}$/u)
      .optional(),
    dropped: count.optional(),
    taskId: z.literal("unknown"),
    agentId: z.literal("unknown"),
    generation: z.literal("unknown"),
  })
  .strict();
export const logRecordSchema = z.union([
  modelRequestLogEventSchema,
  daemonLogRecordSchema,
  networkLogRecordSchema,
]);
export type LogRecord = z.infer<typeof logRecordSchema>;
export type LogKind = z.infer<typeof logKindSchema>;
export type DaemonLogCode = z.infer<typeof daemonLogCodeSchema>;
export type NetworkLogRecord = z.infer<typeof networkLogRecordSchema>;
export const logFileIdSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}\/(?:model|daemon|network)-[a-f0-9-]{36}-[0-9]{10}\.jsonl$/u);
const cursor = z.string().min(1).max(4096);
export const logStatusParamsSchema = z.object({}).strict();
export const logStatusResponseSchema = z
  .object({
    mode: z.enum(["online", "offline"]),
    runtimeId: z.uuid().nullable(),
    directory: z.string(),
    legacyFile: z.string(),
    legacyFormat: z.literal("original-stderr-preserved"),
    state: z.enum(["ready", "pending", "failed", "closing", "close_failed", "closed", "unknown"]),
    observerFailures: count.nullable(),
    confirmed: count.nullable(),
    dropped: count.nullable(),
    pending: count.nullable(),
    unconfirmed: count.nullable(),
    reason: z.enum(["none", "io_failed", "invalid_record", "offline"]),
  })
  .strict();
export const logListParamsSchema = z
  .object({
    kind: logKindSchema.optional(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .refine((date) => {
        const midnight = new Date(`${date}T00:00:00.000Z`);
        return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === date;
      }, "日期必须是有效的 UTC 日期（YYYY-MM-DD）。")
      .optional(),
    taskId: id.optional(),
    requestId: id.optional(),
    cursor: cursor.optional(),
    limit: z.number().int().min(1).max(16).default(8),
  })
  .strict();
export const logReadParamsSchema = z
  .object({
    fileId: logFileIdSchema,
    cursor: cursor.optional(),
  })
  .strict();
export const logListResponseSchema = z
  .object({
    data: z
      .array(z.object({ fileId: logFileIdSchema, offset: count, record: logRecordSchema }).strict())
      .max(16),
    nextCursor: cursor.nullable(),
    scannedBytes: count,
  })
  .strict();
export const logReadResponseSchema = z
  .object({
    fileId: logFileIdSchema,
    content: z.string(),
    fromByte: count,
    toByte: count,
    capturedBytes: count,
    nextCursor: cursor.nullable(),
  })
  .strict();
export type LogStatusResponse = z.infer<typeof logStatusResponseSchema>;
export type LogListParams = z.input<typeof logListParamsSchema>;
export type LogListResponse = z.infer<typeof logListResponseSchema>;
export type LogReadParams = z.infer<typeof logReadParamsSchema>;
export type LogReadResponse = z.infer<typeof logReadResponseSchema>;
export const logSchemas = {
  logStatusParams: logStatusParamsSchema,
  logStatusResponse: logStatusResponseSchema,
  logListParams: logListParamsSchema,
  logListResponse: logListResponseSchema,
  logReadParams: logReadParamsSchema,
  logReadResponse: logReadResponseSchema,
};
