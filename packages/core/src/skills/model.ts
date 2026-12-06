/**
 * Skills 模型与常量（DDD22 §4.1）：SkillRecord 形状与业界（Claude/codex）同构——
 * 文件夹+SKILL.md（frontmatter name/description+正文）；三作用域同名优先级 project>user>builtin。
 */
import { join, resolve } from "node:path";

import { dataRoot } from "../platform.js";
import type { FileVersion } from "../ant/file-version.js";

export type SkillScope = "user" | "project" | "builtin";

/** Host-verified file identity; never a model-provided path or a wire capability. */
export interface SkillSource {
  readonly anchorPath: string;
  readonly anchorRoot: string;
  readonly namespaceRoot: string;
  readonly skillRoot: string;
  readonly path: string;
  readonly version: FileVersion;
}

export interface SkillRecord {
  readonly name: string;
  readonly description: string;
  readonly shortDescription?: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Advisory metadata; never changes host tool authorization. */
  readonly allowedTools?: string;
  /** policy.allow-implicit-invocation（默认 true；false=仅显式/命令触发）。 */
  readonly allowImplicit: boolean;
  /** SKILL.md 绝对路径（L2 正文与 L3 引用文件的读取源）。 */
  readonly bodyPath: string;
  readonly scope: SkillScope;
  readonly source?: SkillSource;
}

/** Local UTF8/3 message estimates; source, JSON and notices share these hard ceilings. */
export const SKILL_INDEX_MAX_TOKENS = 2_000;
export const SKILL_BODY_MAX_TOKENS = 8_000;
export const SKILL_L2_TOTAL_MAX_TOKENS = 16_000;
/** 单轮最多注入技能数（预算硬顶之上再设数量闸）。 */
export const SKILL_MAX_ACTIVE = 4;
/** 隐式触发 Jaccard 阈值（词法匹配——轻量可测，不追 BM25）。 */
export const SKILL_IMPLICIT_THRESHOLD = 0.35;

/** 同名优先级：project > user > builtin（项目覆盖个人）。 */
export const SCOPE_PRECEDENCE: Readonly<Record<SkillScope, number>> = {
  project: 3,
  user: 2,
  builtin: 1,
};

export function userSkillsDir(dataDirectory?: string): string {
  return resolve(dataRoot(dataDirectory), "skills");
}

export function projectSkillsDir(workspaceRoot: string): string {
  return join(workspaceRoot, ".codant", "skills");
}
