import { z } from "zod";
import type { DiscoverReport } from "@codant/core/model";

import { modelContextBudgetSchema } from "./model-list-protocol.js";

const count = z.number().int().nonnegative().safe();
const provider = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
export const modelDiscoveryConfigSourceSchema = z.string().min(1).max(4096);
export const modelDiscoverParamsSchema = z.strictObject({ provider: provider.optional() });
const added = z.strictObject({
  alias: z.string().min(1).max(1025),
  model: z.string().min(1).max(512),
  contextWindow: count,
  known: z.boolean(),
  source: z.literal("discovered"),
  availability: z.literal("server-visible"),
  contextBudget: modelContextBudgetSchema,
});
const report = z.strictObject({
  provider,
  status: z.enum(["discovered", "unchanged", "empty", "skipped", "failed"]),
  reason: z.enum(["unavailable", "timeout", "auth", "protocol", "invalid", "unknown"]).optional(),
  addedCount: count,
  skippedNonChatCount: count,
  added: z.array(added).max(4096),
  skippedNonChat: z.array(z.string().min(1).max(512)).max(4096),
  truncated: z.boolean(),
});
export const modelDiscoverResponseSchema = z.strictObject({
  configSource: modelDiscoveryConfigSourceSchema,
  totals: z.strictObject({ providers: count, added: count, skippedNonChat: count, failed: count }),
  reports: z.array(report).max(128),
  truncated: z.boolean(),
});
export type ModelDiscoverParams = z.infer<typeof modelDiscoverParamsSchema>;
export type ModelDiscoverResponse = z.infer<typeof modelDiscoverResponseSchema>;

/** Counts cover the complete committed result; only the display preview has a byte limit. */
export function projectModelDiscovery(
  reports: readonly DiscoverReport[],
  configSource: string,
): ModelDiscoverResponse {
  const result: ModelDiscoverResponse = {
    configSource: modelDiscoveryConfigSourceSchema.parse(configSource),
    totals: { providers: reports.length, added: 0, skippedNonChat: 0, failed: 0 },
    reports: [],
    truncated: false,
  };
  for (const item of reports) {
    result.totals.added += item.added.length;
    result.totals.skippedNonChat += item.skippedNonChat.length;
    if (item.status === "failed") result.totals.failed += 1;
  }
  const encoder = new TextEncoder();
  const fits = () => encoder.encode(JSON.stringify(result)).byteLength <= 48 * 1024;
  for (const item of reports) {
    if (result.reports.length === 128) break;
    if (!provider.safeParse(item.provider).success) continue;
    const row: ModelDiscoverResponse["reports"][number] = {
      provider: item.provider,
      status: item.status,
      ...(item.reason === undefined ? {} : { reason: item.reason }),
      addedCount: item.added.length,
      skippedNonChatCount: item.skippedNonChat.length,
      added: [],
      skippedNonChat: [],
      truncated: false,
    };
    result.reports.push(row);
    if (!fits()) {
      result.reports.pop();
      break;
    }
    for (const model of item.added) {
      row.added.push(model);
      if (!fits()) {
        row.added.pop();
        break;
      }
    }
    for (const id of item.skippedNonChat) {
      row.skippedNonChat.push(id);
      if (!fits()) {
        row.skippedNonChat.pop();
        break;
      }
    }
    row.truncated =
      row.added.length < row.addedCount || row.skippedNonChat.length < row.skippedNonChatCount;
  }
  result.truncated =
    result.reports.length < reports.length || result.reports.some((row) => row.truncated);
  return modelDiscoverResponseSchema.parse(result);
}
