/** Read-only sandbox diagnostics. These DTOs never carry an execution grant. */
import { z } from "zod";

export const SANDBOX_PROTOCOL_VERSION = "0.14";
export const SANDBOX_RESPONSE_BYTES = 32768;
const text = z
  .string()
  .max(4096)
  .refine((value) => !/[\u0000-\u001f]/u.test(value));
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const source = z.enum(["daemon", "offline"]);
const mode = z.enum(["read-only", "workspace-write"]);
const cursor = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[A-Za-z0-9_-]+$/u);
export const sandboxStatusParamsSchema = z.strictObject({
  workspace: text.min(1).exactOptional(),
  mode: mode.default("workspace-write"),
});
export const sandboxResourcesParamsSchema = z.strictObject({
  workspace: text.min(1).exactOptional(),
  cursor: cursor.exactOptional(),
  limit: z.int().min(1).max(32).default(16),
});
export const sandboxStatusResponseSchema = z.strictObject({
  version: z.literal(1),
  source,
  dataRoot: text,
  platform: z.enum(["win32", "linux", "darwin", "other"]),
  workspace: text,
  mode,
  helper: z.strictObject({
    state: z.enum(["verified", "missing", "unavailable", "unknown"]),
    version: text.nullable(),
    reason: text,
  }),
  layout: z.strictObject({
    state: z.enum(["inspected", "rejected", "unknown"]),
    reason: text,
  }),
  setup: z.strictObject({
    state: z.enum(["required", "configured", "not_required", "unknown"]),
    reason: text,
  }),
  network: z.strictObject({
    mode: z.enum(["off", "proxy", "full", "unknown"]),
    ownerId: z.string().max(128).nullable(),
    policyId: z.string().max(128).nullable(),
  }),
  runtime: z.strictObject({
    ownerId: z.uuid().nullable(),
    state: z.enum(["open", "closing", "closed", "unknown"]),
    active: count,
    retained: count,
    confirmed: count,
  }),
  treeClosure: z.enum(["native_required", "unavailable", "unknown"]),
  nativeVerification: z.literal("not_verified"),
  nextStep: text,
});
export const sandboxResourceSchema = z.strictObject({
  id: z.string().min(1).max(256),
  kind: z.enum(["directory", "file", "execution", "endpoint"]),
  path: text,
  purpose: text,
  owner: text,
  diskState: z.enum(["present", "absent", "unreadable", "unsafe", "unknown"]),
  retention: z.enum(["history", "configuration", "runtime", "installation", "retained"]),
  phase: z.enum(["prepared", "dispatch", "target-exit", "closed", "unknown"]).nullable(),
  reason: text,
});
export const sandboxResourcesResponseSchema = z.strictObject({
  version: z.literal(1),
  source,
  dataRoot: text,
  workspace: text,
  snapshotId: z.string().regex(/^[0-9a-f]{64}$/u),
  data: z.array(sandboxResourceSchema).max(32),
  nextCursor: cursor.nullable(),
});
export interface SandboxSetupResult {
  readonly state: "completed" | "not_required" | "failed" | "unknown";
  readonly message: string;
}
export type SandboxStatusParams = z.input<typeof sandboxStatusParamsSchema>;
export type SandboxStatusResponse = z.infer<typeof sandboxStatusResponseSchema>;
export type SandboxResourcesParams = z.input<typeof sandboxResourcesParamsSchema>;
export type SandboxResource = z.infer<typeof sandboxResourceSchema>;
export type SandboxResourcesResponse = z.infer<typeof sandboxResourcesResponseSchema>;

export const sandboxSchemas = {
  sandboxStatusParams: sandboxStatusParamsSchema,
  sandboxStatusResponse: sandboxStatusResponseSchema,
  sandboxResourcesParams: sandboxResourcesParamsSchema,
  sandboxResourcesResponse: sandboxResourcesResponseSchema,
};
