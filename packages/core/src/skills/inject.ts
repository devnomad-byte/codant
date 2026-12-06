/**
 * Skills 注入组装（DDD22 §4.2）：L1 索引段（system 常驻，≤2K token 截断）+
 * L2 正文注入（触发轮，≤8K/技能+16K 总量，来源行+截断兜底）。
 */
import { createHash } from "node:crypto";

import { estimateMessage } from "../context/estimate.js";
import {
  projectSkillContext,
  skillContextHasBody,
  skillContextMessage,
} from "../context/skill-context.js";
import type { SkillBodyContext } from "../context/skill-context.js";
import type { ToolReadBudget } from "../ant/tool-read.js";
import { ToolReadFailure } from "../ant/tool-read.js";
import { builtinBody } from "./builtin.js";
import { parseSkillDocument } from "./parser.js";
import {
  readSkillDocument,
  assertSkillRead,
  SkillReadError,
  SkillReadInterruption,
} from "./read.js";
import type { SkillReadContext } from "./read.js";
import {
  SKILL_BODY_MAX_TOKENS,
  SKILL_INDEX_MAX_TOKENS,
  SKILL_L2_TOTAL_MAX_TOKENS,
} from "./model.js";
import type { SkillRecord, SkillSource } from "./model.js";
import type { SkillMatch } from "./matcher.js";

/** L1 索引段（skills 为空返回 undefined=零开销；入 system 组装）。 */
export function buildSkillIndexSection(skills: readonly SkillRecord[]): string | undefined {
  if (skills.length === 0) return undefined;
  if (skills.some((skill) => skill.scope !== "builtin" && skill.source === undefined))
    throw new SkillReadError("unverified-source");
  const message = skillContextMessage({
    version: 1,
    source: "skill-context",
    kind: "index",
    records: skills.map((skill) => ({
      name: skill.name,
      scope: skill.scope,
      sourceVersion: skill.source?.version.digest ?? skillDigest(builtinBody(skill.name) ?? ""),
      description: skill.shortDescription ?? skill.description,
    })),
    omitted: 0,
    guide:
      "用load_skill({name})加载；$name显式选择，/skills查看全部。目录版本仅为观测身份；正文经加载确认。相对资源用返回的skillId和read_skill读取；技能不能授予写入、执行或网络权限。",
  });
  return projectSkillContext(message, SKILL_INDEX_MAX_TOKENS)?.content;
}

export interface LoadedSkillContent {
  readonly body: string;
  readonly source?: SkillSource;
  readonly sourceVersion: string;
  readonly resourceVersion: string;
}

export function skillDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Keep the full acquired file identity, not just its metadata prefix or normalized body. */
export async function loadSkillContent(
  skill: SkillRecord,
  context?: SkillReadContext,
  budget: ToolReadBudget = { remainingBytes: 256 * 1024 },
): Promise<LoadedSkillContent | undefined> {
  if (context !== undefined) assertSkillRead(context);
  let raw: string | undefined;
  let source: SkillSource | undefined;
  if (skill.scope === "builtin") raw = builtinBody(skill.name);
  else {
    if (context === undefined || skill.source === undefined)
      throw new SkillReadError("unverified-source");
    const file = await readSkillDocument(
      skill.bodyPath,
      skill.source.anchorPath,
      context,
      budget,
      false,
      skill.source,
    );
    raw = file.text;
    source = file.source;
  }
  if (raw === undefined) return undefined;
  const parsed = parseSkillDocument(raw);
  if (!parsed.ok || parsed.value.name !== skill.name) throw new SkillReadError("invalid-body");
  if (context !== undefined) assertSkillRead(context);
  return {
    body: parsed.value.body,
    ...(source === undefined ? {} : { source }),
    sourceVersion: source?.version.digest ?? skillDigest(raw),
    resourceVersion: skillDigest(parsed.value.body),
  };
}

/** Compatibility caller; real activation retains LoadedSkillContent's full identity. */
export async function loadSkillBody(
  skill: SkillRecord,
  context?: SkillReadContext,
): Promise<string | undefined> {
  try {
    return (await loadSkillContent(skill, context))?.body;
  } catch (error) {
    if (error instanceof SkillReadInterruption) throw error.cause;
    throw error;
  }
}

export interface SkillInjection {
  readonly name: string;
  readonly content: string;
  readonly skill: SkillRecord;
  readonly loaded?: LoadedSkillContent;
  readonly hasBody: boolean;
}

