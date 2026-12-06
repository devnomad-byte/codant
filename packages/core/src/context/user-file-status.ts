import { z } from "zod";
import type { NeutralMessage } from "../model/types.js";
import type { buildRequestView } from "./request-view.js";

const freshnessSchema = z
  .strictObject({
    kind: z.literal("codant-file-freshness"),
    version: z.literal(1),
    dataOnly: z.literal(true),
    message: z.literal("此前工具读取的文件已发生变化；必要时重新读取，旧内容可能过期。"),
    paths: z.array(z.string().max(259)).max(8).readonly(),
    omittedPaths: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 3 * 1024);

/** The quoted JSON display, including escaping, has a scalar-safe byte budget. */
function preview(value: string, bytes: number): string {
  let text = "",
    used = 0;
  for (const scalar of value) {
    const size = Buffer.byteLength(JSON.stringify(scalar).slice(1, -1), "utf8");
    if (used + size > bytes) return text + "…";
    text += scalar;
    used += size;
  }
  return text;
}

/** Existing read_file warnings remain bounded task data; saved human input stays intact. */
export function fileFreshnessTask(
  stale: readonly string[],
): Extract<NeutralMessage, { role: "user" }> | undefined {
  if (stale.length === 0) return undefined;
  return {
    role: "user",
    content: JSON.stringify(
      freshnessSchema.parse({
        kind: "codant-file-freshness",
        version: 1,
        dataOnly: true,
        message: "此前工具读取的文件已发生变化；必要时重新读取，旧内容可能过期。",
        paths: stale.slice(0, 8).map((path) => preview(path, 256)),
        omittedPaths: Math.max(0, stale.length - 8),
      }),
    ),
  };
}

/** Status describes this prepared request, never a receipt that the model saw full files. */
export function fileRequestSummary(
  projections: ReturnType<typeof buildRequestView>["fileProjections"],
): { summary?: string } {
  if (projections.length === 0) return {};
  return {
    summary:
      "本次请求附件投影：" +
      JSON.stringify({
        files: projections.slice(-8).map((fact) => ({
          path: preview(fact.requestedPath, 384),
          status: {
            included: "读入",
            truncated: "正文截断",
            failed: "读取失败",
            omitted: "正文省略",
          }[fact.status],
          ...(fact.reason === undefined ? {} : { reason: preview(fact.reason, 256) }),
        })),
        earlierFiles: Math.max(0, projections.length - 8),
      }),
  };
}
