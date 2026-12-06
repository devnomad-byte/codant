/**
 * Skills 触发匹配（DDD22 §4.2）：三通道纯函数——
 * ① $name 显式（最高优先）② 裸名（仅无歧义时）③ 隐式 Jaccard（词法，≥阈值且 allowImplicit）。
 * 输出按 显式>隐式 排序、max_active 硬顶。
 */
import { SKILL_IMPLICIT_THRESHOLD, SKILL_MAX_ACTIVE } from "./model.js";
import type { SkillRecord } from "./model.js";

export type TriggerKind = "explicit" | "implicit";

export interface SkillMatch {
  readonly skill: SkillRecord;
  readonly kind: TriggerKind;
}

/** Explicit requests omitted by availability or the active limit remain visible facts. */
export function matchSkillsWithFeedback(
  text: string,
  skills: readonly SkillRecord[],
  options: { implicit: boolean; maxActive?: number },
): { matches: SkillMatch[]; notices: { name?: string; code: string; note: string }[] } {
  const all = matchSkills(text, skills, { ...options, maxActive: skills.length });
  const matches = all.slice(0, options.maxActive ?? SKILL_MAX_ACTIVE);
  const notices: { name?: string; code: string; note: string }[] = [];
  const available = new Set(skills.map((skill) => skill.name));
  const explicit = new Set<string>();
  const pattern = /\$[a-z0-9][a-z0-9-]*/g;
  let exhausted = false;
  for (let count = 0; count < 32; count++) {
    const token = pattern.exec(text);
    if (token === null) {
      exhausted = true;
      break;
    }
    const name = token[0].slice(1);
    if (!available.has(name) && !explicit.has(name)) {
      const valid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64;
      notices.push({
        ...(valid ? { name } : {}),
        code: "unavailable",
        note: `请求的技能 ${token[0].slice(0, 65)} 未知、未启用或覆盖者未确认；用/skills核查，未加载。`,
      });
    }
    explicit.add(name);
  }
  if (!exhausted && pattern.exec(text) !== null)
    notices.push({ code: "request-limit", note: "显式技能请求超过32项，未完整处理；请分轮选择。" });
  for (const hit of all.slice(matches.length)) {
    if (notices.length >= 32) break;
    notices.push({
      name: hit.skill.name,
      code: "active-limit",
      note: "技能因本轮max_active额度未加载，请在后续轮次明确选择。",
    });
  }
  return { matches, notices };
}

/** 从用户/任务文本提取触发技能（确定性：显式优先，同名歧义裸名不触发）。 */
export function matchSkills(
  text: string,
  skills: readonly SkillRecord[],
  options: { implicit: boolean; maxActive?: number } = { implicit: true },
): SkillMatch[] {
  const maxActive = options.maxActive ?? SKILL_MAX_ACTIVE;
  const explicit = matchExplicit(text, skills);
  const matched = new Map<string, SkillMatch>();
  for (const hit of explicit) matched.set(hit.skill.name, hit);
  if (options.implicit) {
    for (const hit of matchImplicit(text, skills)) {
      if (!matched.has(hit.skill.name)) matched.set(hit.skill.name, hit);
    }
  }
  return [...matched.values()]
    .sort((a, b) => rank(a) - rank(b) || a.skill.name.localeCompare(b.skill.name))
    .slice(0, maxActive);
}

function rank(match: SkillMatch): number {
  return match.kind === "explicit" ? 0 : 1;
}

/** $name 精确 + 裸名无歧义（codex name_counts 消歧同款）。 */
export function matchExplicit(text: string, skills: readonly SkillRecord[]): SkillMatch[] {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const hits: SkillMatch[] = [];
  const seen = new Set<string>();
  // $skill-name token（词边界：$ 后跟 kebab-case）
  for (const token of text.match(/\$[a-z0-9][a-z0-9-]*/g) ?? []) {
    const name = token.slice(1);
    const skill = byName.get(name);
    if (skill !== undefined && !seen.has(name)) {
      seen.add(name);
      hits.push({ skill, kind: "explicit" });
    }
  }
  // 裸名：仅当该名在技能集中无歧义（同名已被 discovery 去重为一条，这里查文本歧义——
  // 裸名必须是独立词且不与其他技能名子串冲突）
  const names = skills.map((s) => s.name);
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    if (!hasWordBoundary(text, skill.name)) continue;
    // 歧义检查：是否存在另一个技能名包含此名（如 "build" 与 "build-fast"）
    const ambiguous = names.some((other) => other !== skill.name && other.includes(skill.name));
    if (ambiguous) continue;
    seen.add(skill.name);
    hits.push({ skill, kind: "explicit" });
  }
  return hits;
}

/** 隐式：用户文本词袋 × description(+short) 词袋 Jaccard ≥ 阈值且 allowImplicit。 */
export function matchImplicit(text: string, skills: readonly SkillRecord[]): SkillMatch[] {
  const queryTokens = tokenize(text);
  if (queryTokens.size === 0) return [];
  const hits: SkillMatch[] = [];
  for (const skill of skills) {
    if (!skill.allowImplicit) continue;
    const skillTokens = tokenize(
      `${skill.description} ${skill.shortDescription ?? ""} ${skill.name.replaceAll("-", " ")}`,
    );
    if (skillTokens.size === 0) continue;
    let intersection = 0;
    for (const token of queryTokens) {
      if (skillTokens.has(token)) intersection += 1;
    }
    const union = queryTokens.size + skillTokens.size - intersection;
    const similarity = union === 0 ? 0 : intersection / union;
    if (similarity >= SKILL_IMPLICIT_THRESHOLD) hits.push({ skill, kind: "implicit" });
  }
  return hits.sort((a, b) => a.skill.name.localeCompare(b.skill.name));
}

const STOP_WORDS = new Set([
  "的",
  "了",
  "在",
  "是",
  "我",
  "你",
  "和",
  "与",
  "或",
  "一个",
  "这个",
  "那个",
  "请",
  "帮",
  "用",
  "把",
  "给",
  "下",
  "上",
  "不",
  "有",
  "没",
  "要",
  "会",
  "能",
  "就",
  "都",
  "而",
  "the",
  "a",
  "an",
  "of",
  "to",
  "for",
  "and",
  "or",
  "in",
  "on",
  "with",
  "is",
  "are",
  "be",
  "this",
  "that",
  "it",
  "as",
  "at",
  "by",
  "from",
  "use",
  "using",
  "how",
  "what",
  "when",
]);

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  // 中英混合：英文按词、中文按单字+双字词
  for (const word of text.toLowerCase().match(/[a-z0-9][a-z0-9-]+/g) ?? []) {
    if (!STOP_WORDS.has(word) && word.length >= 2) tokens.add(word);
  }
  const cjk = text.match(/[\u4e00-\u9fff]/gu) ?? [];
  for (const ch of cjk) tokens.add(ch);
  for (let i = 0; i + 1 < cjk.length; i += 1) tokens.add(`${cjk[i]}${cjk[i + 1]}`);
  return tokens;
}

function hasWordBoundary(text: string, name: string): boolean {
  const pattern = new RegExp(`(^|[^a-z0-9-])${escapeRegExp(name)}($|[^a-z0-9-])`, "i");
  return pattern.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
