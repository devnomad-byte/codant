import { chatReasoningSchema } from "../context/chat-reasoning-schema.js";
import { nativeSearchSource } from "./native-search.js";
import type { BoundModel, ChatReasoningPayload, FinishReason } from "./types.js";

/** Only the completed original Chat response can establish replayable private content. */
export function captureChatReasoning(
  bound: BoundModel,
  endpoint: string,
  content: unknown,
  finish: FinishReason,
): ChatReasoningPayload | undefined {
  if (
    bound.wire !== "openai-chat-completions" ||
    (finish !== "stop" && finish !== "tool_use") ||
    typeof content !== "string"
  )
    return undefined;
  const source = nativeSearchSource(bound, endpoint);
  if (!source) return undefined;
  const parsed = chatReasoningSchema.safeParse({ version: 1, source, content });
  return parsed.success ? parsed.data : undefined;
}

/** A different provider, actual endpoint, request model or wire never receives this payload. */
export function replayChatReasoning(
  payload: ChatReasoningPayload | undefined,
  bound: BoundModel,
  endpoint: string,
): string | undefined {
  if (bound.wire !== "openai-chat-completions") return undefined;
  const source = nativeSearchSource(bound, endpoint);
  if (!source || payload === undefined) return undefined;
  try {
    const parsed = chatReasoningSchema.safeParse(payload);
    if (!parsed.success) return undefined;
    const original = parsed.data;
    return original.source.provider === source.provider &&
      original.source.endpoint === source.endpoint &&
      original.source.model === source.model
      ? original.content
      : undefined;
  } catch {
    return undefined; // Non-JSON runtime callers fall back to ordinary history.
  }
}
