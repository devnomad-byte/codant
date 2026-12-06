/**
 * V4A 补丁解析器：有界标记语法与上下文映射；零 IO。
 * 纯函数零 IO——标记行（*** Begin/End Patch、Add/Delete/Update/Move to、End of File）、
 * @@ 锚、+/-/空格 变更行；错误带行号；宽容（CRLF/标记前后空白/JSON 双层壳）。
 */

export interface UpdateChunk {
  /** @@ 锚文本（定位约束——须先出现锚再匹配 oldLines）。 */
  readonly anchor?: string;
  readonly oldLines: string[];
  readonly newLines: string[];
  /** 保留上下文的原正文与 terminator；容差仅用于定位。 */
  readonly contextLines: readonly { readonly oldIndex: number; readonly newIndex: number }[];
  readonly endOfFile: boolean;
}

export type PatchHunk =
  | { readonly kind: "add"; readonly path: string; readonly contents: string }
  | { readonly kind: "delete"; readonly path: string }
  | {
      readonly kind: "update";
      readonly path: string;
      readonly movePath?: string;
      readonly chunks: UpdateChunk[];
    };

export interface ParsedPatch {
  readonly hunks: PatchHunk[];
}

export interface PatchParseError {
  readonly line: number;
  /** Safe diagnostic text with no original patch body or path. */
  readonly message: string;
}

export function formatPatchParseError(error: PatchParseError): string {
  return `补丁无效（第 ${error.line} 行）：${error.message}`;
}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const EOF_MARKER = "*** End of File";
const MAX_PATCH_BYTES = 1024 * 1024;
const MAX_LINES = 32768;
const MAX_HUNKS = 256;
const MAX_CHUNKS = 4096;
const MAX_PATH_BYTES = 4096;
const MAX_TOTAL_PATH_BYTES = 32768;

function textFailure(text: string): string | undefined {
  if (text.length > MAX_PATCH_BYTES || Buffer.byteLength(text, "utf8") > MAX_PATCH_BYTES)
    return "补丁文本超过 1MiB UTF-8 上限";
  let rows = 0;
  let endedLine = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return "补丁文本不允许 NUL";
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return "补丁文本含不合法 Unicode";
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return "补丁文本含不合法 Unicode";
    if (code === 10 || code === 13) {
      rows += 1;
      if (code === 13 && text.charCodeAt(i + 1) === 10) i += 1;
      endedLine = true;
    } else endedLine = false;
    if (rows > MAX_LINES) return "补丁文本超过 32768 行上限";
  }
  if (rows + (endedLine ? 0 : 1) > MAX_LINES) return "补丁文本超过 32768 行上限";
  return undefined;
}

