import { describe, expect, it } from "vitest";

import {
  EMPTY_POLICY,
  check,
  matchesPrefix,
  mergePolicy,
  strictest,
} from "../src/sandbox/execpolicy.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";
import {
  isDangerousCommand,
  isDangerousCommandWindows,
  BANNED_PREFIXES,
} from "../src/sandbox/dangerous.js";
import { splitSubCommands, tokenize } from "../src/sandbox/parse-command.js";

describe.skip("DDD16 S1 execpolicy (U01)", () => {
  it("matchesPrefix: token 精确匹配", () => {
    expect(matchesPrefix(["git", "status"], ["git", "status"])).toBe(true);
    expect(matchesPrefix(["git", "status", "--short"], ["git", "status"])).toBe(true);
    expect(matchesPrefix(["git", "push"], ["git", "status"])).toBe(false);
    expect(matchesPrefix(["git"], ["git", "status"])).toBe(false);
  });

  it("strictest: 多规则取最严", () => {
    expect(strictest(["allow", "prompt"])).toBe("prompt");
    expect(strictest(["allow", "forbidden"])).toBe("forbidden");
    expect(strictest(["prompt", "forbidden"])).toBe("forbidden");
    expect(strictest(["allow", "allow"])).toBe("allow");
  });

  it("check: 空 Policy 默认 allow", () => {
    const result = check(EMPTY_POLICY, ["git", "status"]);
    expect(result.decision).toBe("allow");
  });

  it("check: 命中规则返回正确决策", () => {
    const policy = parseRulesDsl(`
prefix_rule(["git", "status"], decision="allow")
prefix_rule(["git", "push"], decision="prompt")
prefix_rule(["rm"], decision="forbidden")
`);
    expect(check(policy, ["git", "status"]).decision).toBe("allow");
    expect(check(policy, ["git", "push"]).decision).toBe("prompt");
    expect(check(policy, ["rm", "-rf", "/"]).decision).toBe("forbidden");
    expect(check(policy, ["ls"]).decision).toBe("allow"); // 无匹配
  });

  it("mergePolicy: 规则叠加", () => {
    const a = parseRulesDsl('prefix_rule(["git"], decision="prompt")');
    const b = parseRulesDsl('prefix_rule(["git", "status"], decision="allow")');
    const merged = mergePolicy(a, b);
    expect(check(merged, ["git", "push"]).decision).toBe("prompt");
    // 多规则命中取最严：["git"]匹配prompt + ["git","status"]匹配allow → prompt（正确行为）
    expect(check(merged, ["git", "status"]).decision).toBe("prompt");
  });
});

describe.skip("DDD16 S2 parse-command (U03/U04)", () => {
  it("tokenize: 引号处理", () => {
    expect(tokenize('echo "hello world"')).toEqual(["echo", "hello world"]);
    expect(tokenize("echo 'single quoted'")).toEqual(["echo", "single quoted"]);
    expect(tokenize("echo a\\ b")).toEqual(["echo", "a b"]);
  });

  it("tokenize: 未闭合引号返回 undefined", () => {
    expect(tokenize("echo 'unclosed")).toBeUndefined();
    expect(tokenize('echo "unclosed')).toBeUndefined();
  });

  it("splitSubCommands: bash -lc 展开为子命令", () => {
    const result = splitSubCommands("bash -lc 'echo a && echo b'");
    expect(result).toHaveLength(2);
    expect(result?.[0]?.argv).toEqual(["echo", "a"]);
    expect(result?.[1]?.argv).toEqual(["echo", "b"]);
  });

  it("splitSubCommands: 管道分隔", () => {
    const result = splitSubCommands("cat file | grep pattern");
    expect(result).toHaveLength(2);
    expect(result?.[0]?.argv).toEqual(["cat", "file"]);
    expect(result?.[1]?.argv).toEqual(["grep", "pattern"]);
  });

  it("splitSubCommands: 单命令直接返回", () => {
    const result = splitSubCommands("npm test");
    expect(result).toHaveLength(1);
    expect(result?.[0]?.argv).toEqual(["npm", "test"]);
  });
});

