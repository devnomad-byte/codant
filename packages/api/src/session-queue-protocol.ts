import { z } from "zod";
import { SESSION_FILE_COUNT } from "@codant/core/file-attachment";

import { IMAGE_COUNT } from "./image-input-protocol.js";
import { sessionSendCeilingParamsSchema } from "./daily-input-protocol.js";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";
export { constrainPermissionMode } from "@codant/core/permission-mode";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";

export const INPUT_QUEUE_PROTOCOL_VERSION = "0.14";
export const INPUT_QUEUE_METHODS = [
  "session/claimInputControl",
  "session/activity",
  "session/input",
  "session/inputGet",
  "session/inputList",
  "session/inputEdit",
  "session/inputWithdraw",
  "session/inputPause",
  "session/inputMove",
  "session/inputResume",
  "session/inputObserve",
  "session/inputUnobserve",
  "session/inputChanged",
  "session/inputUpload/open",
  "session/inputUpload/append",
  "session/inputUpload/close",
] as const;
export const INPUT_QUEUE_TEXT_BYTES = 256 * 1024;
export const INPUT_QUEUE_PAGE_BYTES = 16 * 1024;
export const INPUT_QUEUE_SESSION_ITEMS = 32;
export const INPUT_QUEUE_SESSION_BYTES = 64 * 1024 * 1024;
export const INPUT_QUEUE_DAEMON_BYTES = 256 * 1024 * 1024;
export const INPUT_QUEUE_WORKING_BYTES = 32 * 1024 * 1024;

const id = z.string().min(1).max(256);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const INPUT_QUEUE_REJECTED_CODE = -32070;
export const INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE =
  "An input in the affected queue order has an unconfirmed execution outcome. Original queue state retained.";
export const sessionQueueRejectedErrorSchema = z.strictObject({
  version: z.literal(1),
  outcome: z.literal("not_recorded"),
  method: z.enum([
    "session/input",
    "session/inputEdit",
    "session/inputPause",
    "session/inputResume",
    "session/inputWithdraw",
    "session/inputMove",
  ]),
  sessionId: id,
  inputId: uuid,
  operationId: uuid,
  reason: z.enum(["conflict", "capacity", "rejected"]),
});
export type SessionQueueRejection = z.infer<typeof sessionQueueRejectedErrorSchema>;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.int().min(0);
const revision = z.int().min(1);
const cursor = z.string().min(1).max(2048);
/** Selection alone grants no control. The initialized connection can only reduce its mode. */
export const initializeInputQueueParamsSchema = z.strictObject({
  protocolVersion: z.literal(INPUT_QUEUE_PROTOCOL_VERSION),
  requestPermissionCeiling: z.literal(true),
  nonInteractive: z.boolean().default(true),
});
export const sessionClaimInputControlParamsSchema = z.strictObject({
  sessionId: id,
  permissionCeiling: permissionCeilingSchema,
});
/** No portable bearer: the authority remains on its original daemon connection. */
export const sessionClaimInputControlResponseSchema = z.strictObject({
  sessionId: id,
  permissionCeiling: permissionCeilingSchema,
});
const contentChunk = z
  .string()
  .min(4)
  .max(4 * Math.ceil(INPUT_QUEUE_PAGE_BYTES / 3))
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .refine(
    (text) =>
      text.length % 4 === 0 &&
      (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0) <=
        INPUT_QUEUE_PAGE_BYTES,
    "Base64 chunk exceeds its decoded byte budget",
  );

/** A Task identity comes from its actual execution owner, never a client's current selection. */
export const sessionActivityIdentitySchema = z.strictObject({
  sessionId: id,
  taskId: id,
  agentId: id,
  generation: revision,
});
export const sessionActivitySchema = z.strictObject({
  sessionId: id,
  kind: z.enum(["message", "compact", "mailbox"]),
  origin: z.enum(["session", "exec"]),
  phase: z.enum(["preparing", "running", "stopping", "settling", "unavailable"]),
  identity: sessionActivityIdentitySchema.optional(),
});
export const sessionActivityParamsSchema = z.strictObject({ sessionId: id });
export const sessionActivityResponseSchema = z.strictObject({
  sessionId: id,
  queueVersion: version,
  activity: sessionActivitySchema.optional(),
  guidanceOpen: z.boolean(),
  reason: z.string().max(240).optional(),
});

