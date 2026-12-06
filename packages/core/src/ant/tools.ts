import { opendir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";

import { readBoundary, safeResolve } from "./read-boundary.js";
import type { ReadBoundary } from "./read-boundary.js";

import type { ToolSpec } from "../model/types.js";
import { compileToolGlob, compileToolRegex, ToolPatternError } from "./tool-pattern.js";
import type { ToolGlobMatcher } from "./tool-pattern.js";
import { MAX_TOOL_OUTPUT_BYTES, readToolText, toolOutput, ToolReadFailure } from "./tool-read.js";
import type { ToolReadBudget } from "./tool-read.js";
import type { FileVersion } from "./file-version.js";
import type {
  OriginalExecutionRead,
  OriginalExecutionReadObserver,
} from "./hunt-execution-types.js";
import type { McpAuditEvidence } from "./mcp-audit.js";
import type { PlanFact } from "../context/plan-fact-schema.js";
import type { DesktopToolReceipt } from "../desktop/tool-receipt.js";
import { memoryReadingEnabled, searchWorkspaceMemory } from "./memory-tools.js";
import { displayToolPath, normalizeToolPathArguments } from "./tool-path-encoding.js";
import { list_dir } from "./tool-list-dir.js";
import { TOOL_RESULT_LIMIT } from "./context-budget.js";
export { list_dir };

/** 只读工具四件（DDD06 §5）：零写入/零网络/零子进程；workspace 边界防穿越。 */
export interface ToolContext {
  readonly workspaceRoot: string;
  readonly originalReadFile?: OriginalExecutionReadObserver;
}

export interface ToolResult {
  readonly desktopReceipt?: DesktopToolReceipt;
  readonly planFact?: PlanFact;
  readonly mcpAudit?: McpAuditEvidence;
  readonly output: string;
  readonly mtimeMs?: number;
  readonly version?: FileVersion;
  readonly projectMemoryRead?: OriginalExecutionRead;
  readonly isError?: boolean;
  /** Internal edit failure marker, not a model or RPC field. */
  readonly doubt?: boolean;
  /** Internal read confirmation and resource ownership; never a model or RPC field. */
  readonly readFailure?: {
    readonly kind: "unavailable" | "unconfirmed";
    readonly cause: unknown;
    readonly confirmClose?: () => Promise<void>;
  };
}

export interface ScoutTool extends ToolSpec {
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>;
}

const MAX_READ_LINES = 2000;
const MAX_READ_PREFIX_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 256 * 1024;
const MAX_GREP_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_GREP_LINE_BYTES = 64 * 1024;
const MAX_GREP_HITS = 200;
const MAX_GLOB_ENTRIES = 500;
// Keep room for truncation and scan status notes within the model's tool result limit.
const MAX_GLOB_BODY_CHARS = TOOL_RESULT_LIMIT - 512;
const WALK_IGNORES = new Set(["node_modules", ".git", "dist", "build", ".next", "target"]);
const MAX_WALK_ENTRIES = 5000;

interface WalkState {
  truncated: boolean;
  unreadable?: boolean;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readUnavailable(error: unknown): boolean {
  return (
    !(error instanceof ToolReadFailure) &&
    ["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "")
  );
}

export const read_file: ScoutTool = {
  name: "read_file",
  description:
    "读取工作区内文本文件，返回行号与mtimeMs。输出含提示最多2000内容行/64KiB；扫描最多2MiB前缀，未读完会说明，超出前缀的offset报错。offset/limit须为正整数，path相对于工作区根。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对于工作区根的文件路径" },
      path_encoding: {
        type: "string",
        enum: ["json-base64"],
        description:
          "普通文件名必须省略此字段；只有工具返回的完整 codant-path-v1: 候选才可原样填 json-base64，不能自行编码或猜测。",
      },
      offset: { type: "number", description: "起始行号（1 起，可选）" },
      limit: { type: "number", description: "最多读取行数（可选）" },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const normalized = normalizeToolPathArguments(
      "read_file",
      typeof args === "string" ? args : JSON.stringify(args ?? {}),
    );
    if (!normalized.ok) return { output: normalized.error, isError: true };
    const parsed = parseArgs(normalized.args);
    const path = str(parsed.path);
    if (path === undefined) return { output: "错误：缺少 path 参数", isError: true };
    const displayPath = displayToolPath(path);
    const offset = parsed.offset === undefined ? 1 : parsed.offset;
    const limit = parsed.limit === undefined ? MAX_READ_LINES : parsed.limit;
    for (const [name, value] of [
      ["offset", offset],
      ["limit", limit],
    ]) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        return { output: `错误：${name}须为正的安全整数`, isError: true };
      }
    }
    if (typeof offset !== "number" || typeof limit !== "number") {
      return { output: "错误：offset/limit须为正整数", isError: true };
    }
    try {
      const boundary = await readBoundary(ctx.workspaceRoot);
      const abs = await safeResolve(boundary, path);
      if (abs === undefined)
        return { output: toolOutput(`错误：路径越出工作区（${displayPath}）`), isError: true };
      const info = await stat(abs);
      if (!info.isFile())
        return { output: toolOutput(`错误：不是文件（${displayPath}）`), isError: true };
      const observe = await ctx.originalReadFile?.(path, abs).catch(() => undefined);
      const file = await readToolText(abs, MAX_READ_PREFIX_BYTES, {
        remainingBytes: MAX_READ_PREFIX_BYTES + 1,
      });
      const allLines = file.text.split("\n");
      if (file.truncated && allLines.at(-1) === "") allLines.pop();
      if (file.truncated && offset > allLines.length) {
        return { output: "错误：2MiB扫描前缀尚未覆盖请求的起始行，文件未读完", isError: true };
      }
      const slice = allLines.slice(offset - 1, offset - 1 + Math.min(limit, MAX_READ_LINES));
      const text = slice.map((line, index) => `${offset + index}\t${line}`).join("\n");
      const notes: string[] = [];
      if (file.truncated) notes.push("文件读取已截断至2MiB前缀，文件未读完，末行可能不完整");
      if (
        !file.truncated &&
        offset - 1 + slice.length < allLines.length &&
        slice.length >= Math.min(limit, MAX_READ_LINES)
      ) {
        notes.push(`共 ${allLines.length} 行，仅显示 ${offset}-${offset - 1 + slice.length}`);
      }
      const output = toolOutput(text, notes);
      const proof =
        observe !== undefined &&
        offset === 1 &&
        slice.length === allLines.length &&
        !file.truncated &&
        BigInt(file.version.bytes) === file.version.size &&
        output === text &&
        output.length <= TOOL_RESULT_LIMIT &&
        createHash("sha256").update(file.text).digest("hex") === file.version.digest
          ? await observe(file.version).catch(() => undefined)
          : undefined;
      return {
        output,
        mtimeMs: file.mtimeMs,
        version: file.version,
        ...(proof === undefined ? {} : { projectMemoryRead: proof }),
      };
    } catch (error) {
      const missing =
        !(error instanceof ToolReadFailure) &&
        (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      return {
        output: toolOutput(
          `错误：文件不存在或不可读（${displayPath}）${missing ? "。可用 list_dir 逐级核实实际名称；特殊名称可复制对应的精确路径参数。" : ""}`,
        ),
        isError: true,
        readFailure: {
          kind: readUnavailable(error) ? "unavailable" : "unconfirmed",
          cause: error instanceof ToolReadFailure ? error.cause : error,
          ...(error instanceof ToolReadFailure && error.confirmClose !== undefined
            ? { confirmClose: error.confirmClose }
            : {}),
        },
      };
    }
  },
};

