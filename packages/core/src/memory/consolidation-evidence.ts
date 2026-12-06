import { estimateText } from "../context/estimate.js";
import {
  memoryEvidenceSchema,
  memoryEvidenceUnavailableSchema,
} from "../context/memory-evidence-schema.js";
import type { ModelTargetIdentity } from "../model/client.js";

export type MemoryEvidenceBinding = {
  readonly target?: ModelTargetIdentity;
  readonly preview: string;
  readonly available: boolean;
};

export function bindConsolidationEvidence(
  target?: ModelTargetIdentity,
  transcript?: string,
): MemoryEvidenceBinding {
  const preview = transcript === undefined ? undefined : consolidationEvidence(transcript);
  return Object.freeze({
    ...(target === undefined ? {} : { target }),
    preview:
      preview ??
      JSON.stringify(
        memoryEvidenceUnavailableSchema.parse({ kind: "memory-source-unavailable-v1" }),
      ),
    available: preview !== undefined,
  });
}

type Evidence = ReturnType<typeof memoryEvidenceSchema.parse>;

/** A smaller subset of the already-sent extraction view; never reconstructs raw source data. */
export function consolidationEvidence(transcript: string): string | undefined {
  const source = memoryEvidenceSchema.parse(JSON.parse(transcript));
  for (;;) {
    const view: Evidence = structuredClone(source);
    const counts = new Map<string, { calls: number; results: number }>();
    for (const record of view.records) {
      for (const call of record.toolCalls ?? []) {
        if (call.pairing.status !== "paired") continue;
        const item = counts.get(call.pairing.ref) ?? { calls: 0, results: 0 };
        item.calls += 1;
        counts.set(call.pairing.ref, item);
      }
      if (record.toolResult?.status === "paired") {
        const item = counts.get(record.toolResult.ref) ?? { calls: 0, results: 0 };
        item.results += 1;
        counts.set(record.toolResult.ref, item);
      }
    }
    for (const record of view.records) {
      for (const call of record.toolCalls ?? []) {
        if (call.pairing.status !== "paired") continue;
        const count = counts.get(call.pairing.ref);
        if (count?.calls !== 1 || count.results !== 1)
          call.pairing = { status: "counterpart_omitted" };
      }
      if (record.toolResult?.status === "paired") {
        const count = counts.get(record.toolResult.ref);
        if (count?.calls !== 1 || count.results !== 1)
          record.toolResult = { status: "counterpart_omitted" };
      }
    }
    const text = JSON.stringify(memoryEvidenceSchema.parse(view));
    if (estimateText(text) <= 900) return text;
    const firstUser = source.records.findIndex((record) => record.role === "user");
    if (source.records.length > 2) {
      const index = source.records.findIndex(
        (_record, i) => i !== firstUser && i !== source.records.length - 1,
      );
      if (index >= 0) {
        source.records.splice(index, 1);
        source.omittedRecords += 1;
        continue;
      }
    }
    const longest = source.records.reduce<(typeof source.records)[number] | undefined>(
      (best, record) =>
        best === undefined || record.contentPreview.length > best.contentPreview.length
          ? record
          : best,
      undefined,
    );
    if (longest !== undefined && longest.contentPreview.length > 0) {
      longest.contentPreview = longest.contentPreview.slice(
        0,
        Math.floor(longest.contentPreview.length / 2),
      );
      longest.contentTruncated = true;
      continue;
    }
    const removable = source.records.findIndex((_record, i) => i !== firstUser);
    if (removable < 0) return undefined;
    source.records.splice(removable, 1);
    source.omittedRecords += 1;
  }
}
