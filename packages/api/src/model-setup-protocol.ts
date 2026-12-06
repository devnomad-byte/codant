import { z } from "zod";

export const MODEL_SETUP_METHODS = ["model/setup"] as const;
export const MODEL_SETUP_FRAME_BYTES = 65_536;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const text = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const wire = z.enum(["openai-chat-completions", "anthropic-messages", "openai-responses"]);
const auth = z.enum(["credential", "none"]);
const revision = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const pageRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const cursor = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const page = { cursor: cursor.optional(), limit: z.int().min(1).max(50).optional() };
const owner = { ownerId: id, draftId: id };
const write = { ...owner, operationId: id, expectedRevision: revision };
const chat = z.enum(["max_tokens", "max_completion_tokens"]);
const modelInput = z.strictObject({
  id: text,
  sourceAlias: text.optional(),
  contextWindow: z.int().min(1024).max(Number.MAX_SAFE_INTEGER).optional(),
  maxOutputTokens: z.int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  chatMaxTokensField: chat.optional(),
});
export const modelSetupErrorCodeSchema = z.enum([
  "model_source",
  "resource_limit",
  "conflict",
  "unavailable",
  "auth",
  "rate_limit",
  "timeout",
  "quota",
  "protocol",
  "cancelled",
  "unknown",
  "publication",
  "invalid",
  "not_found",
]);
export const modelSetupParamsSchema = z.discriminatedUnion("action", [
  z
    .strictObject({ action: z.literal("providers"), ownerId: id.optional(), ...page })
    .refine((value) => value.cursor === undefined || value.ownerId !== undefined),
  z.strictObject({
    action: z.literal("create"),
    ...owner,
    provider: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("existing"), provider: text }),
      z.strictObject({
        kind: z.literal("custom"),
        wire,
        baseUrl: z.string().min(1).max(2048),
        auth,
      }),
    ]),
  }),
  z.strictObject({
    action: z.literal("credential"),
    ...write,
    credential: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("provided"),
        secret: z
          .string()
          .min(1)
          .max(16_384)
          .regex(/^[^\u0000-\u001f\u007f]+$/u),
      }),
      z.strictObject({ kind: z.literal("configured") }),
      z.strictObject({ kind: z.literal("none") }),
    ]),
  }),
  z.strictObject({ action: z.literal("discover"), ...write }),
  z.strictObject({ action: z.literal("models"), ...owner, discoveryOperationId: id, ...page }),
  z.strictObject({ action: z.literal("test"), ...write, model: modelInput, vision: z.boolean() }),
  z.strictObject({
    action: z.literal("commit"),
    ...write,
    alias: text,
    makeDefault: z.boolean(),
    storage: z.enum(["auth-file", "keyring"]).optional(),
  }),
  z.strictObject({ action: z.literal("query"), ...owner, operationId: id.optional() }),
  z.strictObject({ action: z.literal("cancel"), ...write, targetOperationId: id }),
]);
export const modelSetupProviderSchema = z.strictObject({
  provider: text,
  wire,
  baseUrl: z.string().min(1).max(2048),
  auth,
  source: z.enum(["builtin", "configured"]),
  credential: z.enum(["available", "missing", "none"]),
});
export const modelSetupTargetSchema = z.strictObject({
  provider: text,
  wire,
  baseUrl: z.string().min(1).max(2048),
  auth,
  source: z.enum(["builtin", "configured", "custom"]),
  configSource: z.string().min(1).max(8192),
});
export const modelSetupModelSchema = modelInput.extend({
  contextWindow: z.int().min(1024),
  vision: z.boolean(),
});
export const modelSetupOperationSchema = z.strictObject({
  operationId: id,
  action: z.enum(["credential", "discover", "test", "commit", "cancel"]),
  status: z.enum(["running", "completed", "failed", "closing", "unknown", "cancelled"]),
  settled: z.boolean(),
});
export const modelSetupCheckSchema = z.strictObject({
  check: z.enum(["plain", "streaming", "tool_use", "json_mode", "vision"]),
  status: z.enum(["pass", "fail", "timeout"]),
  latencyMs: z.number().finite().min(0),
  failureCode: z
    .enum(["AUTH", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "QUOTA", "INVALID"])
    .optional(),
});
export const modelSetupCommitSchema = z.strictObject({
  commitId: id,
  status: z.enum(["committed", "failed", "unknown"]),
  configPublished: z.union([z.boolean(), z.literal("unknown")]),
  orphanCredential: z.union([z.boolean(), z.literal("unknown")]),
});
export const modelSetupSnapshotSchema = z.strictObject({
  ...owner,
  revision,
  target: modelSetupTargetSchema,
  credential: z.enum(["missing", "provided", "configured", "none"]),
  model: modelSetupModelSchema.nullable(),
  status: z.enum([
    "ready",
    "running",
    "tested",
    "failed",
    "closing",
    "unknown",
    "committed",
    "cancelled",
  ]),
  operation: modelSetupOperationSchema.nullable(),
  checks: z.array(modelSetupCheckSchema).max(5),
  canCommit: z.boolean(),
  commit: modelSetupCommitSchema.nullable(),
  error: z.strictObject({ code: modelSetupErrorCodeSchema }).nullable(),
});
export const modelSetupProvidersResponseSchema = z.strictObject({
  action: z.literal("providers"),
  ownerId: id,
  configSource: z.string().min(1).max(8192),
  providers: z.array(modelSetupProviderSchema).max(50),
  revision: pageRevision,
  nextCursor: cursor.nullable(),
  total: z.int().min(0).max(16_384),
});
export const modelSetupModelsResponseSchema = z.strictObject({
  action: z.literal("models"),
  ...owner,
  discoveryOperationId: id,
  models: z.array(text).max(50),
  revision: pageRevision,
  nextCursor: cursor.nullable(),
  total: z.int().min(0).max(4096),
});
export const modelSetupSnapshotResponseSchema = z.strictObject({
  action: z.enum(["create", "credential", "discover", "test", "commit", "query", "cancel"]),
  snapshot: modelSetupSnapshotSchema,
});
export const modelSetupResponseSchema = z.union([
  modelSetupProvidersResponseSchema,
  modelSetupModelsResponseSchema,
  modelSetupSnapshotResponseSchema,
]);

export type ModelSetupParams = z.infer<typeof modelSetupParamsSchema>;
export type ModelSetupResponse = z.infer<typeof modelSetupResponseSchema>;
export type ModelSetupProvider = z.infer<typeof modelSetupProviderSchema>;
export type ModelSetupTarget = z.infer<typeof modelSetupTargetSchema>;
export type ModelSetupModel = z.infer<typeof modelSetupModelSchema>;
export type ModelSetupOperation = z.infer<typeof modelSetupOperationSchema>;
export type ModelSetupCheck = z.infer<typeof modelSetupCheckSchema>;
export type ModelSetupCommit = z.infer<typeof modelSetupCommitSchema>;
export type ModelSetupSnapshot = z.infer<typeof modelSetupSnapshotSchema>;
export type ModelSetupErrorCode = z.infer<typeof modelSetupErrorCodeSchema>;
export type ModelSetupProvidersResponse = z.infer<typeof modelSetupProvidersResponseSchema>;
export type ModelSetupModelsResponse = z.infer<typeof modelSetupModelsResponseSchema>;
export type ModelSetupSnapshotResponse = z.infer<typeof modelSetupSnapshotResponseSchema>;

export const modelSetupProtocolSchemas = {
  modelSetupParams: modelSetupParamsSchema,
  modelSetupResponse: modelSetupResponseSchema,
};
