import { z } from "zod";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";
import { IMAGE_B64_CHARS, IMAGE_COUNT, inputImageSchema } from "./image-input-protocol.js";

import {
  checkPlanIdentity,
  sessionEventNotificationSchema,
  sessionEventV13Fields,
} from "./session-event-protocol.js";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";
import { huntCheckIdSchema } from "./hunt-protocol.js";

export const EXEC_PROTOCOL_VERSION = "0.9";
export const EXEC_CHECK_CAPABILITY = "exec/checks/capability";
export const execCheckCapabilityParamsSchema = z.strictObject({});
export const execCheckCapabilityResponseSchema = z.strictObject({ artifact: z.literal(true) });
export const EXEC_TEXT_BYTES = 1024 * 1024;
export const EXEC_IMAGE_B64_CHARS = IMAGE_B64_CHARS;
export const EXEC_IMAGE_COUNT = IMAGE_COUNT;
export const EXEC_INPUT_BYTES = 32 * 1024 * 1024;
export const EXEC_CHUNK_BYTES = 32 * 1024;
export const EXEC_POOL_BYTES = 64 * 1024 * 1024;
export const EXEC_REPLY_BYTES = 16 * 1024 * 1024;
export const EXEC_DRAFT_TIMEOUT_MS = 120_000;
export const EXEC_IO_TIMEOUT_MS = 30_000;
export const EXEC_METHODS = [
  "exec/input/open",
  "exec/input/append",
  "exec/run",
  "exec/result/read",
  "exec/result/close",
  "exec/status",
  "exec/cancel",
  "exec/taskAccepted",
  "exec/event",
] as const;

const identifier = z.string().min(1).max(256);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const execCheckRejectionDataSchema = z.strictObject({
  submissionId: uuid,
  stage: z.literal("check-selection"),
});
export const execModelRejectionDataSchema = z.strictObject({
  submissionId: uuid,
  stage: z.literal("model-selection"),
});
export const EXEC_MODEL_SELECTION_REJECTION =
  "无法选择模型。请检查模型别名和当前配置。任务未提交。";
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const offset = z.int().min(0);
const base64 = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .refine((text) => text.length % 4 === 0, "Base64 character length must be divisible by four")
  .describe("Padded Base64; character length must be divisible by four (host validation).");
export const execModeSchema = z.enum(["plan", "confirm", "auto", "full"]);
export type ExecMode = z.infer<typeof execModeSchema>;
export const execImageSchema = inputImageSchema;
/** This bounded JSON body is assembled only after all input chunks are confirmed. */
export const execRequestSchema = z.strictObject({
  submissionId: uuid,
  cwd: z.string().min(1),
  text: z.string().max(EXEC_TEXT_BYTES),
  mode: execModeSchema.default("confirm"),
  modelAlias: z.string().min(1).max(256).optional(),
  ephemeral: z.boolean().default(false),
  resumeLast: z.boolean().default(false),
  skipGitRepoCheck: z.boolean().default(false),
  images: z.array(execImageSchema).max(EXEC_IMAGE_COUNT).optional(),
  checkIds: z
    .array(huntCheckIdSchema)
    .min(1)
    .max(32)
    .refine((ids) => new Set(ids).size === ids.length, "检查 ID 不能重复")
    .optional(),
});
export type ExecRequest = z.infer<typeof execRequestSchema>;
export type ExecRequestInput = z.input<typeof execRequestSchema>;
export const execCeilingRequestSchema = execRequestSchema.extend({
  permissionCeiling: permissionCeilingSchema.optional(),
});
export type ExecCeilingRequestInput = z.input<typeof execCeilingRequestSchema>;
export type ExecCeilingRequest = z.infer<typeof execCeilingRequestSchema>;
export type ExecImage = z.infer<typeof execImageSchema>;

