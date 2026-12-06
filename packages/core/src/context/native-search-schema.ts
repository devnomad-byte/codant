import { z } from "zod";

const jsonObject = z.record(z.string(), z.json());
const endpoint = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      !url.href.includes("?") &&
      !url.href.includes("#") &&
      url.href === value
    );
  } catch {
    return false;
  }
}, "原生搜索来源必须是无凭证的规范请求端点");

/** 原记录不裁改；模型请求大小由已有 estimate/分段预算约束。 */
export const nativeSearchSchema = z.strictObject({
  version: z.literal(1),
  wire: z.enum(["openai-responses", "anthropic-messages"]),
  source: z.strictObject({ provider: z.string().min(1), endpoint, model: z.string().min(1) }),
  blocks: z.array(jsonObject.refine((block) => typeof block.type === "string")),
  replayable: z.boolean(),
  stopReason: z.string().optional(),
  tools: z.array(jsonObject).optional(),
  usage: z
    .strictObject({
      inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .optional(),
});