async function* walk(
  boundary: ReadBoundary,
  state: WalkState,
): AsyncGenerator<{ path: string; target: string }> {
  const queue: string[] = [boundary.logicalRoot];
  let count = 0;
  while (queue.length > 0) {
    const dir = queue.shift();
    if (dir === undefined) break;
    try {
      const target = await safeResolve(boundary, dir, true);
      if (target === undefined) continue;
      const entries = await opendir(target);
      for await (const entry of entries) {
        count += 1;
        if (count > MAX_WALK_ENTRIES) {
          state.truncated = true;
          return;
        }
        if (WALK_IGNORES.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          queue.push(full);
        } else if (entry.isFile()) {
          let fileTarget;
          try {
            fileTarget = await safeResolve(boundary, full);
          } catch (error) {
            if (!readUnavailable(error))
              throw error instanceof ToolReadFailure ? error : new ToolReadFailure(error);
            state.unreadable = true;
            continue;
          }
          if (fileTarget !== undefined) yield { path: full, target: fileTarget };
        }
      }
    } catch (error) {
      if (!readUnavailable(error))
        throw error instanceof ToolReadFailure ? error : new ToolReadFailure(error);
      if (dir === boundary.logicalRoot) throw error;
      state.unreadable = true;
      continue;
    }
  }
}

