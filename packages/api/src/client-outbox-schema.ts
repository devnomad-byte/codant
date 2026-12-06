import { createHash } from "node:crypto";
import { constrainPermissionMode } from "@codant/core/permission-mode";
import { z } from "zod";

import {
  INPUT_QUEUE_WORKING_BYTES,
  queuedInputBodySchema,
  queuedInputSnapshotSchema,
  queueUploadTargetSchema,
  sessionActivityIdentitySchema,
  sessionQueueMutationResponseSchema,
} from "./session-queue-protocol.js";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";
import type { SessionQueueClient } from "./session-queue-client.js";
import type { SqliteOutboxRecovery } from "./sqlite-outbox-contract.js";

export const clientOutboxOperationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const uuid = clientOutboxOperationIdSchema;
const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const revision = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const version = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Private local facts, not a daemon protocol or a transferable authorization. */
export const clientOutboxEnvelopeSchema = z
  .strictObject({
    version: z.literal(1),
    sessionId: id,
    instanceId: id,
    operationId: uuid,
    inputId: uuid,
    submissionId: uuid,
    revision,
    body: queuedInputBodySchema,
    mode: z.enum(["queue", "interrupt-send", "steer"]),
    target: sessionActivityIdentitySchema.optional(),
    edit: z.strictObject({ input: queuedInputSnapshotSchema, queueVersion: version }).optional(),
    workspaceRoot: z.string().min(1).max(4096).optional(),
    createdAt: version,
  })
  .superRefine((value, ctx) => {
    const invalid =
      value.body.permissionCeiling === undefined ||
      (value.mode === "queue") !== (value.target === undefined) ||
      (value.target !== undefined && value.target.sessionId !== value.sessionId) ||
      (value.edit === undefined && value.revision !== 1) ||
      (value.edit !== undefined &&
        (value.edit.input.sessionId !== value.sessionId ||
          value.edit.input.inputId !== value.inputId ||
          value.edit.input.revision + 1 !== value.revision ||
          value.edit.input.mode !== value.mode ||
          JSON.stringify(value.edit.input.target ?? null) !==
            JSON.stringify(value.target ?? null)));
    if (invalid) ctx.addIssue({ code: "custom", message: "原输入身份、修订或活动不一致。" });
  });

export type ClientOutboxEnvelope = z.infer<typeof clientOutboxEnvelopeSchema>;

const attemptedSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("attempted"),
  target: queueUploadTargetSchema,
  permissionCeiling: permissionCeilingSchema,
  contentSha256: digest,
  contentBytes: z.int().min(1).max(INPUT_QUEUE_WORKING_BYTES),
});
export const clientOutboxAttemptSchema = attemptedSchema;
const confirmedSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("confirmed"),
  receipt: sessionQueueMutationResponseSchema,
});
const refusedSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("refused"),
  reason: z.enum(["not_sent", "rejected"]),
});
export const clientOutboxFactSchema = z.discriminatedUnion("kind", [
  attemptedSchema,
  confirmedSchema,
  refusedSchema,
]);
export type ClientOutboxFact = z.infer<typeof clientOutboxFactSchema>;
export type ClientOutboxAttempt = z.infer<typeof attemptedSchema>;
export type ClientOutboxReceipt = z.infer<typeof sessionQueueMutationResponseSchema>;
export type ClientOutboxTarget = z.infer<typeof queueUploadTargetSchema>;

function json(value: unknown): string {
  return JSON.stringify(value);
}

export function attemptFor(
  original: ClientOutboxEnvelope,
  rawTarget: ClientOutboxTarget,
  rawBody: z.input<typeof queuedInputBodySchema>,
): ClientOutboxAttempt {
  const target = queueUploadTargetSchema.parse(rawTarget);
  const body = queuedInputBodySchema.parse(rawBody);
  const permissionCeiling = permissionCeilingSchema.parse(body.permissionCeiling);
  const originalCeiling = permissionCeilingSchema.parse(original.body.permissionCeiling);
  if (constrainPermissionMode(permissionCeiling, originalCeiling) !== permissionCeiling)
    throw new Error("待发权限不能超出原稿的权限上限。");
  const expected = queuedInputBodySchema.parse({ ...original.body, permissionCeiling });
  const bodyText = json(body);
  if (json(expected) !== bodyText) throw new Error("待发正文与本地原稿不一致；未记录发送。");
  const size = Buffer.byteLength(bodyText, "utf8");
  if (size < 1 || size > INPUT_QUEUE_WORKING_BYTES) throw new Error("待发正文超过本地保稿预算。");
  const actual = target.kind === "submit" ? target.command : target;
  if (
    actual.sessionId !== original.sessionId ||
    actual.inputId !== original.inputId ||
    actual.operationId !== original.operationId ||
    actual.submissionId !== original.submissionId ||
    (target.kind === "submit" &&
      (original.edit !== undefined ||
        target.command.revision !== original.revision ||
        target.command.mode !== original.mode ||
        json("target" in target.command ? target.command.target : null) !==
          json(original.target ?? null))) ||
    (target.kind === "edit" &&
      (original.edit === undefined ||
        target.expectedRevision !== original.edit.input.revision ||
        target.expectedQueueVersion !== original.edit.queueVersion))
  )
    throw new Error("待发操作与本地原稿身份不一致。");
  return attemptedSchema.parse({
    version: 1,
    kind: "attempted",
    target,
    permissionCeiling,
    contentSha256: createHash("sha256").update(bodyText, "utf8").digest("hex"),
    contentBytes: size,
  });
}

