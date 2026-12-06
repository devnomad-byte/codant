/**
 * @提及的文件索引（DDD30 C2）：cli 本地浅扫描（无 core 依赖——node:fs 不属分层红线）。
 * 深度 ≤4、忽略构建产物/依赖目录、上限 2000 项；会话级缓存。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

const IGNORED = new Set([
  "node_modules",
  ".git",
  ".codant-backup",
  "dist",
  "build",
  "out",
  ".cache",
  "coverage",
  ".next",
  ".turbo",
  "target",
  "__pycache__",
  ".venv",
  "attachments",
]);
const MAX_DEPTH = 4;
const MAX_ENTRIES = 2000;

export interface WorkspaceFileIndex {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

/** 浅扫描（同步——首次 @ 触发或会话建立时调用一次；路径正斜杠相对）。 */
export function scanWorkspaceFiles(root: string): WorkspaceFileIndex {
  const files: string[] = [];
  let truncated = false;
  const walk = (dir: string, depth: number, prefix: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 无权限/并发删除——跳过
    }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name.startsWith(".") && entry.name !== ".github" && entry.name !== ".codant") {
        continue; // 隐藏目录跳过（.github/.codant 例外——常放说明文档）
      }
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (IGNORED.has(entry.name)) continue;
        if (depth < MAX_DEPTH) walk(join(dir, entry.name), depth + 1, rel);
      } else if (entry.isFile()) {
        if (files.length >= MAX_ENTRIES) {
          truncated = true;
          return;
        }
        files.push(rel);
      }
    }
  };
  walk(root, 0, "");
  return { files, truncated };
}
