import { SessionModelHistory, invalidSessionModelHistory } from "./session-model-history.js";
import type { RecoveredSessionModel } from "./session-model-history.js";
import { join } from "node:path";
import { ConfigError } from "../model/types.js";
import { modelViewReferenceSchema } from "../context/model-view-schema.js";
import type { AdoptedModelViewReference } from "../context/model-view-schema.js";
import type { ModelViewFiles } from "./model-view.js";
import { HistorySource } from "./history-source.js";

/** Preserve the original failure and the same source when its close remains unconfirmed. */
export async function closeModelHistorySource(
  source: HistorySource,
  primary?: { readonly error: unknown },
): Promise<void> {
  try {
    await source.close();
  } catch (close) {
    throw Object.assign(
      new AggregateError(
        primary === undefined ? [close] : [primary.error, close],
        "会话历史关闭未确认，原历史保留",
        { cause: primary === undefined ? close : primary.error },
      ),
      { historySource: source },
    );
  }
}

export function parseModelHistoryRecord(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    if (/"name"\s*:\s*"codant_session_model/u.test(line)) throw invalidSessionModelHistory();
    if (
      /"guidance"\s*:|"name"\s*:\s*"codant_guidance_adoption"|"name"\s*:\s*"codant_user_file_attachments|"files"\s*:/u.test(
        line,
      )
    )
      throw new ConfigError("原指导或附件JSON损坏，原历史保留，未恢复模型", { cause: error });
    if (/"role"\s*:\s*"system"/u.test(line) && /"name"\s*:\s*"codant_model_view"/u.test(line))
      return { role: "system", name: "codant_model_view", broken: error };
    return undefined;
  }
}
/** Keep the adopted view's tail only; all previous raw bytes remain scanned and available. */
export async function captureModelHistory(
  dir: string,
  id: string,
  files?: ModelViewFiles,
): Promise<{
  source: HistorySource;
  records: unknown[];
  selected: Map<number, unknown>;
  first: unknown;
  context: unknown;
  brokenContext: boolean;
  hasGuidance: boolean;
  nonempty: boolean;
  adoptions: AdoptedModelViewReference[];
  legacyCompactCount: number;
  modelSelection?: RecoveredSessionModel;
}> {
  const source = await HistorySource.open(join(dir, id + ".jsonl"), files);
  const modelHistory = new SessionModelHistory(id);
  const records: unknown[] = [],
    selected = new Map<number, unknown>(),
    adoptions: AdoptedModelViewReference[] = [];
  let first: unknown,
    context: unknown,
    brokenContext = false,
    hasGuidance = false,
    nonempty = false,
    legacyCompactCount = 0;
  let modern = false,
    boundary = 0;
  try {
    for await (const line of source.lines()) {
      if (!line.raw.trim()) continue;
      const value = parseModelHistoryRecord(line.raw);
      modelHistory.accept(value);
      if (!nonempty) first = value;
      nonempty = true;
      const row =
        typeof value === "object" && value !== null
          ? (value as Record<string, unknown>)
          : undefined;
      hasGuidance ||=
        row !== undefined && ("guidance" in row || row.name === "codant_guidance_adoption");
      if (row?.role === "system" && row.name === "codant_session_context") context = row;
      if (row === undefined && /"name"\s*:\s*"codant_session_context/u.test(line.raw))
        brokenContext = true;
      if (row?.role === "system" && row.name === "codant_model_view") {
        modern = true;
        boundary = line.start;
        const parsed = modelViewReferenceSchema.safeParse(
          Object.fromEntries(
            Object.entries(row).filter(([key]) => !["ts", "role", "name"].includes(key)),
          ),
        );
        if (parsed.success && parsed.data.sessionId === id) {
          legacyCompactCount++;
          if (parsed.data.version === 2) adoptions.push(parsed.data);
        }
      } else if (row?.role === "user" && row.compacted === true) {
        legacyCompactCount++;
        // Legacy compaction summaries are explicit recovery boundaries too.
        if (!modern) boundary = line.start;
      }
    }
    let retained = 0;
    for await (const line of source.lines()) {
      if (line.start < boundary || !line.raw.trim()) continue;
      retained += line.end - line.start;
      if (retained > 64 * 1024 * 1024)
        throw new ConfigError("已采用模型视图及后续原消息超过64MiB，保留原文，未静默截断恢复");
      const value = parseModelHistoryRecord(line.raw);
      records.push(value);
      selected.set(line.start, value);
    }
    const modelSelection = modelHistory.snapshot();
    return {
      source,
      records,
      selected,
      first,
      context,
      brokenContext,
      hasGuidance,
      nonempty,
      adoptions,
      legacyCompactCount,
      ...(modelSelection === undefined ? {} : { modelSelection }),
    };
  } catch (error) {
    await closeModelHistorySource(source, { error });
    throw error;
  }
}
