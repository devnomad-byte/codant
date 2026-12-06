import { z } from "zod";
import { sessionFileReferenceSchema } from "./file-attachment-schema.js";

export const WORKSPACE_DIFF_PAGE_BYTES = 32 * 1024;
export const WORKSPACE_DIFF_CHUNK_BYTES = 12 * 1024;
export const WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE =
  "Git 外部忽略文件未获读取授权。需要使用时，在用户 config.toml 的 [git] 节将文件绝对路径加入 metadata_read_files，再重启后台。";
const id = z.string().min(1).max(256);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const path = sessionFileReferenceSchema.unwrap().shape.path;
export const workspaceDiffReasonSchema = z.enum([
  "inventory",
  "capture-budget",
  "git-budget",
  "source-unavailable",
  "source-excluded",
  "source-changed",
  "unsupported",
  "opaque-repository",
  "not-compared",
]);
export const workspaceDiffParamsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("open"), path: path.optional() }).readonly(),
  z
    .strictObject({
      kind: z.literal("page"),
      queryId: z.uuid(),
      version: z.uuid(),
      cursor: z.uuid(),
    })
    .readonly(),
  z.strictObject({ kind: z.literal("close"), queryId: z.uuid() }).readonly(),
]);
const decimal = z
  .string()
  .max(128)
  .regex(/^(?:0|-?[1-9][0-9]*)$/u);
const version = z
  .strictObject({
    dev: decimal,
    ino: decimal,
    size: decimal,
    mtimeNs: decimal,
    ctimeNs: decimal,
    mode: decimal,
    uid: decimal,
    nlink: decimal,
  })
  .readonly();
const hintSource = z
  .strictObject({
    kind: z.enum(["configuration", "attributes"]),
    origin: z
      .string()
      .min(1)
      .max(32 * 1024),
    state: z.enum(["captured", "absent", "excluded", "unsupported", "unavailable"]),
    row: count.optional(),
    key: z.string().min(1).max(4096).optional(),
    encoding: z.enum(["utf8", "base64"]).optional(),
    body: z
      .string()
      .max(192 * 1024)
      .optional(),
    bytes: count.max(128 * 1024).optional(),
    sha256: hash.optional(),
    oid: oid.optional(),
    version: version.optional(),
    reason: z.string().min(1).max(4096).optional(),
  })
  .readonly();
/** Inert declarations are hints, never effective Git conversion or clean/dirty evidence. */
export const workspaceDiffConversionHintsSchema = z
  .strictObject({
    kind: z.literal("not-compared"),
    conversionExecuted: z.literal(false),
    matchingEvaluated: z.literal(false),
    complete: z.boolean(),
    sources: z.array(hintSource).max(1024).readonly(),
    unresolved: z.array(z.string().min(1).max(4096)).max(16).readonly(),
  })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 192 * 1024,
    "原转换来源提示超过192KiB；其余来源未比较",
  )
  .readonly();
export type WorkspaceDiffConversionHints = z.infer<typeof workspaceDiffConversionHintsSchema>;

const side = z
  .strictObject({
    kind: z.enum(["absent", "blob", "file", "symlink", "gitlink", "unsupported"]),
    mode: z.enum(["100644", "100755", "120000", "160000"]).optional(),
    oid: oid.optional(),
    bytes: count.max(8 * 1024 * 1024).optional(),
    sha256: hash.optional(),
    version: version.optional(),
    linkOutside: z.boolean().optional(),
  })
  .readonly();
const output = z
  .strictObject({
    encoding: z.enum(["utf8", "base64"]),
    bytes: count.max(4 * 1024 * 1024),
    sha256: hash,
  })
  .readonly();
/** Metadata is separate from lossless byte output fragments; no path substitutions in patches. */
export const workspaceDiffFileMetadataSchema = z
  .strictObject({
    path,
    repositoryPath: path,
    view: z.enum(["staged", "worktree", "untracked"]),
    stage: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    conflicted: z.boolean(),
    flags: z
      .strictObject({
        skipWorktree: z.boolean(),
        assumeUnchanged: z.boolean(),
        intentToAdd: z.boolean(),
        sparseInherited: z.boolean(),
      })
      .readonly(),
    from: side,
    to: side,
    complete: z.boolean(),
    status: z.enum([
      "equal",
      "changed",
      "added",
      "deleted",
      "mode-changed",
      "conflict",
      "intent-to-add",
      "sparse-absent",
      "opaque",
      "partial",
    ]),
    reason: workspaceDiffReasonSchema.optional(),
    equalityProof: z.enum(["original-oid", "captured-sha256"]).optional(),
    metadataOnly: z.boolean().optional(),
    comparison: z
      .strictObject({
        kind: z.literal("raw-bytes"),
        equal: z.boolean(),
        patch: output,
        stderr: output,
      })
      .readonly()
      .optional(),
  })
  .readonly();
