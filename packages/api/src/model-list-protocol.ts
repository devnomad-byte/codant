import { z } from "zod";

/** Original strict item kept for every legacy request, including explicit false. */
export const modelListLegacyParamsSchema = z.strictObject({});
export const modelListParamsSchema = z.strictObject({
  includeCredentialStatus: z.boolean().optional(),
});
export const modelListItemSchema = z.strictObject({
  alias: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  wire: z.string(),
  baseUrl: z.string(),
  credential: z.enum(["env", "auth-file", "missing", "none"]),
  envNames: z.array(z.string()),
  contextWindow: z.number().int(),
  capabilities: z.array(z.string()),
  isDefault: z.boolean(),
});
export const modelListResponseSchema = z.strictObject({
  models: z.array(modelListItemSchema),
});
export const credentialStatusSchema = z.strictObject({
  source: z.enum(["env", "auth-file", "keyring", "missing", "none"]),
  verification: z.literal("configured-unverified"),
});
export const modelContextBudgetSchema = z.strictObject({
  source: z.enum(["configured", "conservative-local", "legacy-default"]),
  serviceVerified: z.literal(false),
});
export const modelListDetailedItemSchema = modelListItemSchema.extend({
  credentialStatus: credentialStatusSchema.optional(),
  modelOrigin: z.enum(["discovered", "manual", "unrecorded"]).optional(),
  contextBudget: modelContextBudgetSchema.optional(),
  endpointClass: z.enum(["loopback", "remote"]).optional(),
  inferenceLocation: z.literal("unknown").optional(),
});
export const modelListDetailedResponseSchema = z.strictObject({
  models: z.array(modelListDetailedItemSchema),
});
export type ModelListItem = z.infer<typeof modelListDetailedItemSchema>;
export type ModelListResponse = z.infer<typeof modelListDetailedResponseSchema>;

const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const cursor = z
  .string()
  .max(71)
  .regex(/^[a-f0-9]{64}:[1-9][0-9]{0,4}$/u);
export const modelListPageParamsSchema = z.strictObject({
  includeCredentialStatus: z.literal(true),
  paginate: z.literal(true),
  cursor: cursor.optional(),
  limit: z.number().int().min(1).max(128).optional(),
});
export const modelListPageResponseSchema = z.strictObject({
  models: z.array(modelListDetailedItemSchema).max(128),
  revision,
  nextCursor: cursor.nullable(),
  total: z.number().int().min(0).max(16_384),
});
export type ModelListPageParams = z.infer<typeof modelListPageParamsSchema>;
export type ModelListPageResponse = z.infer<typeof modelListPageResponseSchema>;

export type ModelListSource = Omit<ModelListItem, "envNames" | "capabilities"> & {
  readonly envNames: readonly string[];
  readonly capabilities: readonly string[];
};

/** Explicit projection prevents new optional metadata leaking to strict old clients. */
export function projectModelList(
  models: readonly ModelListSource[],
  includeCredentialStatus: boolean,
): ModelListResponse {
  if (includeCredentialStatus) return modelListDetailedResponseSchema.parse({ models });
  return modelListResponseSchema.parse({
    models: models.map((model) => ({
      alias: model.alias,
      provider: model.provider,
      model: model.model,
      wire: model.wire,
      baseUrl: model.baseUrl,
      credential: model.credential,
      envNames: model.envNames,
      contextWindow: model.contextWindow,
      capabilities: model.capabilities,
      isDefault: model.isDefault,
    })),
  });
}