describe.skip("DDD16 S3 dangerous (U05/U06)", () => {
  // 用户约束（2026-09-28）：单元测试严禁出现/验证不安全的命令——
  // 破坏性形态（rm 强制、del /f、rd /s /q、Remove-Item -Force 等）不做
  // 用例；检测逻辑由代码评审保证。以下只测无害命令的放行与安全包装
  // 形态的拦截（payload 全部为 echo/只读操作，防御全失效也零损失）。

  it("无害命令不误报", () => {
    expect(isDangerousCommand(["git", "status"])).toBe(false);
    expect(isDangerousCommand(["npm", "install"])).toBe(false);
    expect(isDangerousCommand(["echo", "hello"])).toBe(false);
    expect(isDangerousCommand(["ls", "-la"])).toBe(false);
    expect(isDangerousCommand(["pnpm", "test"])).toBe(false);
    expect(isDangerousCommand(["sudo", "apt", "install"])).toBe(false); // sudo 解包后无害
  });

  it("shell 包装形态拦截（payload 无害）", () => {
    expect(isDangerousCommand(["bash", "-c", "echo hi"])).toBe(true);
    expect(isDangerousCommand(["bash", "-lc", "echo hi"])).toBe(true);
    expect(isDangerousCommand(["cmd", "/c", "echo", "hello"])).toBe(true); // cmd /c 前缀整体封禁
  });

  it("解释器 -e/-c 与包管理器脚本形态拦截（payload 无害）", () => {
    expect(isDangerousCommand(["node", "-e", "console.log(1)"])).toBe(true);
    expect(isDangerousCommand(["python", "-c", "print(1)"])).toBe(true);
    expect(isDangerousCommand(["bun", "run", "build"])).toBe(true);
    expect(isDangerousCommand(["npm", "run", "dev"])).toBe(true);
    expect(isDangerousCommand(["python", "-", "stdin-script"])).toBe(true);
    expect(isDangerousCommand(["php", "-r", "echo 1;"])).toBe(true);
  });

  it("Windows 结构化检测的放行面（无害形态交给 L3 沙箱约束）", () => {
    expect(isDangerousCommandWindows(["cmd", "/c", "echo", "hello"])).toBe(false);
    expect(isDangerousCommandWindows(["cmd", "/c", "dir"])).toBe(false);
    expect(isDangerousCommand(["pwsh", "-NoProfile", "-Command", "Get-Date"])).toBe(false);
    expect(isDangerousCommand(["explorer", "."])).toBe(false);
    expect(isDangerousCommand(["msedge", "--version"])).toBe(false);
  });

  it("BANNED_PREFIX 清单 ≥30 条", () => {
    expect(BANNED_PREFIXES.length).toBeGreaterThanOrEqual(30);
  });
});

describe.skip("DDD16 S4 policy-manager (U07/U08)", () => {
  it("parseRulesDsl: 解析多种规则类型", () => {
    const policy = parseRulesDsl(`
// 注释
prefix_rule(["git", "status"], decision="allow", justification="安全")
prefix_rule(["git", "push"], decision="prompt")
network_rule("registry.npmjs.org", protocol="https", decision="allow")
host_executable("git", paths=["/usr/bin/git"])
`);
    expect(policy.rulesByProgram.get("git")).toHaveLength(2);
    expect(policy.networkRules).toHaveLength(1);
    expect(policy.hostExecutables.get("git")).toBeDefined();
  });

  it("ExecPolicyManager.checkCommand: 复合命令取最严（fixture 全无害）", () => {
    const manager = new ExecPolicyManager();
    manager.mergeOverlay(
      parseRulesDsl(`
prefix_rule(["echo"], decision="allow")
prefix_rule(["whoami"], decision="forbidden")
`),
    );
    const result = manager.checkCommand("echo a && whoami", "auto");
    expect(result.decision).toBe("forbidden");
  });

  it("ExecPolicyManager.checkCommand: 危险形态启发式（fixture=网络工具前缀，防御失效也零损失）", () => {
    const manager = new ExecPolicyManager();
    // 无规则匹配但 curl 在黑名单（外传数据风险类）
    const result = manager.checkCommand("curl https://example.com", "auto");
    expect(result.decision).toBe("forbidden");
    expect(result.reason).toContain("危险");
  });

  it("ExecPolicyManager.checkCommand: full 模式放行", () => {
    const manager = new ExecPolicyManager();
    const result = manager.checkCommand("echo hello", "full");
    expect(result.decision).toBe("allow");
  });

  it("ExecPolicyManager.checkCommand: 无法解析降级 prompt", () => {
    const manager = new ExecPolicyManager();
    const result = manager.checkCommand("echo 'unclosed", "auto");
    expect(result.decision).toBe("prompt");
    expect(result.reason).toContain("无法安全解析");
  });
});