/** Separately probed read-only view; existing 0.14 activity frames remain unchanged. */
export const sessionActivityPermissionsParamsSchema = sessionActivityParamsSchema;
const permissionSnapshotBase = {
  version: z.literal(1),
  sessionId: id,
  sessionMode: permissionCeilingSchema,
};
export const sessionActivityPermissionsResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({ ...permissionSnapshotBase, state: z.literal("idle") }),
  z.strictObject({ ...permissionSnapshotBase, state: z.literal("unconfirmed") }),
  z.strictObject({
    ...permissionSnapshotBase,
    state: z.literal("active"),
    identity: sessionActivityIdentitySchema,
    ceiling: permissionCeilingSchema.nullable(),
    effective: permissionCeilingSchema,
  }),
]);

/** Complete durable body. Direct RPC frames still have their independent 64 KiB transport cap. */
export const queuedInputBodySchema = sessionSendCeilingParamsSchema
  .unwrap()
  .omit({ sessionId: true, submissionId: true })
  .extend({
    text: z
      .string()
      .min(1)
      .max(INPUT_QUEUE_TEXT_BYTES)
      .refine(
        (text) => new TextEncoder().encode(text).byteLength <= INPUT_QUEUE_TEXT_BYTES,
        "Queued input text exceeds its UTF-8 byte budget",
      ),
  });

export const queuedInputSnapshotSchema = z.strictObject({
  sessionId: id,
  inputId: uuid,
  revision,
  submissionId: uuid,
  mode: z.enum(["queue", "interrupt-send", "steer"]),
  /** Host-confirmed display label; never an authorization credential. */
  source: z.enum(["cli", "ui", "sdk", "ide", "mcp", "headless", "unknown"]),
  delivery: z.enum([
    "queued",
    "paused",
    "waitingForStop",
    "dispatching",
    "accepted",
    "withdrawn",
    "unknown",
  ]),
  taskOutcome: z.enum([
    "none",
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "unknown",
  ]),
  physicalState: z.enum(["none", "pending", "settled", "unknown"]),
  adoption: z.enum([
    "none",
    "pending",
    "prepared",
    "historySaved",
    "viewAdopted",
    "adopted",
    "unconsumed",
    "unknown",
  ]),
  target: sessionActivityIdentitySchema.optional(),
  receipt: sessionTaskAcceptedNotificationSchema.optional(),
  permissionCeiling: permissionCeilingSchema,
  contentSha256: digest,
  contentBytes: z.int().min(1).max(INPUT_QUEUE_WORKING_BYTES),
  textBytes: z.int().min(1).max(INPUT_QUEUE_TEXT_BYTES),
  imageCount: z.int().min(0).max(IMAGE_COUNT),
  fileCount: z.int().min(0).max(SESSION_FILE_COUNT),
  preview: z.string().max(200),
  createdAt: version,
  updatedAt: version,
  reason: z.string().max(240).optional(),
});
const submission = {
  sessionId: id,
  inputId: uuid,
  operationId: uuid,
  submissionId: uuid,
  expectedQueueVersion: version,
  revision: z.literal(1),
};
const target = sessionActivityIdentitySchema;
const command = z
  .discriminatedUnion("mode", [
    z.strictObject({ ...submission, mode: z.literal("queue") }),
    z.strictObject({ ...submission, mode: z.literal("interrupt-send"), target }),
    z.strictObject({ ...submission, mode: z.literal("steer"), target }),
  ])
  .refine(
    (value) => value.mode === "queue" || value.target.sessionId === value.sessionId,
    "Activity belongs to another session",
  );
export const sessionQueueInputParamsSchema = z.strictObject({
  command,
  body: queuedInputBodySchema,
});
export const sessionQueueTransferParamsSchema = z.strictObject({ command, transferId: uuid });
export const sessionQueueMutationResponseSchema = z.strictObject({
  queueVersion: version,
  operationId: uuid,
  input: queuedInputSnapshotSchema,
});

const mutation = {
  sessionId: id,
  inputId: uuid,
  operationId: uuid,
  expectedRevision: revision,
  expectedQueueVersion: version,
};
export const sessionInputEditParamsSchema = z.strictObject({
  ...mutation,
  submissionId: uuid,
  body: queuedInputBodySchema,
});
export const sessionInputEditTransferParamsSchema = z.strictObject({
  ...mutation,
  submissionId: uuid,
  transferId: uuid,
});
export const sessionInputWithdrawParamsSchema = z.strictObject(mutation);
export const sessionInputPauseParamsSchema = z.strictObject(mutation);
export const sessionInputResumeParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...mutation, action: z.literal("resume") }),
  z.strictObject({ ...mutation, action: z.literal("requeue"), submissionId: uuid }),
]);
export const sessionInputMoveParamsSchema = z.strictObject({
  ...mutation,
  beforeInputId: uuid.optional(),
});

