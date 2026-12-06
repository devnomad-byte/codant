import { z } from "zod";
import type { NeutralMessage } from "../model/types.js";

const common = {
  version: z.literal(1),
  kind: z.literal("compact-file-reminder"),
  path: z.string().min(1).max(4096),
};
const reminderSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...common, status: z.literal("read-result"), output: z.string().max(65536) }),
  z.strictObject({ ...common, status: z.literal("reference"), reason: z.string().max(500) }),
]);

/** This ordinary model hint records a bounded tool result; it is not retained authorization. */
export function compactFileReminder(input: {
  readonly path: string;
  readonly output?: string;
  readonly reason?: string;
}): NeutralMessage {
  const item = reminderSchema.parse({
    version: 1,
    kind: "compact-file-reminder",
    path: input.path,
    ...(input.output !== undefined
      ? { status: "read-result", output: input.output }
      : { status: "reference", reason: input.reason ?? "本次未取得读取结果" }),
  });
  return {
    role: "system",
    content:
      `[压缩后的近期文件提示]\n路径：${item.path}\n` +
      (item.status === "read-result"
        ? `本次 read_file 返回（可能含行号、截断提示及钩子输出）：\n${item.output}`
        : `仅路径引用：${item.reason}；如需内容请重新 read_file。`),
  };
}
