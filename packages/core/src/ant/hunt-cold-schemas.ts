import { isAbsolute } from "node:path";
import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const decimal = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/u)
  .max(32);
const absolute = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value) && !value.includes("\0"));
const base64 = z
  .string()
  .max(8192)
  .refine(
    (value) =>
      Buffer.from(value, "base64").toString("base64") === value &&
      !Buffer.from(value, "base64").includes(0),
  );
export const coldRelativePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      Buffer.byteLength(value) <= 4096 &&
      Buffer.from(value).toString("utf8") === value &&
      (value === "." ||
        value
          .split("/")
          .every((part) => part !== "" && part !== "." && part !== ".." && !/[\\\0]/u.test(part))),
  );
export const coldSnapshotEntrySchema = z
  .strictObject({
    kind: z.literal("snapshot-entry"),
    path: coldRelativePath,
    pathBytes: z.string().max(8192),
    type: z.enum(["file", "directory", "symlink"]),
    mode: decimal,
    version: z.strictObject({
      dev: decimal,
      ino: decimal,
      size: decimal,
      mtimeNs: z
        .string()
        .regex(/^-?[0-9]+$/u)
        .max(32),
      ctimeNs: z
        .string()
        .regex(/^-?[0-9]+$/u)
        .max(32),
    }),
    payload: z
      .strictObject({
        path: absolute,
        bytes: z
          .int()
          .min(0)
          .max(32 * 1024 * 1024),
        sha256,
      })
      .optional(),
    targetBytes: base64.optional(),
    resourcesClosed: z.literal(true),
  })
  .refine(
    (entry) =>
      Buffer.from(entry.pathBytes, "base64").equals(Buffer.from(entry.path)) &&
      Buffer.from(entry.pathBytes, "base64").toString("base64") === entry.pathBytes &&
      (entry.type === "file"
        ? entry.payload !== undefined && entry.targetBytes === undefined
        : entry.type === "symlink"
          ? entry.payload === undefined && entry.targetBytes !== undefined
          : entry.payload === undefined && entry.targetBytes === undefined),
  );
export const coldTreeEntrySchema = z.strictObject({
  path: coldRelativePath,
  type: z.enum(["file", "directory", "symlink"]),
  mode: decimal,
  bytes: z
    .int()
    .min(0)
    .max(32 * 1024 * 1024),
  sha256: sha256.nullable(),
  comparisonSHA256: sha256.nullable(),
  targetBytes: base64.nullable(),
  comparisonTargetBytes: base64.nullable(),
  repositoryPath: z.string().max(4096).nullable(),
  gitMode: z.enum(["100644", "100755", "120000"]).nullable(),
});
export const coldAnnotatedEntrySchema = coldTreeEntrySchema.extend({
  original: coldSnapshotEntrySchema,
});
export const coldGraphNodeSchema = coldTreeEntrySchema
  .omit({ comparisonTargetBytes: true, repositoryPath: true, gitMode: true })
  .extend({
    kind: z.literal("node"),
    materializedTargetBytes: base64.optional(),
    materializedLinkType: z.enum(["dir", "file"]).optional(),
    repositoryPath: z.string().max(4096).nullable().optional(),
    gitMode: z.enum(["100644", "100755", "120000"]).nullable().optional(),
  });
export const coldExclusionSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  reason: z.string().min(1).max(4096),
});
export const coldSnapshotPolicySchema = z.object({
  kind: z.literal("snapshot-policy"),
  sourceRoot: absolute,
  payloadRoot: absolute,
});
export const coldSnapshotCompleteSchema = z.object({
  kind: z.literal("snapshot-complete"),
  entries: z.int().min(1).max(100000),
  bytes: z
    .int()
    .min(0)
    .max(2 * 1024 ** 3),
  sha256,
  directoryVersionsConfirmed: z.literal(true),
  baselineComplete: z.literal(true),
  isolated: z.literal(false),
});
export const coldExecutionPolicySchema = z.object({
  kind: z.literal("execution-policy"),
  sourceRoot: absolute,
  executionRoot: absolute,
  worktreeRoot: absolute,
  baselineSHA256: sha256,
  mode: z.enum(["git", "fs"]),
});
export const coldExecutionEntrySchema = z.object({
  kind: z.literal("execution-entry"),
  sourcePath: coldRelativePath,
  path: absolute,
  type: z.enum(["file", "directory", "symlink"]),
  sourceMode: decimal,
  gitMode: z.enum(["100644", "100755", "120000"]).optional(),
  originalLinkSHA256: sha256.optional(),
  materializedLinkSHA256: sha256.optional(),
  resourcesClosed: z.literal(true),
});
export const coldCandidateSchema = z.object({
  kind: z.literal("candidate-complete"),
  artifactId: z.uuid(),
  baseSHA256: sha256,
  oursSHA256: sha256,
  theirsSHA256: sha256,
  sha256,
  candidateRoot: absolute,
  mode: z.enum(["git", "fs"]),
  status: z.literal("clean"),
  complete: z.literal(true),
  conflicts: z.literal(0),
  graph: z.object({
    path: absolute,
    bytes: z
      .int()
      .min(0)
      .max(2 * 1024 ** 3),
    sha256,
  }),
  originalIndexWritten: z.literal(false),
});
export const coldAuditPolicySchema = z.strictObject({
  kind: z.literal("retained-tree-policy"),
  version: z.literal(1),
  stage: z.literal("baseline"),
  sourceRoot: absolute,
  treeSHA256: sha256,
  entries: z.int().min(1).max(100000),
  exclusions: z.int().min(0).max(100000),
});
export const coldAuditCompleteSchema = z.strictObject({
  kind: z.literal("retained-tree-complete"),
  version: z.literal(1),
  stage: z.literal("baseline"),
  treeSHA256: sha256,
  entries: z.int().min(1).max(100000),
  exclusions: z.int().min(0).max(100000),
  rawDescriptionSHA256: sha256,
});
export const coldAuditEntrySchema = z.strictObject({
  kind: z.literal("retained-tree-entry"),
  version: z.literal(1),
  stage: z.literal("baseline"),
  ordinal: z.int().min(0).max(99999),
  entryJSON: z.string().max(65536),
});
export const coldAuditExclusionSchema = z.strictObject({
  kind: z.literal("retained-tree-exclusion"),
  version: z.literal(1),
  stage: z.literal("baseline"),
  ordinal: z.int().min(0).max(99999),
  exclusionJSON: z.string().max(65536),
});
