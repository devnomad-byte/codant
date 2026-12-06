import { z } from "zod";

/** Private Chat history; its full size remains subject to the existing context budgets. */
export const chatReasoningSchema = z.strictObject({
  version: z.literal(1),
  source: z.strictObject({
    provider: z.string().min(1),
    endpoint: z.string().refine((value) => {
      try {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.href.includes("?") &&
          !url.href.includes("#") &&
          url.href === value
        );
      } catch {
        return false;
      }
    }, "Chat推理来源必须是无凭证的规范请求端点"),
    model: z.string().min(1),
  }),
  content: z.string(),
});