export const glob: ScoutTool = {
  name: "glob",
  description:
    "按通配模式列出工作区内文件（支持*、**、?与字符类；?按Unicode字符）。模式最多1KiB/4096指令，累计匹配工作预算20万状态，最多500个完整路径。未完成扫描会注明原因。",
  parameters: {
    type: "object",
    properties: { pattern: { type: "string", description: "如 src/**/*.ts" } },
    required: ["pattern"],
  },
  async execute(args, ctx) {
    const parsed = parseArgs(typeof args === "string" ? args : JSON.stringify(args ?? {}));
    const pattern = str(parsed.pattern);
    if (pattern === undefined) return { output: "错误：缺少 pattern 参数", isError: true };
    let matcher: ToolGlobMatcher;
    try {
      matcher = compileToolGlob(pattern);
    } catch (error) {
      return {
        output:
          error instanceof ToolPatternError ? `错误：${error.message}` : "错误：无效文件匹配模式",
        isError: true,
      };
    }
    try {
      const boundary = await readBoundary(ctx.workspaceRoot);
      const hits: string[] = [];
      const state: WalkState = { truncated: false };
      let outputChars = 0;
      let resultsTruncated = false;
      let matchingTruncated = false;
      let outputTruncated = false;
      for await (const file of walk(boundary, state)) {
        const rel = relative(boundary.logicalRoot, file.path).replace(/\\/g, "/");
        const matched = matcher.match(rel);
        if (matched === undefined) {
          matchingTruncated = true;
          break;
        }
        if (matched) {
          if (hits.length >= MAX_GLOB_ENTRIES) {
            resultsTruncated = true;
            break;
          }
          const pathChars = rel.length + (hits.length === 0 ? 0 : 1);
          if (outputChars + pathChars > MAX_GLOB_BODY_CHARS) {
            outputTruncated = true;
            break;
          }
          hits.push(rel);
          outputChars += pathChars;
        }
      }
      let output = hits.join("\n");
      if (hits.length === 0) {
        output = outputTruncated ? "（匹配路径过长，无法完整显示）" : "（本次扫描无匹配文件）";
      }
      if (resultsTruncated) output += "\n[结果已截断至 500 条]";
      if (outputTruncated)
        output += "\n[达到输出预算，未完成扫描。请缩小匹配模式或使用 list_dir 逐级定位]";
      if (matchingTruncated) output += "\n[已达匹配工作预算，未完成扫描]";
      if (state.truncated) output += "\n[已截断：达到 5000 目录项上限，未完成扫描]";
      if (state.unreadable) output += "\n[存在缺失或不可读条目，未完成扫描]";
      return { output };
    } catch {
      return { output: "错误：工作区不存在或不可读", isError: true };
    }
  },
};