export const sessionInputListParamsSchema = z.strictObject({
  sessionId: id,
  cursor: cursor.optional(),
  limit: z.int().min(1).max(20).default(20),
});
export const sessionInputListResponseSchema = z.strictObject({
  queueVersion: version,
  data: z.array(queuedInputSnapshotSchema).max(20),
  nextCursor: cursor.optional(),
});
const inputContentParams = z.strictObject({
  sessionId: id,
  inputId: uuid,
  revision,
  view: z.literal("content"),
  sha256: digest,
  offset: z.int().min(0).max(INPUT_QUEUE_WORKING_BYTES),
  limit: z.int().min(1).max(INPUT_QUEUE_PAGE_BYTES).default(INPUT_QUEUE_PAGE_BYTES),
});
export const sessionInputGetParamsSchema = z.discriminatedUnion("view", [
  z.strictObject({ sessionId: id, operationId: uuid, view: z.literal("operation") }),
  z.strictObject({
    sessionId: id,
    inputId: uuid,
    revision: revision.optional(),
    view: z.literal("metadata"),
  }),
  inputContentParams,
]);
const inputContentResponse = z.strictObject({
  view: z.literal("content"),
  sessionId: id,
  inputId: uuid,
  revision,
  sha256: digest,
  encoding: z.literal("base64"),
  offset: z.int().min(0),
  nextOffset: z.int().min(0).optional(),
  totalBytes: z.int().min(1).max(INPUT_QUEUE_WORKING_BYTES),
  data: contentChunk,
});
export const sessionInputGetResponseSchema = z.discriminatedUnion("view", [
  z.strictObject({
    view: z.literal("operation"),
    sessionId: id,
    operationId: uuid,
    result: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("recorded"),
        receipt: sessionQueueMutationResponseSchema,
      }),
      z.strictObject({ status: z.literal("unknown") }),
    ]),
  }),
  z.strictObject({
    view: z.literal("metadata"),
    queueVersion: version,
    input: queuedInputSnapshotSchema,
  }),
  inputContentResponse,
]);
const savedScope = { scopeSessionId: id, subscriptionId: uuid };
const savedResponseScope = { ...savedScope, instanceId: id };
export const savedQueueInputSchema = queuedInputSnapshotSchema.pick({
  sessionId: true,
  inputId: true,
  revision: true,
  delivery: true,
  taskOutcome: true,
  physicalState: true,
  adoption: true,
  preview: true,
  contentSha256: true,
  contentBytes: true,
});
export const sessionInputSavedParamsSchema = z.discriminatedUnion("view", [
  z.strictObject({ ...savedScope, view: z.literal("list"), cursor: uuid.optional() }),
  inputContentParams.extend(savedScope),
]);
export const sessionInputSavedResponseSchema = z.discriminatedUnion("view", [
  z.strictObject({
    ...savedResponseScope,
    view: z.literal("list"),
    cursor: uuid.optional(),
    nextCursor: uuid.optional(),
    entries: z.array(savedQueueInputSchema).max(20),
  }),
  inputContentResponse.extend(savedResponseScope),
]);
export type SavedQueueInput = z.infer<typeof savedQueueInputSchema>;
export type SavedQueuePage = Extract<
  z.infer<typeof sessionInputSavedResponseSchema>,
  { view: "list" }
>;
export const sessionInputObserveParamsSchema = z.strictObject({ sessionId: id });
export const sessionInputObserveResponseSchema = sessionInputListResponseSchema.extend({
  subscriptionId: uuid,
});
export const sessionInputUnobserveParamsSchema = z.strictObject({
  sessionId: id,
  subscriptionId: uuid,
});
export const sessionInputUnobserveResponseSchema = z.strictObject({ ok: z.literal(true) });
export const sessionInputChangedSchema = z.strictObject({
  subscriptionId: uuid,
  sessionId: id,
  queueVersion: version,
  reason: z.enum(["input", "order", "activity", "resync"]),
  input: queuedInputSnapshotSchema
    .pick({
      sessionId: true,
      inputId: true,
      revision: true,
      delivery: true,
      taskOutcome: true,
      physicalState: true,
      adoption: true,
    })
    .optional(),
  activity: sessionActivitySchema.optional(),
});

/** Upload ownership is separate from the legacy session/send transfer family. */
export const queueUploadTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("submit"), command }),
  z.strictObject({ kind: z.literal("edit"), ...mutation, submissionId: uuid }),
]);
export const sessionQueueUploadOpenParamsSchema = z.strictObject({
  target: queueUploadTargetSchema,
  bytes: z.int().min(1).max(INPUT_QUEUE_WORKING_BYTES),
  sha256: digest,
});
export const sessionQueueUploadAppendParamsSchema = z.strictObject({
  transferId: uuid,
  offset: z.int().min(0).max(INPUT_QUEUE_WORKING_BYTES),
  dataB64: contentChunk,
});
export const sessionQueueUploadResponseSchema = z.strictObject({
  transferId: uuid,
  offset: z.int().min(0).max(INPUT_QUEUE_WORKING_BYTES),
});
export const sessionQueueUploadCloseParamsSchema = z.strictObject({ transferId: uuid });

