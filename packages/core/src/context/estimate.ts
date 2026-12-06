import type { NeutralMessage } from "../model/types.js";
import type { UserContent } from "../model/image.js";
import { userFileProjectionText } from "./user-file-projection.js";
import { privateToolTokens } from "../model/tool-continuation.js";

/** Local estimates, not tokenizer counts or a vendor image-cost upper bound. */
export const IMAGE_ESTIMATE = 4096;
export const ITEM_LIMIT = 10_000;

export function estimateText(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 3);
}

export function estimateContent(content: UserContent): number {
  if (typeof content === "string") return estimateText(content);
  return content.reduce(
    (total, part) => total + (part.type === "image" ? IMAGE_ESTIMATE : estimateText(part.text)),
    0,
  );
}

export function estimateMessage(message: NeutralMessage): number {
  let cost =
    8 +
    (message.role === "user" ? estimateContent(message.content) : estimateText(message.content));
  if (message.role === "assistant") {
    cost += privateToolTokens(message);
    if (message.nativeSearch !== undefined)
      cost += estimateText(JSON.stringify(message.nativeSearch));
    if (message.chatReasoning !== undefined)
      cost += estimateText(JSON.stringify(message.chatReasoning));
    for (const call of message.toolCalls ?? [])
      cost += estimateText(call.name) + estimateText(call.arguments);
    if (message.searchCalls !== undefined)
      cost += estimateText(
        JSON.stringify(
          message.searchCalls.map((call) => ({
            action: call.action,
            results: call.results,
            error: call.error,
          })),
        ),
      );
  }
  if ((message.role === "user" || message.role === "tool") && message.contentParts !== undefined)
    cost += message.contentParts.filter((part) => part.type === "imageRef").length * IMAGE_ESTIMATE;
  if (message.role === "user" && message.files !== undefined) {
    const original = cost;
    const extra =
      message.fileAttachments === undefined
        ? estimateText(JSON.stringify({ files: message.files, status: "unconfirmed" }))
        : estimateText(userFileProjectionText(message.fileAttachments));
    const images =
      (message.contentParts?.filter((part) => part.type === "imageRef").length ?? 0) +
      (typeof message.content === "string"
        ? 0
        : message.content.filter((part) => part.type === "image").length);
    // Local context pressure counts a bounded model projection, never the full raw attachment store.
    cost = Math.max(
      original,
      Math.min(original + extra + 1, 8 + ITEM_LIMIT + images * IMAGE_ESTIMATE),
    );
  }
  if (message.role === "tool")
    cost += estimateText(message.name) + (message.images?.length ?? 0) * IMAGE_ESTIMATE;
  return cost;
}

export function withinItemLimit(message: NeutralMessage): boolean {
  if (message.role === "user") {
    if (typeof message.content === "string") return estimateText(message.content) <= ITEM_LIMIT;
    return message.content.every(
      (part) => part.type === "image" || estimateText(part.text) <= ITEM_LIMIT,
    );
  }
  return estimateMessage(message) <= ITEM_LIMIT;
}
