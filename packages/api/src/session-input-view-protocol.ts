import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid();

export const sessionInputViewSchema = z
  .strictObject({
    recordId: uuid,
    taskId: id,
    turnId: id,
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    submissionId: id.optional(),
    imageCount: z.number().int().min(0).max(1000),
    fileCount: z.number().int().min(0).max(1000),
    version: counter.min(1),
    units: counter,
    available: z.boolean(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  })
  .refine((value) => value.available === (value.sha256 !== undefined));

export const sessionInputViewObserveParamsSchema = z.strictObject({ sessionId: id });
export const sessionInputViewListParamsSchema = z
  .strictObject({
    sessionId: id,
    subscriptionId: uuid,
    epoch: uuid.optional(),
    version: counter.optional(),
    after: counter,
  })
  .refine(
    (value) =>
      (value.epoch === undefined) === (value.version === undefined) &&
      (value.after === 0 || value.epoch !== undefined),
  );
export const sessionInputViewSnapshotSchema = z.strictObject({
  sessionId: id,
  subscriptionId: uuid,
  epoch: uuid,
  version: counter,
  oldestRetainedVersion: counter,
  droppedThrough: counter,
  gap: z.boolean(),
  historyUnknown: z.literal(true),
  volatile: z.literal(true),
  inputs: z.array(sessionInputViewSchema).max(4),
  nextVersion: counter.optional(),
});
export const sessionInputViewSelectorSchema = z.strictObject({
  recordId: uuid,
  taskId: id,
  turnId: id,
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  submissionId: id.optional(),
  version: counter.min(1),
});
export const sessionInputViewReadParamsSchema = z.strictObject({
  sessionId: id,
  subscriptionId: uuid,
  epoch: uuid,
  input: sessionInputViewSelectorSchema,
  offset: counter,
  limit: z.number().int().min(1).max(4096),
});
export const sessionInputViewReadResponseSchema = z.strictObject({
  sessionId: id,
  epoch: uuid,
  input: sessionInputViewSchema,
  offset: counter,
  text: z.string().max(4096),
  nextOffset: counter.optional(),
});
export const sessionInputViewUnobserveParamsSchema = z.strictObject({
  sessionId: id,
  subscriptionId: uuid,
});
export const sessionInputViewUnobserveResponseSchema = z.strictObject({ ok: z.literal(true) });
export const sessionInputViewChangedSchema = z
  .strictObject({
    sessionId: id,
    subscriptionId: uuid,
    epoch: uuid,
    version: counter,
    reason: z.enum(["started", "resync"]),
    input: sessionInputViewSchema.optional(),
  })
  .refine((value) =>
    value.reason === "started"
      ? value.input !== undefined && value.input.version === value.version
      : value.input === undefined,
  );

export type SessionInputViewWire = z.infer<typeof sessionInputViewSchema>;
export type SessionInputViewSnapshot = z.infer<typeof sessionInputViewSnapshotSchema>;
export type SessionInputViewChanged = z.infer<typeof sessionInputViewChangedSchema>;

export const sessionInputViewProtocolSchemas = {
  sessionInputViewObserveParams: sessionInputViewObserveParamsSchema,
  sessionInputViewListParams: sessionInputViewListParamsSchema,
  sessionInputViewSnapshot: sessionInputViewSnapshotSchema,
  sessionInputViewReadParams: sessionInputViewReadParamsSchema,
  sessionInputViewReadResponse: sessionInputViewReadResponseSchema,
  sessionInputViewUnobserveParams: sessionInputViewUnobserveParamsSchema,
  sessionInputViewUnobserveResponse: sessionInputViewUnobserveResponseSchema,
  sessionInputViewChangedNotification: sessionInputViewChangedSchema,
};
