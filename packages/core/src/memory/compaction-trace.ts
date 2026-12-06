import { createHash } from "node:crypto";
import type { NeutralMessage } from "../model/types.js";

/** Per-side serialized diagnostic envelope limit, in UTF-16 code units. */
export const TRACE_MAX_CHARS = 200_000;

export interface TraceViewInfo {
  readonly viewHash: string;
  readonly messageCount: number;
  readonly omissions: {
    readonly truncatedText: number;
    readonly imageParts: number;
    readonly searchCalls: number;
    readonly toolArguments: number;
    readonly toolResults: number;
  };
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Selected diagnostic fields only; the hash covers the complete supplied IR. */
export function projectCompactionTrace(history: readonly NeutralMessage[]): {
  preview: string;
  info: TraceViewInfo;
} {
  const viewHash = hash(JSON.stringify(history));
  const omissions = {
    truncatedText: 0,
    imageParts: 0,
    searchCalls: 0,
    toolArguments: 0,
    toolResults: 0,
  };
  const messages = history.map((message) => {
    if (message.role === "tool") {
      omissions.toolResults += 1;
      return { role: message.role, toolCallId: message.toolCallId, name: message.name };
    }
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => {
              if (part.type === "text") return part.text;
              omissions.imageParts += 1;
              return `[图片已省略：${part.mime}]`;
            })
            .join("\n");
    if (text.length > 2_000) omissions.truncatedText += 1;
    const content = text.slice(0, 2_000).replace(/[\uD800-\uDBFF]$/u, "");
    if (message.role !== "assistant") return { role: message.role, content };
    omissions.searchCalls += message.searchCalls?.length ?? 0;
    omissions.toolArguments += message.toolCalls?.length ?? 0;
    return {
      role: message.role,
      content,
      ...(message.toolCalls !== undefined
        ? {
            toolCalls: message.toolCalls.map((call) => ({ callId: call.callId, name: call.name })),
          }
        : {}),
    };
  });
  return {
    preview: JSON.stringify(messages),
    info: { viewHash, messageCount: history.length, omissions },
  };
}

/** Keep the outer JSON complete. The preview prefix is explicitly non-replayable. */
export function encodeCompactionTrace(
  preview: string,
  diagnostic?: { sourceSnapshot: string; view: TraceViewInfo },
): string {
  const fixed = {
    version: 1,
    kind: diagnostic === undefined ? "legacy-preview" : "diagnostic-preview",
    replayable: false,
    previewFormat: diagnostic === undefined ? "text-prefix" : "json-prefix",
    previewOriginalChars: preview.length,
    ...(diagnostic === undefined
      ? {
          view: { algorithm: "sha256-text-v1", hash: hash(preview) },
          fieldOmissions: "unknown",
        }
      : {
          sourceSnapshot: diagnostic.sourceSnapshot,
          view: {
            algorithm: "sha256-json-v1",
            hash: diagnostic.view.viewHash,
            messageCount: diagnostic.view.messageCount,
          },
          fieldOmissions: diagnostic.view.omissions,
        }),
  };
  const encode = (length: number): string => {
    let end = length;
    if (
      end > 0 &&
      /[\uD800-\uDBFF]/u.test(preview[end - 1] ?? "") &&
      /[\uDC00-\uDFFF]/u.test(preview[end] ?? "")
    )
      end -= 1;
    return JSON.stringify({
      ...fixed,
      storageTruncated: end < preview.length,
      preview: preview.slice(0, end),
    });
  };
  if (encode(0).length > TRACE_MAX_CHARS) throw new Error("压缩诊断元信息超保存上限，未写入trace");
  let low = 0,
    high = preview.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encode(middle).length <= TRACE_MAX_CHARS) low = middle;
    else high = middle - 1;
  }
  return encode(low);
}
