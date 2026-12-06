/** Skills barrel（DDD22）。 */
export type { SkillRecord, SkillScope } from "./model.js";
export {
  SCOPE_PRECEDENCE,
  SKILL_BODY_MAX_TOKENS,
  SKILL_IMPLICIT_THRESHOLD,
  SKILL_INDEX_MAX_TOKENS,
  SKILL_L2_TOTAL_MAX_TOKENS,
  SKILL_MAX_ACTIVE,
  projectSkillsDir,
  userSkillsDir,
} from "./model.js";
export { parseSkillMd } from "./parser.js";
export type { ParsedFrontmatter } from "./parser.js";
export { discoverSkills, invalidateSkillCache } from "./discovery.js";
export type { DiscoveryResult } from "./discovery.js";
export type { SkillReadContext } from "./read.js";
export type { SkillPublicationObserver } from "./publication-state.js";
export { getSkillGithubImportCommand } from "./github-import-command.js";
export type { SkillGithubImporterHost } from "./github-import-command.js";
export { runSkillGithubImporterEntry } from "./github-package.js";
export { builtinBody, builtinSkills } from "./builtin.js";
export { matchExplicit, matchImplicit, matchSkills } from "./matcher.js";
export type { SkillMatch, TriggerKind } from "./matcher.js";
export { buildSkillIndexSection, buildSkillInjections, loadSkillBody } from "./inject.js";

/** DDD22 B：运行时技能配置（daemon 注入 worker；缺省=禁用）。 */
export interface SkillsRuntimeConfig {
  /** Internal host root; never a project TOML permission or a model-provided path. */
  readonly dataDirectory?: string;
  readonly enabled: boolean;
  readonly implicit: boolean;
  readonly maxActive: number;
  readonly disabled: readonly string[];
}
