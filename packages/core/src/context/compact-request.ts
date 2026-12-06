import { z } from "zod";

import { ConfigError } from "../model/types.js";
import type { BoundModel, ModelRequest, NeutralMessage } from "../model/types.js";
import { estimateText, ITEM_LIMIT } from "./estimate.js";
import { buildRequestView } from "./request-view.js";
import { hasAntMailData, projectAntMailData } from "./ant-mail-context.js";
import { projectUserFileMessage } from "./user-file-view.js";

const record = z.strictObject({
  index: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant", "tool", "untrusted-data"]),
  content: z.string(),
  toolCalls: z
    .array(z.strictObject({ callId: z.string(), name: z.string(), arguments: z.string() }))
    .optional(),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
  search: z.string().optional(),
});
const fragment = z.strictObject({
  version: z.literal(1),
  source: z.literal("session-model-view"),
  omittedRecords: z.number().int().nonnegative(),
  latestUserIndex: z.number().int().nonnegative().optional(),
  instructions: z.string().optional(),
  history: z.array(record),
});
type CompactRecord = z.infer<typeof record>;

function boundedText(text: string): string {
  if (text.length <= 1500) return text;
  const head = text.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, "");
  const tail = text.slice(-500).replace(/^[\uDC00-\uDFFF]/u, "");
  return head + "\n[摘要输入已裁剪；原文保留，勿盲目重试已执行操作]\n" + tail;
}

/** A bounded data projection; source history and permissions never change here. */
export function buildCompactRequest(
  bound: Pick<BoundModel, "contextWindow" | "maxOutputTokens">,
  prompt: string,
  history: readonly NeutralMessage[],
  instructions?: string,
): ModelRequest {
  const requestBound = {
    contextWindow: bound.contextWindow,
    maxOutputTokens: Math.min(bound.maxOutputTokens ?? 2048, Math.floor(bound.contextWindow / 8)),
  };
  const latest = history.findLastIndex(
    (message) => message.role === "user" && !hasAntMailData(message),
  );
  const count = history.filter((message) => message.role !== "system").length;
  const serialize = (items: readonly CompactRecord[]): string =>
    JSON.stringify(
      fragment.parse({
        version: 1,
        source: "session-model-view",
        omittedRecords: count - items.length,
        ...(latest >= 0 ? { latestUserIndex: latest } : {}),
        ...(instructions !== undefined && instructions.length > 0 ? { instructions } : {}),
        history: [...items].sort((a, b) => a.index - b.index),
      }),
    );
  const projectPlain = (
    message: Exclude<NeutralMessage, { role: "system" }>,
    index: number,
    keepFileView = false,
  ) => {
    const mail = hasAntMailData(message);
    const text = mail
      ? (projectAntMailData(message)?.content ?? "")
      : typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) =>
              part.type === "text" ? part.text : `[图片已省略；类型 ${part.mime}；未解读像素]`,
            )
            .join("\n");
    return {
      index,
      role: mail ? "untrusted-data" : message.role,
      content: index === latest || mail || keepFileView ? text : boundedText(text),
      ...(message.role === "assistant" && message.toolCalls !== undefined
        ? {
            toolCalls: message.toolCalls.map((call) => ({
              callId: call.callId,
              name: call.name,
              arguments: boundedText(call.arguments),
            })),
          }
        : {}),
      ...(message.role === "assistant" && (message.searchCalls?.length ?? 0) > 0
        ? {
            search: boundedText(
              JSON.stringify(
                message.searchCalls?.map((call) => ({
                  action: call.action,
                  results: call.results?.map((result) => ({
                    url: result.url,
                    title: result.title,
                    snippet: result.snippet,
                    pageAge: result.pageAge,
                  })),
                  error: call.error,
                })),
              ),
            ),
          }
        : {}),
      ...(message.role === "tool" ? { toolCallId: message.toolCallId, name: message.name } : {}),
    } satisfies CompactRecord;
  };
  const project = (
    message: Exclude<NeutralMessage, { role: "system" }>,
    index: number,
    selected: readonly CompactRecord[],
  ): CompactRecord | undefined => {
    if (
      message.role !== "user" ||
      (message.files === undefined && message.fileAttachments === undefined)
    )
      return projectPlain(message, index);
    const projected = projectUserFileMessage(
      message,
      (candidate) =>
        estimateText(serialize([...selected, projectPlain(candidate, index, true)])) <= budget,
    );
    return projected === undefined ? undefined : projectPlain(projected, index, true);
  };
  // Ask the existing final budget boundary for its task capacity; do not duplicate its formula.
  const minimal = JSON.stringify({
    version: 1,
    source: "session-model-view",
    omittedRecords: count,
    history: [],
  });
  const capacity = buildRequestView({
    bound: requestBound,
    castePrompt: prompt,
    history: [{ role: "user", content: minimal }],
    tools: [],
  }).limits.task;
  const budget = Math.min(ITEM_LIMIT, capacity - 8);
  const selected: CompactRecord[] = [];
  const anchor = history[latest];
  if (anchor !== undefined && anchor.role !== "system") {
    const current = project(anchor, latest, selected);
    if (current === undefined)
      throw new ConfigError("最新用户文字及附件状态无法适配摘要预算，原历史保留");
    selected.push(current);
  }
  if (estimateText(serialize(selected)) > budget)
    throw new ConfigError("最新用户意图或压缩指令无法适配摘要预算，原历史保留");
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message === undefined || message.role === "system" || index === latest) continue;
    const entry = project(message, index, selected);
    if (entry === undefined) break;
    const candidate = [...selected, entry];
    if (estimateText(serialize(candidate)) > budget) break;
    selected.push(entry);
  }
  return buildRequestView({
    bound: requestBound,
    castePrompt: prompt,
    history: [{ role: "user", content: serialize(selected) }],
    tools: [],
  }).request;
}
