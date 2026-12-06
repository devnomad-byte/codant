import { ConfigError } from "../model/types.js";
import type { BoundModel } from "../model/types.js";
import { retainedContextFits } from "../context/request-view.js";
import { webFetchAvailability } from "../context/web-fetch-availability.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import { projectAuditMessage } from "./mcp-audit.js";
import { MODE_PROMPTS, WORKER_PROMPT } from "./permission.js";
import { taskTools, toolsForPermissionMode } from "./worker-tool-specs.js";
import type { SessionEntry } from "./session-types.js";

/** Current stored view only; dynamic Skills/MCP/memory/git stay behind the original per-round gate. */
export function validateSessionModelContext(
  entry: SessionEntry,
  bound: BoundModel,
  network?: NetworkAccess,
): "context" | "capability" | undefined {
  const history = entry.session.history.map(projectAuditMessage);
  const images = history.some((message) =>
    message.role === "user" || message.role === "tool"
      ? message.contentParts?.some((part) => part.type === "imageRef") === true ||
        (message.role === "user"
          ? typeof message.content !== "string" &&
            message.content.some((part) => part.type === "image")
          : (message.images?.length ?? 0) > 0)
      : false,
  );
  if (images && bound.capabilities?.includes("vision") !== true) return "capability";
  try {
    const webFetch = webFetchAvailability(network);
    return retainedContextFits({
      bound,
      castePrompt: [WORKER_PROMPT, webFetch.notice].filter(Boolean).join("\n\n"),
      modePrompt: MODE_PROMPTS[entry.permissionMode],
      history,
      extras: [{ role: "system", content: entry.session.projectDoc.content }],
      tools: toolsForPermissionMode(
        taskTools(
          { mode: "none", reason: "当前保留上下文预检" },
          undefined,
          [],
          "worker",
          [],
          undefined,
          false,
          webFetch.available,
        ),
        entry.permissionMode,
      ),
    })
      ? undefined
      : "context";
  } catch (cause) {
    if (cause instanceof ConfigError) return "context";
    throw cause;
  }
}
