import { posix, win32 } from "node:path";
import { z } from "zod";
import { WIRES } from "../model/types.js";
import type { ModelTargetIdentity } from "../model/client.js";
import { resolveModelEndpoint } from "../model/model-endpoint.js";

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0\r\n]+$/u);
export const sessionModelTargetSchema = z
  .strictObject({
    version: z.literal(1),
    configSource: z
      .string()
      .min(1)
      .max(8192)
      .refine(
        (value) => (win32.isAbsolute(value) || posix.isAbsolute(value)) && !value.includes("\0"),
      ),
    alias: id,
    provider: id,
    model: z.string().min(1).max(1024),
    wire: z.enum(WIRES),
    baseUrl: z
      .string()
      .max(2048)
      .refine((value) => {
        try {
          return resolveModelEndpoint(value).baseUrl === value;
        } catch {
          return false;
        }
      }),
    capabilities: z
      .array(
        z.enum([
          "tool_use",
          "json_output",
          "streaming",
          "web_search",
          "vision",
          "vision_detail",
          "vision_original",
        ]),
      )
      .max(32)
      .readonly(),
    contextWindow: z.int().min(1024),
    maxOutputTokens: z.int().min(1).optional(),
    contextBudget: z
      .strictObject({
        source: z.enum(["configured", "conservative-local", "legacy-default"]),
        serviceVerified: z.literal(false),
      })
      .readonly(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .transform((value): ModelTargetIdentity => {
    const { maxOutputTokens, ...required } = value;
    return { ...required, ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }) };
  })
  .readonly();
export const sessionModelChoiceSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("inherit") }),
    z.strictObject({
      kind: z.literal("alias"),
      alias: id,
      sourceIdentity: sessionModelTargetSchema,
    }),
  ])
  .refine((value) => value.kind === "inherit" || value.alias === value.sourceIdentity.alias)
  .readonly();
const base = {
  role: z.literal("system"),
  name: z.literal("codant_session_model"),
  version: z.literal(1),
  sessionId: id,
  selectionId: id,
  previousSelectionId: id.nullable(),
  choice: sessionModelChoiceSchema,
  ts: z.int().nonnegative(),
};
export const sessionModelRecordSchema = z
  .discriminatedUnion("phase", [
    z.strictObject({ ...base, phase: z.literal("requested") }),
    z.strictObject({ ...base, phase: z.literal("applied") }),
    z.strictObject({
      ...base,
      phase: z.literal("failed"),
      failureCode: z.enum([
        "invalid",
        "changed",
        "auth",
        "capability",
        "context",
        "storage",
        "cancelled",
        "interrupted",
      ]),
    }),
  ])
  .readonly();
export type SessionModelRecord = z.infer<typeof sessionModelRecordSchema>;