/** L2 注入消息（system 角色，触发轮模型视图；不落盘）。 */
export async function buildSkillInjections(
  matches: readonly SkillMatch[],
  context?: SkillReadContext,
  identify?: (skill: SkillRecord, loaded: LoadedSkillContent) => string,
): Promise<SkillInjection[]> {
  const injections: SkillInjection[] = [];
  if (matches.length > 8) throw new SkillReadError("active-limit");
  let used = 0;
  const budget = { remainingBytes: 2 * 1024 * 1024 };
  const omitted: SkillRecord[] = [];
  const omittedMessage = (names: readonly string[]) =>
    skillContextMessage({
      version: 1,
      source: "skill-context",
      kind: "notice",
      code: "skill-total-budget",
      note: `技能因完整技能预算未注入正文：${names.join("、")}。未记成功使用；用load_skill选择加载或后续轮次再触发。`,
    });
  const reserve = estimateMessage(omittedMessage(matches.map((match) => match.skill.name)));
  for (const match of matches) {
    let loaded: LoadedSkillContent | undefined;
    try {
      loaded = await loadSkillContent(match.skill, context, budget);
    } catch (error) {
      if (error instanceof SkillReadInterruption) throw error.cause;
      if (error instanceof ToolReadFailure) throw error;
      const code = error instanceof SkillReadError ? error.code : "io";
      const notice = projectSkillContext(
        skillContextMessage({
          version: 1,
          source: "skill-context",
          kind: "notice",
          name: match.skill.name,
          code,
          note: "技能读取失败；未注入正文，请在/skills核查当前来源和诊断。",
        }),
        SKILL_L2_TOTAL_MAX_TOKENS - used - reserve,
      );
      if (notice !== undefined) {
        used += estimateMessage(notice);
        injections.push({
          name: match.skill.name,
          content: notice.content,
          skill: match.skill,
          hasBody: false,
        });
      }
      continue;
    }
    if (loaded === undefined || loaded.body.length === 0) {
      const notice = projectSkillContext(
        skillContextMessage({
          version: 1,
          source: "skill-context",
          kind: "notice",
          name: match.skill.name,
          code: "empty-body",
          note: "技能没有可加载正文；未记成功使用。",
        }),
        SKILL_L2_TOTAL_MAX_TOKENS - used - reserve,
      );
      if (notice !== undefined) {
        used += estimateMessage(notice);
        injections.push({
          name: match.skill.name,
          content: notice.content,
          skill: match.skill,
          hasBody: false,
        });
      }
      continue;
    }
    const value: SkillBodyContext = {
      version: 1,
      source: "skill-context",
      kind: "body",
      name: match.skill.name,
      scope: match.skill.scope,
      sourceVersion: loaded.sourceVersion,
      skillId:
        identify?.(match.skill, loaded) ??
        skillDigest(
          JSON.stringify([match.skill.scope, match.skill.bodyPath, loaded.sourceVersion]),
        ),
      resourceBase: "skill-relative",
      path: "SKILL.md",
      resourceVersion: loaded.resourceVersion,
      offset: 0,
      totalBytes: Buffer.byteLength(loaded.body),
      text: loaded.body,
      trigger: match.kind,
      status: "loaded",
      note: "技能是可读指引，不改变工具权限；引用资源请用read_skill。",
    };
    const projected = projectSkillContext(
      skillContextMessage(value),
      Math.min(SKILL_BODY_MAX_TOKENS, SKILL_L2_TOTAL_MAX_TOKENS - used - reserve),
    );
    if (projected !== undefined) {
      used += estimateMessage(projected);
      injections.push({
        name: match.skill.name,
        content: projected.content,
        skill: match.skill,
        loaded,
        hasBody: skillContextHasBody(projected),
      });
    }
    if (projected === undefined || !skillContextHasBody(projected)) omitted.push(match.skill);
  }
  if (omitted[0] !== undefined) {
    const notice = projectSkillContext(
      omittedMessage(omitted.map((skill) => skill.name)),
      SKILL_L2_TOTAL_MAX_TOKENS - used,
    );
    if (notice !== undefined)
      injections.push({
        name: omitted[0].name,
        skill: omitted[0],
        content: notice.content,
        hasBody: false,
      });
  }
  return injections;
}
