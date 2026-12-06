import type { WorkspaceDiffDecodedRecord } from "./workspace-diff-decoder.js";

export type WorkspaceDiffStats =
  | { readonly kind: "text"; readonly added: number; readonly deleted: number }
  | { readonly kind: "binary" | "metadata-only" | "unknown"; readonly reason: string };

export interface WorkspaceDiffStatsSummary {
  readonly records: number;
  readonly added: number;
  readonly deleted: number;
  readonly text: number;
  readonly binary: number;
  readonly metadataOnly: number;
  readonly unknown: number;
}

const cached = new WeakMap<WorkspaceDiffDecodedRecord, WorkspaceDiffStats>();
const unknown = (reason: string): WorkspaceDiffStats => ({ kind: "unknown", reason });

/** Only consume complete records emitted after the common decoder has verified their hashes. */
export function deriveWorkspaceDiffStats(record: WorkspaceDiffDecodedRecord): WorkspaceDiffStats {
  const previous = cached.get(record);
  if (previous !== undefined) return previous;
  const result = derive(record);
  cached.set(record, result);
  return result;
}

function derive(record: WorkspaceDiffDecodedRecord): WorkspaceDiffStats {
  const { metadata, patch } = record;
  if (!metadata.complete || metadata.conflicted)
    return unknown(metadata.reason ?? "原差异不完整或仍有冲突，行数未确认。");
  if (metadata.status === "equal") return { kind: "metadata-only", reason: "原内容已确认相等。" };
  if (metadata.metadataOnly === true)
    return { kind: "metadata-only", reason: "此记录只提供元数据，没有源文件文本差异。" };
  if (
    [metadata.from.kind, metadata.to.kind].some((kind) =>
      ["gitlink", "symlink", "unsupported"].includes(kind),
    )
  )
    return { kind: "metadata-only", reason: "链接或子模块变化不作为源文件文本行数。" };
  if (metadata.comparison === undefined || patch === undefined)
    return unknown("尚无完整且已校验的原patch。");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(patch);
  } catch {
    return unknown("原patch不是UTF8文本，保留完整原字节。");
  }
  if (text === "" && metadata.comparison.equal)
    return { kind: "metadata-only", reason: "原始字节相等。" };
  let oldRemaining = 0,
    newRemaining = 0,
    added = 0,
    deleted = 0,
    hunks = 0;
  let binary = false,
    metadataChange = false;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string;
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith("\\ No newline at end of file")) continue;
      if (line.startsWith("+")) {
        newRemaining--;
        added++;
      } else if (line.startsWith("-")) {
        oldRemaining--;
        deleted++;
      } else if (line.startsWith(" ")) {
        oldRemaining--;
        newRemaining--;
      } else return unknown("原patch的hunk正文不完整，不能确认增删行数。");
      if (oldRemaining < 0 || newRemaining < 0) return unknown("原patch正文超过hunk声明范围。");
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/u.exec(line);
    if (hunk !== null) {
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
      if (![oldRemaining, newRemaining].every(Number.isSafeInteger))
        return unknown("原patch行数声明无效。");
      hunks++;
      continue;
    }
    if (line === "GIT binary patch" || /^Binary files .* differ$/u.test(line)) {
      binary = true;
      continue;
    }
    if (binary) continue;
    if (/^(?:new file mode|deleted file mode|old mode|new mode) /u.test(line)) {
      metadataChange = true;
      continue;
    }
    if (
      /^(?:diff --git |index |--- |\+\+\+ |similarity index |dissimilarity index |rename from |rename to |copy from |copy to )/u.test(
        line,
      ) ||
      line === "\\ No newline at end of file" ||
      (index === lines.length - 1 && line === "")
    )
      continue;
    return unknown("原patch包含未识别内容，完整正文仍可查看。");
  }
  if (oldRemaining !== 0 || newRemaining !== 0) return unknown("原patch在hunk结束前截尾。");
  if (binary) return { kind: "binary", reason: "二进制文件没有文本增删行数。" };
  if (hunks > 0) return { kind: "text", added, deleted };
  return metadataChange
    ? { kind: "metadata-only", reason: "空文件或模式变化，没有文本hunk。" }
    : unknown("原patch没有可确认的文本hunk。");
}

/** Summaries are explicitly over loaded records, never an estimate for missing pages. */
export function summarizeWorkspaceDiffStats(
  records: readonly WorkspaceDiffDecodedRecord[],
): WorkspaceDiffStatsSummary {
  const summary = {
    records: records.length,
    added: 0,
    deleted: 0,
    text: 0,
    binary: 0,
    metadataOnly: 0,
    unknown: 0,
  };
  for (const record of records) {
    const stats = deriveWorkspaceDiffStats(record);
    if (stats.kind === "text") {
      summary.added += stats.added;
      summary.deleted += stats.deleted;
      summary.text++;
    } else if (stats.kind === "metadata-only") summary.metadataOnly++;
    else summary[stats.kind]++;
  }
  return summary;
}