export const grep: ScoutTool = {
  name: "grep",
  description:
    "逐行RE2非回溯正则搜索，返回path:line:text；模式最多1KiB/4096指令，可按glob过滤。最多200命中/64KiB输出，每文件扫描256KiB前缀，总读取4MiB；超长行、二进制前缀跳过，不完整扫描会说明。",
  parameters: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "RE2语法，Unicode字符；不支持环视/回溯引用，不回退JavaScript正则",
      },
      glob: { type: "string", description: "文件过滤模式，如 *.ts（可选）" },
    },
    required: ["pattern"],
  },
  async execute(args, ctx) {
    const parsed = parseArgs(typeof args === "string" ? args : JSON.stringify(args ?? {}));
    const pattern = str(parsed.pattern);
    if (pattern === undefined) return { output: "错误：缺少 pattern 参数", isError: true };
    let regex: ReturnType<typeof compileToolRegex>;
    try {
      regex = compileToolRegex(pattern);
    } catch (error) {
      return {
        output: error instanceof ToolPatternError ? `错误：${error.message}` : "错误：无效正则",
        isError: true,
      };
    }
    const filter = str(parsed.glob);
    let filterMatcher: ToolGlobMatcher | undefined;
    try {
      filterMatcher = filter === undefined ? undefined : compileToolGlob(filter, true);
    } catch (error) {
      return {
        output:
          error instanceof ToolPatternError ? `错误：${error.message}` : "错误：无效文件过滤模式",
        isError: true,
      };
    }
    const hits: string[] = [];
    let outputBytes = 0;
    const notes = new Set<string>();
    const budget: ToolReadBudget = { remainingBytes: MAX_GREP_TOTAL_BYTES };
    try {
      const boundary = await readBoundary(ctx.workspaceRoot);
      const state: WalkState = { truncated: false };
      for await (const file of walk(boundary, state)) {
        if (state.unreadable) notes.add("存在缺失或不可读条目，未完成扫描");
        const rel = relative(boundary.logicalRoot, file.path).replace(/\\/g, "/");
        if (filterMatcher !== undefined) {
          const matched = filterMatcher.match(rel);
          if (matched === undefined) {
            notes.add("已达匹配工作预算，未完成扫描");
            break;
          }
          if (!matched) continue;
        }
        if (budget.remainingBytes <= 1) {
          notes.add("总读取已达4MiB上限，未完成扫描");
          break;
        }
        let text: string;
        let truncated: boolean;
        try {
          const read = await readToolText(
            file.target,
            Math.min(MAX_GREP_FILE_BYTES, budget.remainingBytes - 1),
            budget,
          );
          truncated = read.truncated;
          if (truncated) notes.add("文件读取已截断，未完成扫描");
          if (truncated && budget.remainingBytes <= 1) notes.add("总读取已达4MiB上限，未完成扫描");
          if (read.text.includes("\0")) continue;
          text = read.text;
        } catch (error) {
          if (error instanceof ToolReadFailure) throw error;
          if (!readUnavailable(error)) throw new ToolReadFailure(error);
          notes.add("存在缺失或不可读文件，未完成扫描");
          continue;
        }
        const lines = text.split("\n");
        if (truncated) lines.pop();
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if (line === undefined) continue;
          if (Buffer.byteLength(line) > MAX_GREP_LINE_BYTES) {
            notes.add("跳过超过64KiB的超长行，未完成扫描");
            continue;
          }
          if (regex.test(line)) {
            const hit = `${rel}:${index + 1}:${Array.from(line).slice(0, 200).join("")}`;
            outputBytes += Buffer.byteLength(hit) + (hits.length > 0 ? 1 : 0);
            hits.push(hit);
            if (outputBytes > MAX_TOOL_OUTPUT_BYTES) {
              return { output: toolOutput(hits.join("\n"), [...notes]) };
            }
            if (hits.length >= MAX_GREP_HITS) {
              notes.add("已达200条命中上限");
              return { output: toolOutput(hits.join("\n"), [...notes]) };
            }
          }
        }
      }
      if (state.truncated) notes.add("已截断：达到5000目录项上限，未完成扫描");
      if (state.unreadable) notes.add("存在缺失或不可读条目，未完成扫描");
      return {
        output: toolOutput(hits.length === 0 ? "（本次扫描无命中）" : hits.join("\n"), [...notes]),
      };
    } catch (error) {
      if (error instanceof ToolReadFailure)
        return {
          output: toolOutput(hits.join("\n"), [...notes, "文件读取未确认，未完成扫描"]),
          isError: true,
          readFailure: {
            kind: "unconfirmed",
            cause: error.cause,
            ...(error.confirmClose === undefined ? {} : { confirmClose: error.confirmClose }),
          },
        };
      return { output: "错误：工作区不存在或不可读", isError: true };
    }
  },
};

