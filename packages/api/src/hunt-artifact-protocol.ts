import { z } from "zod";

export const HUNT_ARTIFACT_METHODS = ["task/artifactList", "task/artifactRead"] as const;
export const HUNT_ARTIFACT_ROW_BYTES = 16 * 1024;
const utf8 = new TextEncoder();
const id = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const integer = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));
const cursor = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/u);
const stat = z
  .string()
  .max(128)
  .regex(/^-?[0-9]+$/u);
const version = z.strictObject({
  dev: stat,
  ino: stat,
  mode: stat,
  uid: stat,
  nlink: stat,
  size: stat,
  mtimeNs: stat,
  ctimeNs: stat,
});
const file = z.strictObject({ path, version, bytes: integer, sha256: hash });
const row = z
  .strictObject({
    id: hash,
    category: z.enum(["artifacts", "worktrees"]),
    kind: z.enum(["directory", "file", "other"]),
    status: z.enum(["retained", "needs-review"]),
    phase: z.string().max(256),
    headerPresent: z.boolean(),
    pathVersion: version,
    manifest: z
      .strictObject({
        version,
        bytes: integer,
        sha256: hash,
        records: integer,
        incompleteTail: z.boolean(),
      })
      .exactOptional(),
    binding: z.strictObject({
      bound: z.boolean(),
      origin: z
        .strictObject({
          taskId: id,
          rootTaskId: id,
          parentTaskId: id.nullable(),
          agentId: id,
          generation: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
          artifactId: z.uuid(),
        })
        .exactOptional(),
      evidencePosition: z.strictObject({ journalSeq: integer, factIndex: integer }).exactOptional(),
      closeConfirmed: z.boolean(),
      manifestConfirmed: z.boolean(),
    }),
    candidate: z
      .strictObject({
        status: z.enum(["clean", "conflicted", "failed"]),
        complete: z.boolean(),
        conflicts: integer,
        graph: z.strictObject({ bytes: integer, sha256: hash, mode: z.string().min(1).max(32) }),
      })
      .exactOptional(),
    versions: z.strictObject({
      baselineSHA256: hash.exactOptional(),
      candidateSHA256: hash.exactOptional(),
      planSHA256: hash.exactOptional(),
      checkPlanSHA256: hash.exactOptional(),
      sha256: hash.exactOptional(),
      baseSHA256: hash.exactOptional(),
      oursSHA256: hash.exactOptional(),
      theirsSHA256: hash.exactOptional(),
    }),
    publications: z.strictObject({
      count: integer,
      unknown: integer,
      resourcesUnclosed: integer,
      confirmedOperations: integer,
      pendingOperations: integer,
    }),
    reasonCount: integer,
    evidence: z.strictObject({ method: z.literal("task/evidence"), taskId: id }).nullable(),
    resourceObservation: z.enum(["original-owner-close-evidence", "unknown"]),
    raw: z.strictObject({ method: z.literal("task/artifactRead"), entryId: hash }),
  })
  .refine(
    (value) =>
      utf8.encode(JSON.stringify(value)).length <= HUNT_ARTIFACT_ROW_BYTES &&
      value.raw.entryId === value.id,
  );

export const taskArtifactListParamsSchema = z.strictObject({
  taskId: z.uuid().exactOptional(),
  cursor: cursor.exactOptional(),
  limit: z.int().min(1).max(32).exactOptional(),
});
export const taskArtifactReadParamsSchema = z.strictObject({
  entryId: hash,
  cursor: cursor.exactOptional(),
  limit: z.int().min(1).max(2).exactOptional(),
});
export const taskArtifactListResponseSchema = z
  .strictObject({
    source: z.literal("retained-hunt-artifact-inventory"),
    version: z.literal(1),
    metadata: z.literal("bounded-inventory-projection"),
    namespaceSHA256: hash,
    prefix: z.strictObject({
      source: z.literal("task-store-journal"),
      version: z.literal(1),
      throughSeq: integer,
      fingerprint: hash,
    }),
    data: z.array(row).max(32),
    nextCursor: cursor.exactOptional(),
    complete: z.boolean(),
  })
  .refine((value) => value.complete === (value.nextCursor === undefined));
const chunk = z
  .strictObject({
    offset: integer,
    bytes: z.int().min(1).max(8192),
    base64: z
      .string()
      .max(10924)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
  })
  .refine(
    (value) =>
      value.bytes ===
      (value.base64.length / 4) * 3 -
        (value.base64.endsWith("==") ? 2 : value.base64.endsWith("=") ? 1 : 0),
  );
export const taskArtifactReadResponseSchema = z
  .strictObject({
    source: z.literal("original-retained-manifest-bytes"),
    version: z.literal(1),
    entryId: hash,
    path,
    manifest: file,
    chunks: z.array(chunk).max(2),
    nextCursor: cursor.exactOptional(),
    complete: z.boolean(),
  })
  .refine((value) => {
    if (value.complete !== (value.nextCursor === undefined) || value.path !== value.manifest.path)
      return false;
    for (const [index, current] of value.chunks.entries()) {
      if (current.offset + current.bytes > value.manifest.bytes) return false;
      const previous = value.chunks[index - 1];
      if (previous !== undefined && previous.offset + previous.bytes !== current.offset)
        return false;
    }
    const last = value.chunks.at(-1);
    return last === undefined
      ? value.complete
      : value.complete === (last.offset + last.bytes === value.manifest.bytes);
  });

export type TaskArtifactListParams = z.infer<typeof taskArtifactListParamsSchema>;
export type TaskArtifactListResponse = z.infer<typeof taskArtifactListResponseSchema>;
export type TaskArtifactReadParams = z.infer<typeof taskArtifactReadParamsSchema>;
export type TaskArtifactReadResponse = z.infer<typeof taskArtifactReadResponseSchema>;
export const huntArtifactProtocolSchemas = {
  taskArtifactListParams: taskArtifactListParamsSchema,
  taskArtifactListResponse: taskArtifactListResponseSchema,
  taskArtifactReadParams: taskArtifactReadParamsSchema,
  taskArtifactReadResponse: taskArtifactReadResponseSchema,
};
