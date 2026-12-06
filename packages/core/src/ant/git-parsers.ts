import { MAX_TOOL_OUTPUT_BYTES, toolOutput } from "./tool-read.js";

export interface GitStatusFile {
  readonly path: string;
  readonly originalPath?: string;
  readonly index: string;
  readonly worktree: string;
  readonly state: "staged" | "unstaged" | "untracked" | "conflict";
}
export interface GitStatusResult {
  readonly branch: string;
  readonly detached: boolean;
  readonly unborn: boolean;
  readonly ahead?: number;
  readonly behind?: number;
  readonly files: readonly GitStatusFile[];
}
export interface GitLogEntry {
  readonly sha: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
}

/** Complete machine records only; a partial capture is never a complete result. */
export function gitFields(text: string, limit = 20_001): string[] {
  if (text === "") return [];
  if (!text.endsWith("\0")) throw new Error("Git机器记录缺少完整结束标记");
  const fields = text.slice(0, -1).split("\0");
  if (fields.length > limit) throw new Error("Git机器记录数量超过本次有界读取容量");
  return fields;
}

export function parseGitStatus(text: string): GitStatusResult {
  const records = gitFields(text);
  const header = records.shift();
  if (header === undefined || !header.startsWith("## ")) throw new Error("Git状态缺少分支头");
  const info = header.slice(3);
  const unborn = /^(No commits yet on |Initial commit on )/.test(info);
  const detached = info === "HEAD (no branch)";
  const branch = detached
    ? "(detached)"
    : info.replace(/^(No commits yet on |Initial commit on )/, "").split("...")[0];
  if (branch === undefined || branch === "" || /[\r\n]/.test(branch))
    throw new Error("Git分支头无效");
  const aheadText = /\[.*\bahead (\d+)/.exec(info)?.[1];
  const behindText = /\[.*\bbehind (\d+)/.exec(info)?.[1];
  const ahead = aheadText === undefined ? undefined : Number(aheadText);
  const behind = behindText === undefined ? undefined : Number(behindText);
  if (
    (ahead !== undefined && !Number.isSafeInteger(ahead)) ||
    (behind !== undefined && !Number.isSafeInteger(behind))
  )
    throw new Error("Git分支领先/落后数量无效");
  const files: GitStatusFile[] = [];
  const conflicts = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? "";
    const xy = record.slice(0, 2),
      path = record.slice(3);
    if (
      record[2] !== " " ||
      path === "" ||
      (!/^[ MTADRCU]{2}$/.test(xy) && xy !== "??") ||
      (xy.includes("U") && !conflicts.has(xy)) ||
      xy === "  "
    )
      throw new Error("Git文件状态记录无效");
    let originalPath: string | undefined;
    if (xy.includes("R") || xy.includes("C")) {
      originalPath = records[++i];
      if (originalPath === undefined || originalPath === "")
        throw new Error("Git重命名缺少完整原路径");
    }
    files.push({
      path,
      index: xy[0] ?? "",
      worktree: xy[1] ?? "",
      state: conflicts.has(xy)
        ? "conflict"
        : xy === "??"
          ? "untracked"
          : xy[0] !== " "
            ? "staged"
            : "unstaged",
      ...(originalPath === undefined ? {} : { originalPath }),
    });
    if (files.length > 10_000) throw new Error("Git文件状态超过本次有界读取容量");
  }
  return {
    branch,
    detached,
    unborn,
    files,
    ...(ahead === undefined ? {} : { ahead }),
    ...(behind === undefined ? {} : { behind }),
  };
}

export function parseGitLog(text: string, count: number): GitLogEntry[] {
  const fields = gitFields(text, count * 4);
  if (fields.length % 4 !== 0) throw new Error("Git提交记录不完整");
  const entries: GitLogEntry[] = [];
  for (let i = 0; i < fields.length; i += 4) {
    const sha = fields[i] ?? "",
      author = fields[i + 1] ?? "",
      date = fields[i + 2] ?? "",
      message = fields[i + 3] ?? "";
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) || date === "" || /[\r\n]/.test(date))
      throw new Error("Git提交记录字段无效");
    entries.push({ sha, author, date, message });
  }
  return entries;
}

/** line-porcelain repeats metadata for each line; final column, never the source column. */
export function renderGitBlame(text: string): string {
  if (text === "") return "（文件为空，无行级归属）";
  if (!text.endsWith("\n")) throw new Error("Git行级归属记录不完整");
  const rendered: string[] = [];
  const authors = new Map<string, number>();
  let current:
    | { sha: string; finalLine: number; author?: string; filename: boolean; summary: boolean }
    | undefined;
  for (const line of text.slice(0, -1).split("\n")) {
    if (current === undefined) {
      const header = /^([0-9a-f]{40}|[0-9a-f]{64}) ([1-9]\d*) ([1-9]\d*)(?: ([1-9]\d*))?$/.exec(
        line,
      );
      if (
        header === null ||
        !Number.isSafeInteger(Number(header[2])) ||
        !Number.isSafeInteger(Number(header[3])) ||
        (header[4] !== undefined && !Number.isSafeInteger(Number(header[4]))) ||
        Number(header[3]) !== rendered.length + 1
      )
        throw new Error("Git行级归属头/最终行号无效");
      current = {
        sha: header[1] ?? "",
        finalLine: Number(header[3]),
        filename: false,
        summary: false,
      };
    } else if (line.startsWith("\t")) {
      if (current.author === undefined || !current.filename || !current.summary)
        throw new Error("Git行级归属缺少完整作者/文件/摘要");
      rendered.push(
        String(current.finalLine) +
          " " +
          current.sha.slice(0, 8) +
          " " +
          JSON.stringify(current.author),
      );
      authors.set(current.author, (authors.get(current.author) ?? 0) + 1);
      current = undefined;
    } else {
      if (!/^[a-z][a-z-]*(?: .*|)$/.test(line)) throw new Error("Git行级归属元数据无效");
      if (line.startsWith("author ")) current.author = line.slice(7);
      if (line.startsWith("filename ")) current.filename = true;
      if (line.startsWith("summary ")) current.summary = true;
    }
  }
  if (current !== undefined) throw new Error("Git行级归属末记录未完成");
  const body = rendered.join("\n");
  if (Buffer.byteLength(body) <= MAX_TOOL_OUTPUT_BYTES) return body;
  const summary = [...authors]
    .sort((a, b) => b[1] - a[1])
    .map(([author, lines]) => JSON.stringify(author) + ": " + String(lines) + " 行")
    .join("\n");
  return toolOutput(
    "[完整已捕获记录的作者摘要；正文已省略，共 " + String(rendered.length) + " 行]\n" + summary,
  );
}
