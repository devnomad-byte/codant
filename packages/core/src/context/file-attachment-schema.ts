import { z } from "zod";

export const SESSION_FILE_COUNT = 8;
export const SESSION_FILE_PATH_BYTES = 4 * 1024;
export const SESSION_FILE_PATH_TOTAL_BYTES = 32 * 1024;
export const SESSION_FILE_PREFIX_BYTES = 24 * 1024;
export const SESSION_FILE_READ_BYTES = SESSION_FILE_PREFIX_BYTES + 3;
export const SESSION_FILE_TOTAL_READ_BYTES = 96 * 1024;

function validUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function boundedText(limit: number, nonempty = false) {
  return z
    .string()
    .min(nonempty ? 1 : 0)
    .max(limit)
    .refine(
      (value) =>
        value.length <= limit &&
        validUnicode(value) &&
        !value.includes("\0") &&
        new TextEncoder().encode(value).byteLength <= limit,
      "文本须为合法Unicode、无NUL且在实际UTF-8字节预算内",
    );
}

export const sessionFileReferenceSchema = z
  .strictObject({
    path: boundedText(SESSION_FILE_PATH_BYTES, true),
  })
  .readonly();

/** Explicit order and literal paths are retained; this does not grant read authority. */
export const sessionFileReferencesSchema = z
  .array(sessionFileReferenceSchema)
  .max(SESSION_FILE_COUNT)
  .superRefine((files, ctx) => {
    if (files.length > SESSION_FILE_COUNT) return;
    let bytes = 0;
    for (const file of files) {
      if (file.path.length > SESSION_FILE_PATH_BYTES) return;
      bytes += new TextEncoder().encode(file.path).byteLength;
    }
    if (bytes > SESSION_FILE_PATH_TOTAL_BYTES)
      ctx.addIssue({ code: "custom", message: "文件路径合计超过32KiB UTF-8" });
  })
  .readonly();

export const sessionInitOperationSchema = z
  .strictObject({
    kind: z.literal("init"),
  })
  .readonly();

const id = boundedText(256, true);
const submissionId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const unsigned = z
  .string()
  .max(128)
  .regex(/^(?:0|[1-9]\d*)$/u);
const signed = z
  .string()
  .max(128)
  .regex(/^(?:0|-?[1-9]\d*)$/u);

/** Decimal strings preserve actual stat bigint values across JSON serialization. */
export const attachmentFileVersionSchema = z
  .strictObject({
    dev: unsigned,
    ino: unsigned,
    size: unsigned,
    mtimeNs: signed,
    ctimeNs: signed,
    bytes: count.max(SESSION_FILE_READ_BYTES),
    digest: hash,
  })
  .readonly();

const source = z
  .strictObject({
    workspaceRoot: boundedText(32 * 1024, true),
    logicalPath: boundedText(32 * 1024, true),
    realPath: boundedText(32 * 1024, true),
    version: attachmentFileVersionSchema,
  })
  .readonly();
const rangeFields = {
  startByte: z.literal(0),
  sha256: hash.describe("SHA-256 of this exact byte range, not an unobserved whole file"),
};
const readRange = z
  .strictObject({
    ...rangeFields,
    endByte: count.max(SESSION_FILE_READ_BYTES),
  })
  .readonly();
const prefixRange = z
  .strictObject({
    ...rangeFields,
    endByte: count.max(SESSION_FILE_PREFIX_BYTES),
    complete: z.boolean(),
  })
  .readonly();
const projectionRange = z
  .strictObject({
    ...rangeFields,
    endByte: count.max(SESSION_FILE_PREFIX_BYTES),
  })
  .readonly();
const identity = {
  kind: z.literal("file-attachment"),
  version: z.literal(1),
  recordId: id,
  userRecordId: id,
  sessionId: id,
  taskId: id,
  rootTaskId: id,
  submissionId,
  requestedPath: boundedText(SESSION_FILE_PATH_BYTES, true),
};

/** Host evidence only: client refs cannot supply paths, versions, ranges or saved text. */
export const fileAttachmentFactSchema = z
  .discriminatedUnion("status", [
    z.strictObject({
      ...identity,
      status: z.enum(["included", "truncated"]),
      source,
      read: readRange,
      prefix: prefixRange,
      projection: projectionRange,
      text: boundedText(SESSION_FILE_PREFIX_BYTES),
      reason: boundedText(4 * 1024, true).optional(),
    }),
    z.strictObject({
      ...identity,
      status: z.enum(["omitted", "failed"]),
      source: source.optional(),
      read: readRange.optional(),
      text: z.literal(""),
      reason: boundedText(4 * 1024, true),
    }),
  ])
  .superRefine((fact, ctx) => {
    const issue = (message: string): void => ctx.addIssue({ code: "custom", message });
    if (fact.recordId === fact.userRecordId) issue("附件记录不能冒充原用户记录");
    if (fact.read !== undefined) {
      if (fact.source === undefined) issue("读取范围需要已知来源版本");
      else if (
        fact.source.version.bytes !== fact.read.endByte ||
        fact.source.version.digest !== fact.read.sha256
      )
        issue("来源FileVersion与实际读取范围不符");
    }
    if (!("prefix" in fact)) return;
    if (
      fact.text.length > SESSION_FILE_PREFIX_BYTES ||
      !/^(?:0|[1-9]\d*)$/u.test(fact.source.version.size)
    )
      return;
    if (
      fact.source.version.size.length > 128 ||
      ![fact.read.endByte, fact.prefix.endByte, fact.projection.endByte].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      )
    )
      return;
    const size = BigInt(fact.source.version.size);
    if (
      fact.projection.endByte > fact.prefix.endByte ||
      fact.prefix.endByte > fact.read.endByte ||
      BigInt(fact.read.endByte) > size
    )
      issue("附件读取、prefix及投影范围不一致");
    if (fact.prefix.complete !== (BigInt(fact.prefix.endByte) === size))
      issue("prefix完整性与原文件大小不符");
    if (new TextEncoder().encode(fact.text).byteLength !== fact.projection.endByte)
      issue("实际保存文本与投影UTF-8范围不符");
    if (fact.read.endByte === fact.prefix.endByte && fact.read.sha256 !== fact.prefix.sha256)
      issue("同一读取与prefix范围的digest不符");
    if (
      fact.prefix.endByte === fact.projection.endByte &&
      fact.prefix.sha256 !== fact.projection.sha256
    )
      issue("同一prefix与投影范围的digest不符");
    if (
      (fact.status === "included") !== (BigInt(fact.projection.endByte) === size) ||
      (fact.status === "truncated" && fact.reason === undefined)
    )
      issue("完整/截断状态与投影范围或原因不符");
  })
  .readonly();

export type SessionFileReference = z.infer<typeof sessionFileReferenceSchema>;
export type SessionInitOperation = z.infer<typeof sessionInitOperationSchema>;
export type AttachmentFileVersion = z.infer<typeof attachmentFileVersionSchema>;
export type FileAttachmentFact = z.infer<typeof fileAttachmentFactSchema>;
