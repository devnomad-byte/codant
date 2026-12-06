import { randomUUID } from "node:crypto";
import type { ExecutionLease } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { scoutTaskFailure } from "./scout-task-owner.js";

/** Preserve returned facts before checking authority for any subsequent business action. */
export function appendScoutEvidence(
  bus: PheromoneBus,
  taskId: string,
  text: string,
  execution?: ExecutionLease,
): void {
  try {
    if (Buffer.byteLength(text, "utf8") <= 512 * 1024) {
      bus.appendEvidence(taskId, text);
    } else {
      const factId = randomUUID();
      // JSON escaping costs at most six bytes per UTF-16 code unit, including split surrogates.
      for (let offset = 0; offset < text.length; offset += 65_536) {
        bus.appendEvidence(
          taskId,
          JSON.stringify({
            version: 1,
            source: "scout-evidence-chunk",
            factId,
            offset,
            totalCodeUnits: text.length,
            text: text.slice(offset, offset + 65_536),
          }),
        );
      }
    }
  } catch (error) {
    try {
      execution?.assertCurrent();
    } catch (authority) {
      throw scoutTaskFailure(authority, error, "返回事实未完整保存，且原执行权已失效");
    }
    throw error;
  }
  execution?.assertCurrent();
}
