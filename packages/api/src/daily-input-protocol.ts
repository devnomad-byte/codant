import type { z } from "zod";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";
import {
  fileAttachmentFactSchema,
  sessionFileReferenceSchema,
  sessionFileReferencesSchema,
  sessionInitOperationSchema,
} from "@codant/core/file-attachment";
import { sessionSendV6ParamsSchema } from "./submission-protocol.js";

/** .13 explicit file references; init remains unavailable until its original host consumer is wired. */
export const sessionSendV13ParamsSchema = sessionSendV6ParamsSchema
  .extend({
    files: sessionFileReferencesSchema.optional(),
    operation: sessionInitOperationSchema.optional(),
  })
  .readonly();

export {
  fileAttachmentFactSchema,
  sessionFileReferenceSchema,
  sessionFileReferencesSchema,
  sessionInitOperationSchema,
} from "@codant/core/file-attachment";
export type {
  AttachmentFileVersion,
  FileAttachmentFact,
  SessionFileReference,
  SessionInitOperation,
} from "@codant/core/file-attachment";
export type SessionSendV13Params = z.infer<typeof sessionSendV13ParamsSchema>;
/** Only the negotiated private consumer chooses this separate correlated variant. */
export const sessionSendCeilingParamsSchema = sessionSendV13ParamsSchema
  .unwrap()
  .extend({ permissionCeiling: permissionCeilingSchema.optional() })
  .readonly();
export type SessionSendCeilingParams = z.infer<typeof sessionSendCeilingParamsSchema>;

export const dailyInputProtocolSchemas = {
  sessionFileReference: sessionFileReferenceSchema,
  sessionFileReferences: sessionFileReferencesSchema,
  sessionInitOperation: sessionInitOperationSchema,
  sessionFileAttachmentFact: fileAttachmentFactSchema,
  sessionSendV13Params: sessionSendV13ParamsSchema,
  sessionSendCeilingParams: sessionSendCeilingParamsSchema,
};
