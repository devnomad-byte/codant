/**
 * 策略管理器（DDD16 S4）：loadRules（简化 DSL）+ mergeOverlay + appendAllowRule + checkCommand。
 */
import { readFile, appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  check,
  EMPTY_POLICY,
  mergePolicy,
  strictest,
  type Decision,
  type Policy,
  type PrefixRule,
  type NetworkRule,
  type HostExecutable,
} from "./execpolicy.js";
import { isDangerousCommand } from "./dangerous.js";
import { classifyGitCommand } from "./git-command.js";
import { splitSubCommands } from "./parse-command.js";

export class ExecPolicyManager {
  #policy: Policy = EMPTY_POLICY;
  #rulesPath: string;
  #layers: { path?: string; policy: Policy; order: number }[] = [];
  #nextOrder = 0;
  #pending: Promise<void> = Promise.resolve();

  constructor(rulesPath?: string) {
    this.#rulesPath = rulesPath ?? "";
  }

  get policy(): Policy {
    return this.#policy;
  }

  get rulesPath(): string {
    return this.#rulesPath;
  }

  /** 同一来源重载替换原贡献；调用顺序不受文件读取耗时影响。 */
  loadRules(path: string): Promise<void> {
    const order = this.#nextOrder++;
    return this.#enqueue(async () => {
      const { policy } = await readRules(path);
      this.#installSource(path, policy, order);
      if (this.#rulesPath.length === 0) this.#rulesPath = path;
    });
  }

  /**
   * 检查完整命令字符串（含 bash -lc 展开+启发式回退）。
   * 返回最严决策（codex ExecPolicyManager 同构）。
   */
  checkCommand(
    command: string,
    mode: string,
  ): { decision: Decision; reason: string; requiresApproval: boolean } {
    const subCommands = splitSubCommands(command);
    if (subCommands === undefined) {
      return {
        decision: "prompt",
        reason: "无法安全解析命令（引号/转义嵌套）——保守处理",
        requiresApproval: true,
      };
    }
    let worst: Decision = "allow";
    let reason = "";
    let requiresApproval = false;
    for (const sub of subCommands) {
      const result = this.checkArgv(sub.argv, mode);
      requiresApproval ||= result.requiresApproval === true;
      if (result.decision !== worst && strictest([worst, result.decision]) === result.decision) {
        worst = result.decision;
        reason = result.reason;
      }
    }
    return { decision: worst, reason, requiresApproval };
  }

  checkArgv(
    argv: readonly string[],
    mode: string,
  ): { decision: Decision; reason: string; requiresApproval?: boolean } {
    // 显式规则与已有危险禁令取最严；显式 forbidden 保留原解释。
    const result = check(this.#policy, argv);
    if (result.decision !== "forbidden") {
      const git = classifyGitCommand(argv);
      if (git === "dangerous")
        return { decision: "forbidden", reason: `危险 git 子命令：${argv.join(" ")}` };
      if ((git === undefined || git === "unknown") && isDangerousCommand(argv))
        return { decision: "forbidden", reason: `危险命令：${argv.join(" ")}` };
      if (git === "unknown")
        return {
          decision: "prompt",
          reason: "Git参数或包装无法安全归一化——需确认",
          requiresApproval: true,
        };
    }
    if (result.matchedRule !== undefined) {
      return {
        decision: result.decision,
        reason: result.reason,
        requiresApproval: result.decision === "prompt",
      };
    }
    // 3. 启发式回退（按模式）
    if (mode === "full") {
      return { decision: "allow", reason: "full 模式允许" };
    }
    if (mode === "auto" || mode === "plan") {
      return { decision: "prompt", reason: "未匹配安全规则——需确认" };
    }
    return { decision: "prompt", reason: "默认需确认" };
  }

  /** 用户"始终允许"后追加规则（幂等去重）。 */
  async appendAllowRule(tokens: readonly string[]): Promise<void> {
    if (!Array.isArray(tokens)) throw new Error("执行规则参数必须是字符串数组。");
    const captured: readonly string[] = [...tokens];
    if (!captured[0] || captured.some((token) => typeof token !== "string" || token.includes("\0")))
      throw new Error("执行规则需要非空程序名及合法字符串参数。");
    const order = this.#nextOrder++;
    return this.#enqueue(async () => {
      const path = this.#rulesPath;
      if (path.length === 0) throw new Error("未设置执行规则保存路径，规则未保存。");
      const { raw, policy } = await readRules(path);
      const duplicate = policy.rulesByProgram
        .get(captured[0] ?? "")
        ?.some(
          (rule) =>
            rule.decision === "allow" &&
            rule.tokens.length === captured.length &&
            rule.tokens.every((token, index) => token === captured[index]),
        );
      if (duplicate) {
        this.#installSource(path, policy, order);
        return;
      }
      const line = `\nprefix_rule(${JSON.stringify(captured)}, decision="allow", justification="用户始终允许")\n`;
      const updated = parseRulesDsl(raw + line);
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, "utf8");
      this.#installSource(path, updated, order);
    });
  }

  /** 合并外部策略（overlay）。 */
  mergeOverlay(overlay: Policy): void {
    this.#layers.push({ policy: mergePolicy(EMPTY_POLICY, overlay), order: this.#nextOrder++ });
    this.#rebuild();
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#pending.then(operation);
    this.#pending = result.catch(() => undefined);
    return result;
  }

  #installSource(path: string, policy: Policy, order: number): void {
    const index = this.#layers.findIndex((layer) => layer.path === path);
    const previous = this.#layers[index];
    const layer = { path, policy, order: previous?.order ?? order };
    if (index < 0) this.#layers.push(layer);
    else this.#layers[index] = layer;
    this.#rebuild();
  }

  #rebuild(): void {
    this.#layers.sort((left, right) => left.order - right.order);
    this.#policy = this.#layers.reduce(
      (policy, layer) => mergePolicy(policy, layer.policy),
      EMPTY_POLICY,
    );
  }
}