export const SCOUT_TOOLS: readonly ScoutTool[] = [read_file, glob, grep, list_dir];

const TOOL_BY_NAME = new Map(SCOUT_TOOLS.map((tool) => [tool.name, tool]));

/** 白名单执法（N05）：未知工具名不执行，返回可读错误（模型可自纠）。 */
export async function executeScoutTool(
  name: string,
  args: string,
  ctx: ToolContext,
  onDispatch?: () => void,
): Promise<ToolResult> {
  const tool = TOOL_BY_NAME.get(name);
  if (tool === undefined) {
    return {
      output: `错误：未知工具 '${name}'。可用工具：${SCOUT_TOOLS.map((t) => t.name).join(", ")}`,
      isError: true,
    };
  }
  onDispatch?.();
  return tool.execute(args, ctx);
}

/** 工具规格（喂给模型的 tools 参数）。 */
/** DDD12：记忆检索工具（只读；渐进披露的第二层）。 */
export function memoryToolSpecs(): ToolSpec[] {
  return [
    {
      name: "memory_search",
      description:
        "检索蚁群的跨会话记忆（项目约定/用户偏好/历史教训）。query 至少 3 个字。返回最相关的记忆卡摘要。",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "检索词" } },
        required: ["query"],
      },
    },
    {
      name: "memory_read",
      description: "读取一张记忆卡的完整内容（title 来自 memory_search 结果）。",
      parameters: {
        type: "object",
        properties: { title: { type: "string", description: "记忆卡标题" } },
        required: ["title"],
      },
    },
  ];
}

/** DDD12：记忆工具执行（MemoryStore 适配；结果 ≤4KB 截断）。 */
export async function executeMemoryTool(
  name: string,
  args: string,
  store: {
    readonly readEnabled?: boolean;
    search?(
      query: string,
      scope?: string,
      limit?: number,
    ): Promise<{ card: { type: string; title: string; content: string }; score: number }[]>;
  },
  workspaceRoot?: string,
): Promise<string> {
  if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
  if (store.search === undefined) return "错误：记忆检索不可用";
  if (name === "memory_search") {
    const parsed = JSON.parse(args) as { query?: string };
    const query = parsed.query ?? "";
    if (query.trim().length === 0) return "错误：query 不能为空";
    const hits = await searchWorkspaceMemory(store, query, workspaceRoot, 5);
    if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
    if (hits.length === 0) return "没有匹配的记忆。";
    const lines = hits.map(
      (hit) => `[${hit.card.type}] ${hit.card.title}：${hit.card.content.slice(0, 120)}`,
    );
    return lines.join("\\n").slice(0, 4_096);
  }
  if (name === "memory_read") {
    const parsed = JSON.parse(args) as { title?: string };
    const title = (parsed.title ?? "").trim();
    if (title.length === 0) return "错误：title 不能为空";
    const hits = await searchWorkspaceMemory(store, title, workspaceRoot, 5);
    if (!memoryReadingEnabled(store)) return "模型记忆读取已关闭。";
    const target = hits.find(
      (hit) => hit.card.title.includes(title) || title.includes(hit.card.title),
    );
    if (target === undefined) return `没有找到标题含「${title}」的记忆。`;
    return target.card.content.slice(0, 4_096);
  }
  return `未知记忆工具 ${name}`;
}

export function scoutToolSpecs(): ToolSpec[] {
  return SCOUT_TOOLS.map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    parameters: tool.parameters,
  }));
}
