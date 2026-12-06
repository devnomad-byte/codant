import { expect, it, vi } from "vitest";
import { checkPermission } from "../src/ant/permission.js";
import { isSafeCommand } from "../src/ant/exec-tools.js";
import { checkBashCommandPolicy } from "../src/ant/worker-policy.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";

// Pure classification only. No command, hook, sandbox, or filesystem executor is called.
it.each([
  "git status; rm -rf fixture",
  "echo safe && fixture-command",
  "cat a | fixture-command",
  "echo safe > result",
  "echo $(fixture-command)",
  "echo `fixture-command`",
  "echo %COMSPEC%",
  "echo !EXPANSION!",
  "echo a^&fixture-command",
  "echo a\nfixture-command",
  "echo a\rfixture-command",
  "echo a\tfixture-command",
  "echo fixture\n",
  "echo 'quoted'",
  'echo "quoted"',
  "echo 文本",
  "echo a\\b",
  "echo *.ts",
  "ls-other",
  "catapult",
  "node --version-other",
  "node --version fixture.js",
  "npm --version --prefix fixture",
  "head --unknown file",
  "tail -f file",
  "ls --unknown",
  "find . -delete",
  "find .",
  "date",
  "date -s now",
  "git branch new-name",
  "git status",
  "git diff --output=result",
  "git log --ext-diff",
  "env",
  "whoami",
  "python --version",
  "",
  "   ",
])("does not exempt ambiguous or effectful command text: %s", (command) => {
  expect(checkPermission("auto", "bash", command)).toBe("ask");
  expect(isSafeCommand(command)).toBe(false);
});

it.each([
  "ls -la src",
  "cat README.md",
  "head -n 10 file.txt",
  "tail -c 80 file.txt",
  "wc -l file.txt",
  "which node",
  "pwd",
  "echo fixture",
  "node --version",
  "npm --version",
  "pnpm --version",
])("preserves known complete read forms: %s", (command) => {
  expect(checkPermission("auto", "bash", command)).toBe("allow");
  expect(isSafeCommand(command)).toBe(true);
  expect(checkPermission("confirm", "bash", command)).toBe("ask");
  expect(checkPermission("plan", "bash", command)).toBe("deny");
});

it.each(["fixture-blocked; fixture-prompt", "fixture-prompt; fixture-blocked"])(
  "never weakens a forbidden subcommand: %s",
  (command) => {
    const policy = new ExecPolicyManager();
    policy.mergeOverlay(
      parseRulesDsl(
        'prefix_rule(["fixture-blocked"], decision="forbidden")\nprefix_rule(["fixture-prompt"], decision="prompt")',
      ),
    );
    expect(policy.checkCommand(command, "auto").decision).toBe("forbidden");
  },
);

it.each(["auto", "full"] as const)("consumes explicit prompt rules in %s", async (mode) => {
  const policy = new ExecPolicyManager();
  policy.mergeOverlay(parseRulesDsl('prefix_rule(["echo"], decision="prompt")'));
  const approvalHandler = vi.fn(async () => "denied" as const);
  const deps = { mode, policy, sessionApproved: new Set<string>() };
  expect(await checkBashCommandPolicy("echo fixture", deps)).toContain("审批");
  expect(await checkBashCommandPolicy("echo fixture", { ...deps, approvalHandler })).toContain(
    "拒绝",
  );
  expect(approvalHandler).toHaveBeenCalledOnce();
});

it("retains default fallback behavior but requires approval for unparseable text", async () => {
  const policy = new ExecPolicyManager();
  expect(
    await checkBashCommandPolicy("echo fixture", {
      mode: "auto",
      policy,
      sessionApproved: new Set(),
    }),
  ).toBeUndefined();
  expect(
    await checkBashCommandPolicy("echo 'unclosed", {
      mode: "full",
      policy,
      sessionApproved: new Set(),
    }),
  ).toContain("审批");
  const approvalHandler = vi.fn(async () => "approved" as const);
  expect(
    await checkBashCommandPolicy("echo fixture", {
      mode: "plan",
      policy,
      sessionApproved: new Set(),
      approvalHandler,
    }),
  ).toContain("计划模式");
  expect(approvalHandler).not.toHaveBeenCalled();
});
