import { z } from "zod";
import {
  workspaceDiffParamsSchema,
  workspaceDiffResponseSchema,
} from "@codant/core/workspace-diff";

export { WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE } from "@codant/core/workspace-diff";

const sessionId = z.string().min(1).max(256);
/** Fixed original Session query only; no client root, executable, argv or filter program. */
export const sessionWorkspaceDiffParamsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ sessionId, ...workspaceDiffParamsSchema.options[0].unwrap().shape }).readonly(),
  z.strictObject({ sessionId, ...workspaceDiffParamsSchema.options[1].unwrap().shape }).readonly(),
  z.strictObject({ sessionId, ...workspaceDiffParamsSchema.options[2].unwrap().shape }).readonly(),
]);
export const sessionWorkspaceDiffResponseSchema = workspaceDiffResponseSchema;
export type SessionWorkspaceDiffParams = z.infer<typeof sessionWorkspaceDiffParamsSchema>;
export type SessionWorkspaceDiffResponse = z.infer<typeof sessionWorkspaceDiffResponseSchema>;
export const workspaceDiffProtocolSchemas = {
  sessionWorkspaceDiffParams: sessionWorkspaceDiffParamsSchema,
  sessionWorkspaceDiffResponse: sessionWorkspaceDiffResponseSchema,
};
