/**
 * execpolicy 规则引擎（DDD16 Layer 1）：前缀匹配+最严合并+启发式回退。
 * codex execpolicy crate 同构（Decision 三态/PrefixRule token 精确匹配/最严合并）。
 */

export type Decision = "allow" | "prompt" | "forbidden";

const DECISION_ORDER: Record<Decision, number> = { forbidden: 3, prompt: 2, allow: 1 };

export function strictest(decisions: readonly Decision[]): Decision {
  let best: Decision = "allow";
  for (const d of decisions) {
    if (DECISION_ORDER[d] > DECISION_ORDER[best]) best = d;
  }
  return best;
}

export interface PrefixRule {
  readonly tokens: readonly string[];
  readonly decision: Decision;
  readonly justification?: string;
}

export interface NetworkRule {
  readonly host: string;
  readonly protocol: "http" | "https" | "socks5-tcp" | "socks5-udp";
  readonly decision: Decision;
}

export interface HostExecutable {
  readonly name: string;
  readonly paths: readonly string[];
}

export interface Policy {
  readonly rulesByProgram: ReadonlyMap<string, readonly PrefixRule[]>;
  readonly networkRules: readonly NetworkRule[];
  readonly hostExecutables: ReadonlyMap<string, HostExecutable>;
}

export interface PolicyCheckResult {
  readonly decision: Decision;
  readonly matchedRule: PrefixRule | undefined;
  readonly reason: string;
}

export const EMPTY_POLICY: Policy = {
  rulesByProgram: new Map(),
  networkRules: [],
  hostExecutables: new Map(),
};

/** 前缀匹配：cmd 长度 ≥ pattern 且逐 token 精确相等（codex PrefixPattern::matches_prefix 同款）。 */
export function matchesPrefix(cmd: readonly string[], tokens: readonly string[]): boolean {
  if (cmd.length < tokens.length) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    if (cmd[i] !== tokens[i]) return false;
  }
  return true;
}

/** 检查一条命令（首 token 索引+最严合并）。 */
export function check(policy: Policy, cmd: readonly string[]): PolicyCheckResult {
  const first = cmd[0];
  if (first === undefined) {
    return { decision: "prompt", reason: "空命令", matchedRule: undefined };
  }
  // host_executable 解析：绝对路径 → basename 回退（受路径白名单约束）
  const resolvedFirst = resolveHostExecutable(policy, first);
  const rules = policy.rulesByProgram.get(resolvedFirst);
  if (rules === undefined || rules.length === 0) {
    return { decision: "allow", reason: "无匹配规则", matchedRule: undefined };
  }
  const matched = rules.filter((r) => matchesPrefix(cmd, r.tokens));
  if (matched.length === 0) {
    return { decision: "allow", reason: "规则索引命中但前缀不匹配", matchedRule: undefined };
  }
  const decision = strictest(matched.map((r) => r.decision));
  const strictestRule = matched.find((r) => r.decision === decision);
  return {
    decision,
    matchedRule: strictestRule,
    reason: strictestRule?.justification ?? `规则 ${strictestRule?.tokens.join(" ")} 匹配`,
  };
}

/** 绝对路径→basename 回退（codex resolve_host_executables 同款）。 */
function resolveHostExecutable(policy: Policy, first: string): string {
  if (!first.includes("/") && !first.includes("\\")) return first;
  const basename = first.split(/[/\\]/).at(-1) ?? first;
  const host = policy.hostExecutables.get(basename);
  if (host !== undefined && host.paths.some((p) => p === first)) return basename;
  return first;
}

/** 合并多个策略源（codex merge_overlay 同款：规则拼接/网络拼接/host 拼接）。 */
export function mergePolicy(base: Policy, overlay: Policy): Policy {
  const rules = new Map(base.rulesByProgram);
  for (const [program, list] of overlay.rulesByProgram) {
    rules.set(program, [...(rules.get(program) ?? []), ...list]);
  }
  const hosts = new Map(base.hostExecutables);
  for (const [name, host] of overlay.hostExecutables) {
    hosts.set(name, host);
  }
  return {
    rulesByProgram: rules,
    networkRules: [...base.networkRules, ...overlay.networkRules],
    hostExecutables: hosts,
  };
}
