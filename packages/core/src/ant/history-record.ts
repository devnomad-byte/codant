import type { NeutralMessage } from "../model/types.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import type { ImageContentPart } from "../context/image-reference-schema.js";
import type { HistoryEnvelope, HistorySource } from "./history-manager.js";
import { mcpAuditRecord, projectPersistedMessage } from "./mcp-audit.js";
import type { McpAuditEvidence } from "./mcp-audit.js";
import { readPlanFact } from "./plan-audit.js";
import type { PlanFact } from "../context/plan-fact-schema.js";
import { projectMcpImageAudit } from "./mcp-image-history.js";
import { readDesktopEvidence } from "./desktop-image-history.js";
import {
  DESKTOP_IMAGE_ASSEMBLY_RECORD,
  desktopImageAssemblyOf,
} from "../context/desktop-image-fact.js";
import type { DesktopImageFact } from "../context/desktop-image-fact.js";
import { assertUserFileAnchor } from "../context/user-file-history.js";
import type { SessionFileReference } from "../context/file-attachment-schema.js";
import { sessionGuidanceSourceSchema } from "../context/session-guidance-schema.js";
import type { SessionGuidanceSource } from "../context/session-guidance-schema.js";
import { zhipuSearchObservationOf } from "./zhipu-search-audit.js";
import type { ZhipuSearchObservation } from "../model/zhipu-search-observation.js";
import { encodeAntMailOrigin } from "../context/ant-mail-context.js";

/** Raw record encoding; the caller supplies host provenance, never provider authority. */
export function recordOf(
  message: NeutralMessage,
  source: HistorySource,
  known: Pick<HistoryEnvelope, "id" | "createdAt" | "guidance">,
): {
  ts: number;
  recordId: string;
  role: string;
  content: string;
  contentParts?: ImageContentPart[];
  files?: readonly SessionFileReference[];
  toolCallId?: string;
  name?: string;
  toolCalls?: { callId: string; name: string; arguments: string }[];
  searchCalls?: unknown;
  nativeSearch?: unknown;
  chatReasoning?: unknown;
  zhipuSearchObservation?: ZhipuSearchObservation;
  compacted?: boolean;
  mcpAudit?: McpAuditEvidence;
  desktop?: ReturnType<typeof readDesktopEvidence>;
  desktopImageAssembly?: DesktopImageFact;
  planFact?: PlanFact;
  guidance?: SessionGuidanceSource;
  antMailOrigin?: unknown;
} {
  const zhipuSearchObservation = zhipuSearchObservationOf(message);
  const audit = projectMcpImageAudit(message, mcpAuditRecord(message));
  const desktop = readDesktopEvidence(message);
  const assembly = desktopImageAssemblyOf(message);
  message = projectPersistedMessage(message);
  const record: Record<string, unknown> = {
    ts: known.createdAt,
    recordId: known.id,
    role: message.role,
    content:
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
  };
  if (known.guidance !== undefined) {
    const guidance = sessionGuidanceSourceSchema.parse(known.guidance);
    if (message.role !== "user" || source !== "user" || guidance.userRecordId !== known.id)
      throw new Error("指导来源必须附着于同一个原用户记录");
    record.guidance = guidance;
  }
  if (message.role === "user") {
    assertUserFileAnchor(message, known.id);
    if (message.files !== undefined) record.files = message.files;
    const antMailOrigin = source === "user" ? encodeAntMailOrigin(message, known.id) : undefined;
    if (antMailOrigin !== undefined) record.antMailOrigin = antMailOrigin;
  }
  if (audit !== undefined) record.mcpAudit = audit;
  if (desktop !== undefined) record.desktop = desktop;
  if (assembly !== undefined) {
    record.name = DESKTOP_IMAGE_ASSEMBLY_RECORD;
    record.content = `宿主图片已组装入模型请求（${assembly.width}×${assembly.height}）`;
    record.toolCallId = assembly.toolCallId;
    record.desktopImageAssembly = assembly;
  }
  const planFact = readPlanFact(message);
  if (planFact !== undefined) {
    if (planFact.sourceRecord.recordId !== known.id) throw new Error("计划事实与原记录ID不符");
    record.planFact = planFact;
  }
  if ((message.role === "user" || message.role === "tool") && message.contentParts !== undefined)
    record.contentParts = imageContentSchema.parse(message.contentParts);
  if (message.role === "tool") {
    record.toolCallId = message.toolCallId;
    record.name = message.name;
  }
  if (message.role === "assistant" && "toolCalls" in message && message.toolCalls !== undefined) {
    record.toolCalls = message.toolCalls;
  }
  if (
    message.role === "assistant" &&
    "searchCalls" in message &&
    message.searchCalls !== undefined
  ) {
    record.searchCalls = message.searchCalls;
  }
  if (message.role === "assistant" && message.nativeSearch !== undefined)
    record.nativeSearch = message.nativeSearch;
  if (message.role === "assistant" && message.chatReasoning !== undefined)
    record.chatReasoning = message.chatReasoning;
  if (
    (message.role === "assistant" || message.role === "system") &&
    zhipuSearchObservation !== undefined
  )
    record.zhipuSearchObservation = zhipuSearchObservation;
  if (source === "compaction-summary") record.compacted = true;
  return record as ReturnType<typeof recordOf>;
}