/** Separately probed: never changes the 0.14 capability set or legacy close response. */
export const sessionQueueRecoveryCapabilitySchema = z.strictObject({
  version: z.literal(1),
  instanceId: id,
  method: z.literal("session/inputUpload/recover"),
});
export const sessionQueueUploadRecoveryParamsSchema = sessionQueueUploadOpenParamsSchema.extend({
  instanceId: id,
});
const uploadRecoveryBase = {
  version: z.literal(1),
  instanceId: id,
  target: queueUploadTargetSchema,
  bytes: z.int().min(1).max(INPUT_QUEUE_WORKING_BYTES),
  sha256: digest,
};
export const sessionQueueUploadRecoveryResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...uploadRecoveryBase, status: z.literal("sealed") }),
  z.strictObject({
    ...uploadRecoveryBase,
    status: z.literal("recorded"),
    receipt: sessionQueueMutationResponseSchema,
  }),
]);

export type QueuedInputBody = z.infer<typeof queuedInputBodySchema>;
export type QueuedInputSnapshot = z.infer<typeof queuedInputSnapshotSchema>;
export type SessionQueueCommand = z.infer<typeof command>;
export type QueueUploadTarget = z.infer<typeof queueUploadTargetSchema>;
export type SessionQueueMutation = z.infer<typeof sessionInputWithdrawParamsSchema>;

/** Registration adds schemas only; the host must separately prove every negotiated capability. */
export const sessionQueueProtocolSchemas = {
  initializeInputQueueParams: initializeInputQueueParamsSchema,
  sessionClaimInputControlParams: sessionClaimInputControlParamsSchema,
  sessionClaimInputControlResponse: sessionClaimInputControlResponseSchema,
  sessionActivityIdentity: sessionActivityIdentitySchema,
  sessionActivity: sessionActivitySchema,
  sessionActivityParams: sessionActivityParamsSchema,
  sessionActivityResponse: sessionActivityResponseSchema,
  sessionActivityPermissionsParams: sessionActivityPermissionsParamsSchema,
  sessionActivityPermissionsResponse: sessionActivityPermissionsResponseSchema,
  queuedInputBody: queuedInputBodySchema,
  queuedInputSnapshot: queuedInputSnapshotSchema,
  sessionQueueInputParams: sessionQueueInputParamsSchema,
  sessionQueueTransferParams: sessionQueueTransferParamsSchema,
  sessionQueueMutationResponse: sessionQueueMutationResponseSchema,
  sessionQueueRejectedError: sessionQueueRejectedErrorSchema,
  sessionInputEditParams: sessionInputEditParamsSchema,
  sessionInputEditTransferParams: sessionInputEditTransferParamsSchema,
  sessionInputWithdrawParams: sessionInputWithdrawParamsSchema,
  sessionInputPauseParams: sessionInputPauseParamsSchema,
  sessionInputResumeParams: sessionInputResumeParamsSchema,
  sessionInputMoveParams: sessionInputMoveParamsSchema,
  sessionInputListParams: sessionInputListParamsSchema,
  sessionInputListResponse: sessionInputListResponseSchema,
  sessionInputGetParams: sessionInputGetParamsSchema,
  sessionInputGetResponse: sessionInputGetResponseSchema,
  sessionInputSavedParams: sessionInputSavedParamsSchema,
  sessionInputSavedResponse: sessionInputSavedResponseSchema,
  sessionInputObserveParams: sessionInputObserveParamsSchema,
  sessionInputObserveResponse: sessionInputObserveResponseSchema,
  sessionInputUnobserveParams: sessionInputUnobserveParamsSchema,
  sessionInputUnobserveResponse: sessionInputUnobserveResponseSchema,
  sessionInputChanged: sessionInputChangedSchema,
  queueUploadTarget: queueUploadTargetSchema,
  sessionQueueUploadOpenParams: sessionQueueUploadOpenParamsSchema,
  sessionQueueUploadAppendParams: sessionQueueUploadAppendParamsSchema,
  sessionQueueUploadResponse: sessionQueueUploadResponseSchema,
  sessionQueueUploadCloseParams: sessionQueueUploadCloseParamsSchema,
  sessionQueueRecoveryCapability: sessionQueueRecoveryCapabilitySchema,
  sessionQueueUploadRecoveryParams: sessionQueueUploadRecoveryParamsSchema,
  sessionQueueUploadRecoveryResponse: sessionQueueUploadRecoveryResponseSchema,
};