async function readRules(path: string): Promise<{ raw: string; policy: Policy }> {
  const raw = await readFile(path, "utf8").catch((error: unknown) => {
    if (
      error === null ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
    return "";
  });
  return { raw, policy: parseRulesDsl(raw) };
}

/**
 * 严格解析现有单行声明式 DSL（不是 Starlark）。
 * 格式：prefix_rule(["git","status"], decision="allow", justification="...")
 *        network_rule("host", protocol="https", decision="allow")
 *        host_executable("git", paths=["/usr/bin/git"])
 */
export function parseRulesDsl(raw: string): Policy {
  const rulesByProgram = new Map<string, PrefixRule[]>();
  const networkRules: NetworkRule[] = [];
  const hostExecutables = new Map<string, HostExecutable>();

  for (const [index, line] of raw.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;

    try {
      const prefixMatch =
        /^prefix_rule\(\s*(\[.*\])\s*,\s*decision\s*=\s*("(?:[^"\\]|\\.)*")\s*(?:,\s*justification\s*=\s*("(?:[^"\\]|\\.)*")\s*)?\)$/.exec(
          trimmed,
        );
      if (prefixMatch !== null) {
        const tokens = parseStringArray(prefixMatch[1] ?? "");
        const decision = parseString(prefixMatch[2] ?? "");
        const justification =
          prefixMatch[3] === undefined ? undefined : parseString(prefixMatch[3]);
        const key = tokens[0];
        if (!key || !isValidDecision(decision)) throw new Error("Invalid prefix rule");
        const rule: PrefixRule = {
          tokens,
          decision,
          ...(justification !== undefined ? { justification } : {}),
        };
        const existing = rulesByProgram.get(key) ?? [];
        existing.push(rule);
        rulesByProgram.set(key, existing);
        continue;
      }

      const networkMatch =
        /^network_rule\(\s*("(?:[^"\\]|\\.)*")\s*,\s*protocol\s*=\s*("(?:[^"\\]|\\.)*")\s*,\s*decision\s*=\s*("(?:[^"\\]|\\.)*")\s*\)$/.exec(
          trimmed,
        );
      if (networkMatch !== null) {
        const host = parseString(networkMatch[1] ?? "");
        const protocol = parseString(networkMatch[2] ?? "");
        const decision = parseString(networkMatch[3] ?? "");
        if (!host || !isValidProtocol(protocol) || !isValidDecision(decision))
          throw new Error("Invalid network rule");
        networkRules.push({ host, protocol, decision });
        continue;
      }

      const hostMatch =
        /^host_executable\(\s*("(?:[^"\\]|\\.)*")\s*,\s*paths\s*=\s*(\[.*\])\s*\)$/.exec(trimmed);
      if (hostMatch !== null) {
        const name = parseString(hostMatch[1] ?? "");
        const paths = parseStringArray(hostMatch[2] ?? "");
        if (!name || paths.length === 0 || paths.some((path) => !path))
          throw new Error("Invalid host executable");
        hostExecutables.set(name, { name, paths });
        continue;
      }
      throw new Error("Unknown declaration");
    } catch {
      // JSON diagnostics can contain raw rule text; report location only.
      throw new Error(
        `执行规则第 ${index + 1} 行无效：请检查声明、JSON 参数和决策值，命令未执行。`,
      );
    }
  }

  return { rulesByProgram, networkRules, hostExecutables };
}

function parseStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item: unknown) => typeof item === "string"))
    throw new Error("Expected string array");
  return parsed as string[];
}

function parseString(raw: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "string") throw new Error("Expected string");
  return parsed;
}

function isValidDecision(d: string): d is Decision {
  return d === "allow" || d === "prompt" || d === "forbidden";
}

function isValidProtocol(protocol: string): protocol is NetworkRule["protocol"] {
  return ["http", "https", "socks5-tcp", "socks5-udp"].includes(protocol);
}
