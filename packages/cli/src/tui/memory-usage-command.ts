import type { MemoryUsageClient } from "@codant/api/memory-usage-client";
import { parseMemoryUsageArgs, memoryUsageText, memoryUsageVisible } from "../memory-usage.js";
/** Existing system-message flow; no model submission or clipboard/file side effect. */
export async function showMemoryUsage(
  args: string,
  client: MemoryUsageClient,
  addMessage: (text: string) => void,
  ascii: boolean,
): Promise<void> {
  try {
    const params = parseMemoryUsageArgs(args.trim() ? args.trim().split(/\s+/u) : [], ascii);
    addMessage(ascii ? "Reading background memory usage..." : "正在读取后台记忆用量…");
    addMessage(memoryUsageText(await client.usage(params), params, true, undefined, ascii));
  } catch (error: unknown) {
    addMessage(
      (ascii ? "Could not read background memory usage: " : "后台记忆用量未读取：") +
        memoryUsageVisible(
          error instanceof Error ? error.message : ascii ? "Unknown error" : "未知错误",
          ascii,
        ),
    );
  }
}
