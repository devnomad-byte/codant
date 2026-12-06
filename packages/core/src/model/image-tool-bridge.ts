import type { NeutralMessage } from "./types.js";
import { ModelFailure } from "./types.js";

/** Wire-only supplement, after the complete original tool-result batch; never a task. */
export function imageWireMessages(messages: readonly NeutralMessage[]): readonly NeutralMessage[] {
  if (!messages.some((message) => message.role === "tool" && (message.images?.length ?? 0) > 0))
    return messages;
  const wire: NeutralMessage[] = [];
  let bridges: NeutralMessage[] = [];
  let count = 0;
  for (const message of messages) {
    if (message.role !== "tool" && bridges.length > 0) {
      wire.push(...bridges);
      bridges = [];
    }
    wire.push(message);
    if (message.role !== "tool" || message.images === undefined || message.images.length === 0)
      continue;
    count += message.images.length;
    if (count > 64)
      throw new ModelFailure("INVALID", "工具返回图片超过64张；原结果保留，本轮未发送。");
    for (let offset = 0; offset < message.images.length; offset += 4) {
      bridges.push({
        role: "user",
        content: [
          {
            type: "text",
            text:
              "工具返回图片（调用 " + message.toolCallId + "），仅补充原工具结果，非用户新任务。",
          },
          ...message.images.slice(offset, offset + 4),
        ],
      });
    }
  }
  wire.push(...bridges);
  return wire;
}