const root = z
  .string()
  .min(1)
  .max(32 * 1024)
  .refine(
    (value) =>
      !value.includes("\0") &&
      new TextEncoder().encode(value).byteLength <= 32 * 1024 &&
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        new TextEncoder().encode(value),
      ) === value,
    "原Session根必须为有界、无NUL的合法Unicode",
  );
export const workspaceDiffScopeSchema = z
  .strictObject({ workspaceRoot: root, path: path.optional() })
  .readonly();
const viewCount = z
  .strictObject({
    records: count.max(600_000),
    compared: count.max(600_000),
    equal: count.max(600_000),
    changed: count.max(600_000),
    partial: count.max(600_000),
  })
  .readonly();
export const workspaceDiffSummarySchema = z
  .strictObject({
    kind: z.literal("raw-bytes"),
    complete: z.boolean(),
    inventoryComplete: z.boolean(),
    sourceVersionsConfirmed: z.boolean(),
    conversionHints: z.literal("captured").optional(),
    head: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("commit"), oid }).readonly(),
      z.strictObject({ kind: z.literal("unborn") }).readonly(),
    ]),
    reasons: z.array(workspaceDiffReasonSchema).max(9).readonly(),
    counts: z
      .strictObject({
        paths: count.max(100_000),
        records: count.max(600_000),
        compared: count.max(600_000),
        equal: count.max(600_000),
        changed: count.max(600_000),
        partial: count.max(600_000),
      })
      .readonly(),
    views: z
      .strictObject({ staged: viewCount, worktree: viewCount, untracked: viewCount })
      .readonly(),
    provenance: z
      .strictObject({ stageGraphSHA256: hash, sourceRecordCount: count, sourceRecordSHA256: hash })
      .readonly(),
  })
  .readonly();
export const workspaceDiffChunkSchema = z
  .strictObject({
    kind: z.enum(["scope", "hints", "file", "patch", "stderr"]),
    record: count.max(600_000),
    offset: count.max(4 * 1024 * 1024),
    bytes: count.max(WORKSPACE_DIFF_CHUNK_BYTES).min(1),
    totalBytes: count.max(4 * 1024 * 1024),
    sha256: hash,
    body: z
      .string()
      .min(4)
      .max((WORKSPACE_DIFF_CHUNK_BYTES / 3) * 4)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
  })
  .superRefine((value, ctx) => {
    const actual =
      (value.body.length / 4) * 3 -
      (value.body.endsWith("==") ? 2 : value.body.endsWith("=") ? 1 : 0);
    if (
      actual !== value.bytes ||
      value.offset + value.bytes > value.totalBytes ||
      (value.kind === "file" && value.totalBytes > 64 * 1024) ||
      (value.kind === "scope" && value.totalBytes > 256 * 1024) ||
      (value.kind === "hints" && (value.record !== 0 || value.totalBytes > 192 * 1024))
    )
      ctx.addIssue({ code: "custom", message: "原差异字节分段长度、范围或记录预算无效" });
  })
  .readonly();
export const workspaceDiffPageSchema = z
  .strictObject({
    kind: z.literal("page"),
    sessionId: id,
    queryId: z.uuid(),
    version: z.uuid(),
    capturedAt: count,
    summary: workspaceDiffSummarySchema,
    chunks: z.array(workspaceDiffChunkSchema).max(64).readonly(),
    nextCursor: z.uuid().optional(),
  })
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= WORKSPACE_DIFF_PAGE_BYTES,
    "原差异输出页超过32KiB JSON预算",
  )
  .readonly();
export const workspaceDiffResponseSchema = z.union([
  workspaceDiffPageSchema,
  z.strictObject({ kind: z.literal("closed"), queryId: z.uuid() }).readonly(),
]);
export type WorkspaceDiffParams = z.infer<typeof workspaceDiffParamsSchema>;
export type WorkspaceDiffPage = z.infer<typeof workspaceDiffPageSchema>;
export type WorkspaceDiffResponse = z.infer<typeof workspaceDiffResponseSchema>;
export type WorkspaceDiffChunk = z.infer<typeof workspaceDiffChunkSchema>;
export type WorkspaceDiffFileMetadata = z.infer<typeof workspaceDiffFileMetadataSchema>;
export type WorkspaceDiffScope = z.infer<typeof workspaceDiffScopeSchema>;
export type WorkspaceDiffSummary = z.infer<typeof workspaceDiffSummarySchema>;