export const execInputOpenParamsSchema = z.strictObject({
  submissionId: uuid,
  bytes: z.int().min(1).max(EXEC_INPUT_BYTES),
  sha256: digest,
});
export const execInputOpenResponseSchema = z.strictObject({ transferId: uuid, offset });
export const execInputAppendParamsSchema = z.strictObject({
  transferId: uuid,
  offset,
  dataB64: base64.max(4 * Math.ceil(EXEC_CHUNK_BYTES / 3)),
});
export const execInputAppendResponseSchema = z.strictObject({ transferId: uuid, offset });
export const execRunParamsSchema = z.strictObject({ transferId: uuid });
export const execReplyReferenceSchema = z.strictObject({
  token: uuid,
  bytes: z.int().min(0).max(EXEC_REPLY_BYTES),
  sha256: digest,
});
export const execResultSchema = z.strictObject({
  receipt: sessionTaskAcceptedNotificationSchema,
  status: z.enum(["completed", "failed", "interrupted", "unconfirmed"]),
  answerCompleted: z.boolean(),
  taskValidation: z.enum(["not_applicable", "unverified", "verified"]),
  physicalClosed: z.boolean(),
  reply: execReplyReferenceSchema.nullable(),
  error: z.string().max(4096).optional(),
});
export type ExecResult = z.infer<typeof execResultSchema>;
export const execResultReadParamsSchema = z.strictObject({ token: uuid, offset });
export const execResultReadResponseSchema = z.strictObject({
  token: uuid,
  taskId: identifier,
  offset,
  nextOffset: offset,
  bytes: z.int().min(0).max(EXEC_REPLY_BYTES),
  sha256: digest,
  dataB64: z.string().max(4 * Math.ceil(EXEC_CHUNK_BYTES / 3)),
  done: z.boolean(),
});
export const execResultCloseParamsSchema = z.strictObject({ token: uuid });
export const execResultCloseResponseSchema = z.strictObject({ ok: z.literal(true) });
export const execStatusParamsSchema = z.strictObject({ submissionId: uuid });
export const execStatusResponseSchema = z.strictObject({
  submissionId: uuid,
  status: z.enum([
    "not_found",
    "preparing",
    "running",
    "completed",
    "failed",
    "interrupted",
    "unconfirmed",
  ]),
  receipt: sessionTaskAcceptedNotificationSchema.optional(),
  answerCompleted: z.boolean().optional(),
  taskValidation: z.enum(["not_applicable", "unverified", "verified"]).optional(),
  physicalClosed: z.boolean().optional(),
  error: z.string().max(4096).optional(),
});
export const execCancelParamsSchema = z.strictObject({
  submissionId: uuid,
  reason: z.string().min(1).max(1024),
});
export const execCancelResponseSchema = z.strictObject({
  ok: z.boolean(),
  status: z.enum(["not_found", "cancel_requested", "already_finished", "unconfirmed"]),
  receipt: sessionTaskAcceptedNotificationSchema.optional(),
});
/** Full replies are retrieved separately; process events retain original turn identities. */
export const execEventNotificationSchema = z.strictObject({
  submissionId: uuid,
  event: sessionEventNotificationSchema.omit({ reply: true }),
});
export const execEventV13NotificationSchema = execEventNotificationSchema.extend({
  event: sessionEventNotificationSchema
    .omit({ reply: true })
    .extend(sessionEventV13Fields)
    .superRefine(checkPlanIdentity),
});
export type ExecEvent = z.infer<typeof execEventV13NotificationSchema>;
export const execProtocolSchemas = {
  execCheckCapabilityParams: execCheckCapabilityParamsSchema,
  execCheckCapabilityResponse: execCheckCapabilityResponseSchema,
  execCheckRejectionData: execCheckRejectionDataSchema,
  execModelRejectionData: execModelRejectionDataSchema,
  execRequest: execRequestSchema,
  execCeilingRequest: execCeilingRequestSchema,
  execInputOpenParams: execInputOpenParamsSchema,
  execInputOpenResponse: execInputOpenResponseSchema,
  execInputAppendParams: execInputAppendParamsSchema,
  execInputAppendResponse: execInputAppendResponseSchema,
  execRunParams: execRunParamsSchema,
  execRunResponse: execResultSchema,
  execResultReadParams: execResultReadParamsSchema,
  execResultReadResponse: execResultReadResponseSchema,
  execResultCloseParams: execResultCloseParamsSchema,
  execResultCloseResponse: execResultCloseResponseSchema,
  execStatusParams: execStatusParamsSchema,
  execStatusResponse: execStatusResponseSchema,
  execCancelParams: execCancelParamsSchema,
  execCancelResponse: execCancelResponseSchema,
  execTaskAcceptedNotification: sessionTaskAcceptedNotificationSchema,
  execEventNotification: execEventNotificationSchema,
  execEventV13Notification: execEventV13NotificationSchema,
};
