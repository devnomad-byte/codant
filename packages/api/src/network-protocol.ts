/** Readonly daemon tool-network inspection; observing rules never grants access. */
import { z } from "zod";

export const NETWORK_PROTOCOL_VERSION = "0.11";
export const NETWORK_METHODS = ["network/status"] as const;
export const NETWORK_METADATA_BYTES = 8 * 1024;
export const NETWORK_DATA_BYTES = 12 * 1024;
export const NETWORK_RULE_LIMIT = 512;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const ownerId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const integer = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const mode = z.enum(["off", "proxy", "full"]);
const utf8 = new TextEncoder();

/** Unpadded base64url, including canonical unused bits, without decoding an unbounded input. */
function canonicalCursor(value: string): boolean {
  const remainder = value.length % 4;
  if (remainder === 1) return false;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(value.at(-1) ?? "");
  return remainder === 0 || (remainder === 2 ? (last & 15) === 0 : (last & 3) === 0);
}
const cursor = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/)
  .refine(canonicalCursor);
export const networkStatusParamsSchema = z.strictObject({
  cursor: cursor.exactOptional(),
  limit: z.int().min(1).max(32).default(32),
});
export const networkCursorSchema = z.strictObject({
  version: z.literal(1),
  ownerId,
  policyId: hash,
  snapshotId: hash,
  offset: z
    .int()
    .min(1)
    .max(NETWORK_RULE_LIMIT - 1),
});
export const networkRuleSchema = z.strictObject({
  index: z
    .int()
    .min(0)
    .max(NETWORK_RULE_LIMIT - 1),
  kind: z.enum(["allow", "deny"]),
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-z0-9.:-]+$/),
  port: z.int().min(1).max(65535).exactOptional(),
});
export const networkCommandCapabilitySchema = z.strictObject({
  platform: z.enum(["linux", "darwin", "win32", "other"]),
  availability: z.enum(["runtime_dependent", "unavailable"]),
  reason: z.enum([
    "linux_native_required",
    "seatbelt_required",
    "windows_unavailable",
    "windows_native_required",
    "platform_unavailable",
  ]),
});
export const networkResourcesSchema = z.strictObject({
  port: z.int().min(0).max(65535),
  clients: integer,
  upstreams: integer,
  pendingDns: integer,
  unconfirmedResources: z.boolean(),
});
export const networkLogSnapshotSchema = z.strictObject({
  state: z.enum(["ready", "pending", "failed", "closing", "close_failed", "closed"]),
  confirmed: integer,
  dropped: integer,
  pending: z.boolean(),
  reason: z.enum(["none", "write_failed", "write_unconfirmed"]),
});
export const networkStatusMetadataSchema = z
  .strictObject({
    ownerId,
    policyId: hash,
    snapshotId: hash,
    configuredMode: mode,
    effectiveMode: z.enum(["off", "proxy", "full", "blocked"]),
    state: z.enum(["pending", "ready", "failed", "closing", "close_failed", "closed"]),
    source: z
      .string()
      .max(1024)
      .refine((value) => utf8.encode(JSON.stringify(value)).length <= 1024),
    sourceTruncated: z.boolean(),
    restartRequired: z.literal(true),
    scope: z.literal("daemon-tool-network"),
    commandCapability: networkCommandCapabilitySchema,
    reason: z.enum([
      "network_off",
      "network_proxy",
      "network_full",
      "network_pending",
      "network_failed",
      "network_closing",
      "network_close_unconfirmed",
      "network_closed",
    ]),
    resources: networkResourcesSchema,
    log: z.union([
      networkLogSnapshotSchema,
      z.strictObject({ state: z.literal("unavailable"), reason: z.literal("not_configured") }),
    ]),
  })
  .refine((value) => utf8.encode(JSON.stringify(value)).length <= NETWORK_METADATA_BYTES);
export const networkStatusResponseSchema = z.strictObject({
  metadata: networkStatusMetadataSchema,
  total: z.int().min(0).max(NETWORK_RULE_LIMIT),
  offset: z.int().min(0).max(NETWORK_RULE_LIMIT),
  data: z
    .array(networkRuleSchema)
    .max(32)
    .refine((value) => utf8.encode(JSON.stringify(value)).length <= NETWORK_DATA_BYTES),
  nextCursor: cursor.exactOptional(),
});
export const networkStatusResultSchema = z.strictObject({
  metadata: networkStatusMetadataSchema,
  data: z.array(networkRuleSchema).max(NETWORK_RULE_LIMIT),
});
export const networkProtocolSchemas = {
  networkStatusParams: networkStatusParamsSchema,
  networkStatusResponse: networkStatusResponseSchema,
};
export type NetworkStatusParams = z.output<typeof networkStatusParamsSchema>;
export type NetworkStatusInput = z.input<typeof networkStatusParamsSchema>;
export type NetworkStatusResponse = z.output<typeof networkStatusResponseSchema>;
export type NetworkStatusResult = z.output<typeof networkStatusResultSchema>;
export type NetworkStatusMetadata = z.output<typeof networkStatusMetadataSchema>;
export type NetworkRule = z.output<typeof networkRuleSchema>;