/** 解析 V4A 补丁文本；失败返回首个错误（带 1 起行号）。 */
export function parsePatch(raw: string): { hunks: PatchHunk[] } | { error: PatchParseError } {
  const rawFailure = textFailure(raw);
  if (rawFailure !== undefined) return { error: { line: 1, message: rawFailure } };
  const decoded = stripJsonShell(raw);
  const decodedFailure = textFailure(decoded);
  if (decodedFailure !== undefined) return { error: { line: 1, message: decodedFailure } };
  const text = normalize(decoded);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let cursor = 0;
  let pathBytes = 0;
  let chunkCount = 0;
  const acceptPath = (path: string): boolean => {
    const bytes = Buffer.byteLength(path, "utf8");
    pathBytes += bytes;
    return path.length > 0 && bytes <= MAX_PATH_BYTES && pathBytes <= MAX_TOTAL_PATH_BYTES;
  };

  // 头
  while (cursor < lines.length && lines[cursor]?.trim() === "") cursor += 1;
  if (lines[cursor]?.trim() !== BEGIN) {
    return { error: { line: cursor + 1, message: `补丁必须以 '${BEGIN}' 开始` } };
  }
  cursor += 1;

  const hunks: PatchHunk[] = [];
  let sawEnd = false;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    const trimmed = line.trim();
    if (trimmed === "") {
      cursor += 1;
      continue;
    }
    if (trimmed === END) {
      sawEnd = true;
      cursor += 1;
      break;
    }
    if (hunks.length >= MAX_HUNKS)
      return { error: { line: cursor + 1, message: "补丁超过 256 个文件操作上限" } };
    if (trimmed.startsWith(ADD)) {
      const path = trimmed.slice(ADD.length).trim();
      if (!acceptPath(path)) {
        return {
          error: { line: cursor + 1, message: "Add File 路径为空或超过 4KiB／累计 32KiB 上限" },
        };
      }
      cursor += 1;
      const body: string[] = [];
      while (cursor < lines.length && (lines[cursor] ?? "").startsWith("+")) {
        body.push((lines[cursor] ?? "").slice(1));
        cursor += 1;
      }
      hunks.push({ kind: "add", path, contents: body.map((line) => `${line}\n`).join("") });
      continue;
    }
    if (trimmed.startsWith(DELETE)) {
      const path = trimmed.slice(DELETE.length).trim();
      if (!acceptPath(path)) {
        return {
          error: { line: cursor + 1, message: "Delete File 路径为空或超过 4KiB／累计 32KiB 上限" },
        };
      }
      hunks.push({ kind: "delete", path });
      cursor += 1;
      continue;
    }
    if (trimmed.startsWith(UPDATE)) {
      const headerLine = cursor + 1;
      const path = trimmed.slice(UPDATE.length).trim();
      if (!acceptPath(path)) {
        return {
          error: { line: headerLine, message: "Update File 路径为空或超过 4KiB／累计 32KiB 上限" },
        };
      }
      cursor += 1;
      let movePath: string | undefined;
      if (!(lines[cursor] ?? "").startsWith(" ") && (lines[cursor] ?? "").trim().startsWith(MOVE)) {
        movePath = ((lines[cursor] ?? "").trim().slice(MOVE.length) ?? "").trim();
        if (!acceptPath(movePath)) {
          return {
            error: { line: cursor + 1, message: "Move to 路径为空或超过 4KiB／累计 32KiB 上限" },
          };
        }
        cursor += 1;
      }
      const chunks: UpdateChunk[] = [];
      let current:
        | {
            anchor?: string;
            anchorLine?: number;
            oldLines: string[];
            newLines: string[];
            contextLines: { oldIndex: number; newIndex: number }[];
            endOfFile: boolean;
          }
        | undefined;
      const flush = (): PatchParseError | undefined => {
        if (current === undefined) return;
        if (current.oldLines.length === 0 && current.newLines.length === 0)
          return {
            line: current.anchorLine ?? cursor + 1,
            message: "@@ 变更块须包含至少一行变更或上下文",
          };
        chunkCount += 1;
        if (chunkCount > MAX_CHUNKS)
          return { line: cursor + 1, message: "补丁超过 4096 个变更块上限" };
        chunks.push({
          ...(current.anchor !== undefined ? { anchor: current.anchor } : {}),
          oldLines: [...current.oldLines],
          newLines: [...current.newLines],
          contextLines: [...current.contextLines],
          endOfFile: current.endOfFile,
        });
        current = undefined;
      };
      while (cursor < lines.length) {
        const hunkLine = lines[cursor] ?? "";
        const hunkTrimmed = hunkLine.trim();
        // ASCII 空格是正文前缀；即使正文像控制标记也不能提前控流。
        if (hunkLine.startsWith(" ")) {
          current ??= { oldLines: [], newLines: [], contextLines: [], endOfFile: false };
          current.contextLines.push({
            oldIndex: current.oldLines.length,
            newIndex: current.newLines.length,
          });
          current.oldLines.push(hunkLine.slice(1));
          current.newLines.push(hunkLine.slice(1));
          cursor += 1;
          continue;
        }
        if (
          hunkTrimmed === END ||
          hunkTrimmed.startsWith(ADD) ||
          hunkTrimmed.startsWith(DELETE) ||
          hunkTrimmed.startsWith(UPDATE)
        ) {
          break;
        }
        if (hunkLine === "") {
          cursor += 1;
          continue;
        }
        if (hunkTrimmed === EOF_MARKER) {
          if (current === undefined) {
            return { error: { line: cursor + 1, message: "'*** End of File' 必须跟在变更行后" } };
          }
          current.endOfFile = true;
          const error = flush();
          if (error !== undefined) return { error };
          cursor += 1;
          continue;
        }
        if (hunkTrimmed === "@@" || hunkTrimmed.startsWith("@@ ")) {
          const error = flush();
          if (error !== undefined) return { error };
          current = {
            anchor: hunkTrimmed === "@@" ? "" : (hunkTrimmed.slice(3) ?? ""),
            anchorLine: cursor + 1,
            oldLines: [],
            newLines: [],
            contextLines: [],
            endOfFile: false,
          };
          cursor += 1;
          continue;
        }
        if (hunkLine.startsWith("-")) {
          current ??= { oldLines: [], newLines: [], contextLines: [], endOfFile: false };
          current.oldLines.push(hunkLine.slice(1));
          cursor += 1;
          continue;
        }
        if (hunkLine.startsWith("+")) {
          current ??= { oldLines: [], newLines: [], contextLines: [], endOfFile: false };
          current.newLines.push(hunkLine.slice(1));
          cursor += 1;
          continue;
        }
        return {
          error: { line: cursor + 1, message: "无法识别的补丁行，请以空格、+ 或 - 开头" },
        };
      }
      const error = flush();
      if (error !== undefined) return { error };
      if (chunks.length === 0 && movePath === undefined) {
        return {
          error: { line: headerLine, message: "Update File 缺少变更块（@@ 或 +/- 行）" },
        };
      }
      hunks.push({
        kind: "update",
        path,
        ...(movePath !== undefined ? { movePath } : {}),
        chunks,
      });
      continue;
    }
    return {
      error: { line: cursor + 1, message: `期望文件操作标记（Add/Delete/Update File）或 '${END}'` },
    };
  }
  if (!sawEnd) {
    return { error: { line: Math.max(1, lines.length), message: `缺少 '${END}'` } };
  }
  if (hunks.length === 0) {
    return { error: { line: 1, message: "补丁不含任何 hunk" } };
  }
  // 尾部只允许空白
  while (cursor < lines.length) {
    if ((lines[cursor] ?? "").trim() !== "") {
      return { error: { line: cursor + 1, message: `'${END}' 之后不允许内容` } };
    }
    cursor += 1;
  }
  return { hunks };
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** gpt-4.1 类问题宽容：补丁被 JSON 双层包装（{"patch":"*** Begin Patch…"}）时提取内层。 */
function stripJsonShell(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return text;
  try {
    const parsed = JSON.parse(trimmed) as { patch?: unknown };
    if (typeof parsed.patch === "string") return parsed.patch;
  } catch {
    // 非合法 JSON——按原文处理
  }
  return text;
}
