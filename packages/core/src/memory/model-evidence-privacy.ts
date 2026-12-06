import { TaskHistoryEncodedPathRedactor } from "../ant/task-history-encoded-path.js";
import { memoryFailureEvidenceSchema } from "../context/memory-evidence-schema.js";
import type { MemoryCard } from "./store.js";

/** Redact only derived model views; the source and its identity remain unchanged. */
export function redactMemoryPaths(text: string): string {
  return new TaskHistoryEncodedPathRedactor().push(text, true);
}

export function hasHiddenMemoryPath(text: string): boolean {
  return text.includes("[REDACTED_PATH]") || redactMemoryPaths(text) !== text;
}

export function memoryCardPreview(card: MemoryCard): { text: string; protected: boolean } {
  const hiddenId = hasHiddenMemoryPath(card.id);
  const hidden = hiddenId || hasHiddenMemoryPath(card.title) || hasHiddenMemoryPath(card.content);
  return {
    protected: hidden,
    text: JSON.stringify({
      id: hiddenId ? null : card.id,
      type: card.type,
      manual: card.manual,
      status: card.status ?? "active",
      title: redactMemoryPaths(card.title),
      contentPreview: redactMemoryPaths(card.content.slice(0, 150)),
      contentTruncated: card.content.length > 150 || hidden,
      ...(hidden ? { contentRedacted: true } : {}),
    }),
  };
}

export function memoryFailurePreview(input: { title: string; failure: string }) {
  const report = memoryFailureEvidenceSchema.parse(input);
  return {
    ...report,
    titlePreview: redactMemoryPaths(report.titlePreview),
    failurePreview: redactMemoryPaths(report.failurePreview),
    titleTruncated: report.titleTruncated || hasHiddenMemoryPath(report.titlePreview),
    failureTruncated: report.failureTruncated || hasHiddenMemoryPath(report.failurePreview),
  };
}
