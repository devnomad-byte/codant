/**
 * 兵蚁审查的变更对照：给定可信备份 vs 当前，输出完整行级变化。
 * 读取或预算不满足时拒绝审查，不把残缺 diff 当成完整证据。
 */
import { readFile } from "node:fs/promises";
import { relative } from "node:path";

/** 单文件变更行数上限。 */
export const DIFF_MAX_LINES_PER_FILE = 500;
/** 完整 diff 总字符上限（含文件头和分隔符）。 */
export const DIFF_MAX_TOTAL_CHARS = 50_000;

export interface ChangedFile {
  readonly absPath: string;
  readonly backupPath?: string;
}

/** 移除相同前后缀，保留整个变化中段的顺序、重复次数和末尾换行。 */
export function diffLines(
  before: string,
  after: string,
  { includeLineEndings = false }: { includeLineEndings?: boolean } = {},
): string[] {
  const lines = (text: string): string[] => {
    if (includeLineEndings) return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
    return text === "" ? [] : text.split("\n");
  };
  const oldLines = lines(before);
  const newLines = lines(after);
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start])
    start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    ...oldLines.slice(start, oldEnd).map((line) => `- ${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+ ${line}`),
  ];
}

/** 汇总完整文本和文件存在性变化；只有真实无变化才返回 undefined。 */
export async function buildChangeDiff(
  changed: ReadonlyMap<string, { backupPath?: string }>,
  workspaceRoot: string,
): Promise<string | undefined> {
  if (changed.size === 0) return undefined;
  const sections: string[] = [];
  let total = 0;
  for (const [absPath, meta] of changed) {
    const current = await readFile(absPath, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (current === undefined && meta.backupPath === undefined) {
      throw new Error(`审查基线不可用：${absPath}`);
    }
    const before = meta.backupPath !== undefined ? await readFile(meta.backupPath, "utf8") : "";
    const lines = diffLines(before, current ?? "");
    const change =
      current === undefined ? " (deleted)" : meta.backupPath === undefined ? " (created)" : "";
    if (lines.length === 0 && change === "") continue;
    if (lines.length > DIFF_MAX_LINES_PER_FILE) {
      throw new Error(`完整审查 diff 超过单文件 ${DIFF_MAX_LINES_PER_FILE} 行：${absPath}`);
    }
    const relPath = relative(workspaceRoot, absPath).replaceAll("\\", "/");
    const section = `--- ${relPath}${change} ---\n${lines.join("\n")}`;
    total += section.length + (sections.length > 0 ? 2 : 0);
    if (total > DIFF_MAX_TOTAL_CHARS) {
      throw new Error(`完整审查 diff 超过 ${DIFF_MAX_TOTAL_CHARS} 字符`);
    }
    sections.push(section);
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
