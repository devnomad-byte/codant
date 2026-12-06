import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { readToolText } from "./tool-read.js";
import {
  projectDocConfigSchema,
  projectDocFilenamesSchema,
} from "../context/project-doc-config.js";

/** AGENTS.md 层级发现（Codex agents_md.rs 同款三步，DDD06 §4）。 */
export const AGENTS_MD_FILENAME = "AGENTS.md";
export const AGENTS_OVERRIDE_FILENAME = "AGENTS.override.md";
const SEPARATOR = "\n\n--- project-doc ---\n\n";
const MAX_PROJECT_DOC_BYTES = 40_000;
const MAX_PROJECT_DOC_LAYERS = 128;
const TRUNCATION_NOTICE = "\n\n[project-doc 已截断，部分指令未加载]";

export interface ProjectDocConfig {
  readonly rootMarkers: readonly string[];
  readonly fallbackFilenames: readonly string[];
}

export const DEFAULT_PROJECT_DOC_CONFIG: ProjectDocConfig = projectDocConfigSchema.parse({});

export interface ProjectDoc {
  readonly content: string;
  readonly files: readonly string[];
  readonly truncated: boolean;
}

function validateFilenames(names: readonly string[]): void {
  if (!projectDocFilenamesSchema.safeParse(names).success)
    throw new Error("项目指令文件名配置必须在16项以内且只含不超过255字节的简单文件名");
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw new Error("无法检查项目指令路径");
  }
}

async function canonicalProjectPath(path: string, root?: string): Promise<string> {
  let target: string;
  try {
    target = await realpath(path);
  } catch {
    throw new Error("无法解析项目指令路径");
  }
  if (root !== undefined) {
    const pathFromRoot = relative(root, target);
    if (isAbsolute(pathFromRoot) || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`)) {
      throw new Error("项目指令真实路径超出项目根目录");
    }
  }
  return target;
}

/** 步骤①：从 cwd 向上找 root 标记（默认 .git）；无标记则只用 cwd，不越界。 */
export async function findProjectRoot(
  cwd: string,
  markers: readonly string[] = DEFAULT_PROJECT_DOC_CONFIG.rootMarkers,
): Promise<string> {
  validateFilenames(markers);
  if (markers.length === 0) return resolve(cwd);
  let current = resolve(cwd);
  for (let layer = 0; layer < MAX_PROJECT_DOC_LAYERS; layer += 1) {
    for (const marker of markers) {
      if (await exists(join(current, marker))) return current;
    }
    const parent = dirname(current);
    if (parent === current) return resolve(cwd);
    current = parent;
  }
  throw new Error("项目根发现超过128层上限，无法确认完整项目指令");
}

/** 步骤②③：收集根→cwd 路径上每层一份指令文件（override 优先于 AGENTS.md，再看 fallback 名单），按序拼接。 */
export async function discoverProjectDoc(
  cwd: string,
  config: ProjectDocConfig = DEFAULT_PROJECT_DOC_CONFIG,
): Promise<ProjectDoc> {
  validateFilenames(config.rootMarkers);
  validateFilenames(config.fallbackFilenames);
  const root = await findProjectRoot(cwd, config.rootMarkers);
  const canonicalRoot = await canonicalProjectPath(root);
  const chain: string[] = [];
  let current = resolve(cwd);
  for (;;) {
    chain.unshift(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const parts: string[] = [];
  const files: string[] = [];
  const candidates = [AGENTS_OVERRIDE_FILENAME, AGENTS_MD_FILENAME, ...config.fallbackFilenames];
  const readBudget = { remainingBytes: MAX_PROJECT_DOC_BYTES + MAX_PROJECT_DOC_LAYERS };
  const bodyBudget = MAX_PROJECT_DOC_BYTES - Buffer.byteLength(TRUNCATION_NOTICE);
  let used = 0;
  let truncated = false;
  for (const dir of chain) {
    if (dir !== root) await canonicalProjectPath(dir, canonicalRoot);
    for (const name of candidates) {
      const path = join(dir, name);
      if (await exists(path)) {
        const canonicalPath = await canonicalProjectPath(path, canonicalRoot);
        const separatorBytes = parts.length === 0 ? 0 : Buffer.byteLength(SEPARATOR);
        const remaining = bodyBudget - used - separatorBytes;
        if (remaining <= 0 || readBudget.remainingBytes <= 1) {
          truncated = true;
          break;
        }
        try {
          if (!(await stat(canonicalPath)).isFile()) throw new Error("Not a regular file");
          // Reserve an actual proof byte; shared-budget exhaustion is not EOF.
          const prefix = Math.min(remaining, readBudget.remainingBytes - 1);
          const read = await readToolText(canonicalPath, prefix, readBudget);
          const decoded = Buffer.from(read.text);
          const text = new StringDecoder("utf8").write(decoded.subarray(0, remaining));
          if (text.length > 0) {
            parts.push(text);
            files.push(path);
            used += Buffer.byteLength(text) + separatorBytes;
          }
          truncated = read.truncated || decoded.length > remaining;
        } catch {
          throw new Error("无法读取项目指令文件；未回退到低优先级文件");
        }
        break;
      }
    }
    if (truncated) break;
  }
  const content = parts.join(SEPARATOR) + (truncated ? TRUNCATION_NOTICE : "");
  return { content, files, truncated };
}

/** 粗估 token（字符/4）——预算执法的计量单位（PRD 5.7）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface ContextBudget {
  readonly systemTokens: number;
  readonly historyTokens: number;
}

export function budgetFor(contextWindow: number): ContextBudget {
  return {
    systemTokens: Math.floor(contextWindow * 0.1),
    historyTokens: Math.floor(contextWindow * 0.4),
  };
}

/** system 段组装：蚁种提示词 + project-doc（超 system 预算截断 project-doc，保蚁种提示词完整）。 */
export function assembleSystemMessage(
  castePrompt: string,
  projectDoc: string,
  memorySection?: string,
): string {
  const docBudget = Math.max(0, 10_000 * 4 - castePrompt.length);
  let doc = projectDoc;
  if (doc.length > docBudget) {
    doc = `${doc.slice(0, docBudget)}\n\n[project-doc 已按预算截断]`;
  }
  let assembled = doc.length === 0 ? castePrompt : `${castePrompt}${SEPARATOR}${doc}`;
  if (memorySection !== undefined && memorySection.length > 0) {
    // 记忆段硬预算 8KB（DDD12 §3.3 第三道闸；超限截断不静默丢弃）。
    const memoryBudget = 8_192;
    const section =
      memorySection.length > memoryBudget
        ? `${memorySection.slice(0, memoryBudget)}\n[记忆段已按预算截断]`
        : memorySection;
    assembled = `${assembled}${SEPARATOR}${section}`;
  }
  return assembled;
}

/**
 * 旧泛型裁剪接口保留兼容；仅清除开头的 tool，不能保证调用/结果配对。
 * 运行时模型请求使用 core/context/history-view 的整批投影。
 */
export function trimHistory<T extends { role: string }>(
  history: readonly T[],
  maxTokens: number,
): { history: T[]; dropped: number } {
  let used = 0;
  let cut = 0; // 修复：初始 0（预算内保留全部）；超预算时从尾向头推进到切割点
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message === undefined) break;
    used += estimateTokens(JSON.stringify(message));
    if (used > maxTokens) {
      cut = index + 1;
      break;
    }
  }
  // 边界不成对：若保留段以 tool 消息开头（其调用被裁掉），继续前移。
  while (cut < history.length && history[cut]?.role === "tool") cut += 1;
  return { history: history.slice(cut), dropped: cut };
}