export function verifyOutboxReceipt(
  original: ClientOutboxEnvelope,
  attempt: ClientOutboxAttempt,
  raw: ClientOutboxReceipt,
): ClientOutboxReceipt {
  const receipt = sessionQueueMutationResponseSchema.parse(raw);
  if (
    receipt.operationId !== original.operationId ||
    receipt.input.sessionId !== original.sessionId ||
    receipt.input.inputId !== original.inputId ||
    receipt.input.submissionId !== original.submissionId ||
    receipt.input.revision !== original.revision ||
    receipt.input.mode !== original.mode ||
    receipt.input.contentSha256 !== attempt.contentSha256 ||
    receipt.input.contentBytes !== attempt.contentBytes ||
    constrainPermissionMode(receipt.input.permissionCeiling, attempt.permissionCeiling) !==
      receipt.input.permissionCeiling ||
    json(receipt.input.target ?? null) !== json(original.target ?? null)
  )
    throw new Error("后台回执与原稿或实际发送正文不一致。");
  return receipt;
}

/** Bind a recovery operation to the complete row, including image data, without copying images. */
export function outboxOriginalFingerprint(original: SqliteOutboxRecovery): string {
  // The live owner and SQLite can hold identical fields in different insertion orders.
  // Normalize through the same strict schema used by persistence before hashing either.
  const envelope = clientOutboxEnvelopeSchema.parse(original.envelope);
  const attempt =
    original.attempt === undefined ? null : clientOutboxAttemptSchema.parse(original.attempt);
  const { images, ...body } = envelope.body;
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      status: original.status,
      recordedPhase: original.recordedPhase,
      envelope: { ...envelope, body },
      attempt,
      refusal: original.refusal ?? null,
      hasImages: images !== undefined,
    }),
  );
  for (const image of images ?? []) {
    hash.update(
      JSON.stringify({
        mime: image.mime,
        detail: image.detail ?? null,
        length: image.dataB64.length,
      }),
    );
    hash.update(image.dataB64);
  }
  return hash.digest("hex");
}

/** Query only an original operation, and retire only the exact attempted row that was read. */
export async function checkOutboxOriginal(
  outbox: {
    read(operationId: string): Promise<SqliteOutboxRecovery | null>;
    confirmExact(
      operationId: string,
      receipt: ClientOutboxReceipt,
      fingerprint: string,
    ): Promise<void>;
  },
  client: Pick<SessionQueueClient, "supported" | "get">,
  sessionId: string,
  operationId: string,
  current: () => boolean,
  options?: { readonly expectedFingerprint?: string; readonly beforeConfirm?: () => void },
): Promise<{ receipt: ClientOutboxReceipt; retired: boolean }> {
  if (!current() || !client.supported) throw new Error("原队列现场尚未就绪，保稿未改变。");
  const original = await outbox.read(operationId);
  if (!current() || !client.supported) throw new Error("读取本地原稿后现场已变化。");
  if (original === null || original.envelope.sessionId !== sessionId)
    throw new Error("未找到属于当前会话的本地原稿；不能据此重发。");
  const fingerprint = outboxOriginalFingerprint(original);
  if (options?.expectedFingerprint !== undefined && fingerprint !== options.expectedFingerprint)
    throw new Error("原保稿已变化，请重新查看；未发送、未清理。");
  if (original.recordedPhase !== "attempted" || original.attempt === undefined)
    throw new Error("没有原实际发送摘要，不能确认或回收本地原稿。");
  const result = await client.get({ view: "operation", sessionId, operationId });
  if (!current() || !client.supported) throw new Error("原操作查询后连接已变化。");
  if (
    result.view !== "operation" ||
    result.sessionId !== sessionId ||
    result.operationId !== operationId ||
    result.result.status !== "recorded"
  )
    throw new Error("原操作尚无确认回执；本地原稿保留，不会重发。");
  const receipt = verifyOutboxReceipt(original.envelope, original.attempt, result.result.receipt);
  if (!current() || !client.supported) throw new Error("原现场已变化，本地原稿未清理。");
  options?.beforeConfirm?.();
  try {
    await outbox.confirmExact(operationId, receipt, fingerprint);
    return { receipt, retired: true };
  } catch {
    return { receipt, retired: false };
  }
}
