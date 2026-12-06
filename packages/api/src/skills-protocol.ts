import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const configVersion = z.string().regex(/^\d{1,16}$/);
const scope = z.enum(["project", "user", "builtin"]);
const location = z.string().min(1).max(8192);
const decimal = z
  .string()
  .max(128)
  .regex(/^-?\d+$/);
const name = z.string().min(1).max(64);
const workspaceRoot = z
  .string()
  .min(1)
  .max(4096)
  .describe("Absolute project root; host also enforces 4096 UTF-8 bytes.");

/** Existing payloads remain exact for protocol 0.1–0.6. */
export const skillsListParamsSchema = z.strictObject({ workspaceRoot: z.string().min(1) });
export const skillsListResponseSchema = z.strictObject({
  skills: z.array(
    z.strictObject({
      name: z.string().min(1),
      scope,
      description: z.string(),
      enabled: z.boolean(),
    }),
  ),
});
export const skillsToggleParamsSchema = z.strictObject({
  name: z.string().min(1),
  enabled: z.boolean(),
});
export const skillsToggleResponseSchema = z.strictObject({ ok: z.boolean() });

export const skillCatalogRecordSchema = z.strictObject({
  kind: z.literal("skill"),
  recordId: digest,
  name,
  scope,
  description: z.string().min(1).max(2048),
  shortDescription: z.string().max(2048).optional(),
  license: z.string().max(16384).optional(),
  compatibility: z.string().max(1000).optional(),
  metadata: z.record(z.string().max(128), z.string().max(2048)).optional(),
  allowedTools: z.string().max(16384).optional(),
  allowImplicit: z.boolean(),
  sourcePath: location,
  resourceRoot: location.optional(),
  sourceVersion: z
    .strictObject({
      dev: decimal,
      ino: decimal,
      size: decimal,
      mtimeNs: decimal,
      ctimeNs: decimal,
      bytes: z
        .number()
        .int()
        .min(0)
        .max(256 * 1024),
      digest,
    })
    .optional(),
  status: z.enum(["active", "disabled", "overridden", "unconfirmed"]),
  enabled: z.boolean(),
  configuredDisabled: z.boolean(),
  runtimeOverride: z.boolean().optional(),
});
const diagnostic = z.strictObject({
  kind: z.literal("diagnostic"),
  scope,
  phase: z.enum(["enumerate", "metadata", "coverage"]),
  code: z.string().min(1).max(128),
  path: location,
  name: z.string().max(1024).optional(),
});
export const skillsCatalogParamsSchema = z.strictObject({
  workspaceRoot,
  cursor: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export const skillsCatalogResponseSchema = z.strictObject({
  version: digest,
  configVersion,
  globalEnabled: z.boolean(),
  complete: z.boolean(),
  namespaces: z.array(z.strictObject({ scope, enumerated: z.boolean() })).max(3),
  data: z.array(z.discriminatedUnion("kind", [skillCatalogRecordSchema, diagnostic])).max(50),
  nextCursor: z.string().min(1).max(128).optional(),
});
export const skillsSetParamsSchema = z.strictObject({
  workspaceRoot,
  name,
  recordId: digest,
  enabled: z.boolean(),
  version: digest,
});
export const skillsSetResponseSchema = z.strictObject({ ok: z.literal(true), configVersion });

export type SkillCatalogRecord = z.infer<typeof skillCatalogRecordSchema>;
export type SkillCatalogItem = z.infer<typeof skillsCatalogResponseSchema>["data"][number];
export type SkillsCatalogParams = z.input<typeof skillsCatalogParamsSchema>;
export type SkillsCatalogResponse = z.infer<typeof skillsCatalogResponseSchema>;
export type SkillsSetParams = z.infer<typeof skillsSetParamsSchema>;
export type SkillsSetResponse = z.infer<typeof skillsSetResponseSchema>;

export const skillProtocolSchemas = {
  skillsCatalogParams: skillsCatalogParamsSchema,
  skillsCatalogResponse: skillsCatalogResponseSchema,
  skillsSetParams: skillsSetParamsSchema,
  skillsSetResponse: skillsSetResponseSchema,
};
