/** DDD28 compatibility: pure contracts; actual Git/Worker ownership is covered by the closed VM fixtures. */
import { describe, expect, it, vi } from "vitest";

import { GitReadError, gitReadFailureMessage } from "../src/ant/git-read-error.js";
import { executeGitTool, gitToolSpecs } from "../src/ant/git-tools.js";
import type {
  GitReadContext,
  GitReadOperation,
  GitReadOutput,
  GitReadRequest,
} from "../src/ant/git-read.js";
import type * as GitScope from "../src/ant/git-scope.js";
import { gitSucceeded } from "../src/ant/git-scope.js";
import { sanitizeGitUrl } from "../src/ant/git-info.js";
import { HuntGitProbeReader } from "../src/ant/hunt-git-probe-reader.js";
import type { HuntGitReadExecution } from "../src/ant/hunt-git-process.js";
import {
  gitWorkspaceContext,
  gitWorkspaceSchema,
  projectGitContext,
} from "../src/context/git-context.js";
import type { GitWorkspaceFacts } from "../src/context/git-context.js";
import { isDangerousGitCommand } from "../src/sandbox/dangerous.js";

const git = vi.hoisted(() => ({
  read: vi.fn<
    (
      context: GitReadContext,
      consume: (operation: GitReadOperation) => Promise<string>,
    ) => Promise<string>
  >(),
  pathAllowed: vi.fn(async (_operation: GitReadOperation, path: string) => path === "notes.txt"),
}));
vi.mock("../src/ant/git-read-operation.js", () => ({ withGitRead: git.read }));
vi.mock("../src/ant/git-scope.js", async (load) => ({
  ...(await load<typeof GitScope>()),
  gitPathAllowed: git.pathAllowed,
}));
vi.mock("node:child_process", () => ({
  execFile: () => {
    throw new Error("Pure Git contracts cannot execute a process");
  },
  spawn: () => {
    throw new Error("Pure Git contracts cannot execute a process");
  },
}));

const facts: GitWorkspaceFacts = {
  branch: "main",
  detached: false,
  unborn: false,
  dirtyCount: 2,
  omittedCount: 1,
  remoteState: "available",
  repositoryUrl: "https://github.com/a/b",
};

describe("WIKI-061 Git version capability", () => {
  const workspaceRoot = "/pure-fixture-must-not-be-opened";
  const assertCurrent = () => undefined;
  const context = { workspaceRoot, assertCurrent };

  function setup() {
    const executable = "/trusted-fixture/git";
    const run = vi.fn<HuntGitReadExecution["run"]>();
    const execution: HuntGitReadExecution = {
      executable,
      windowsOwner: false,
      assertCurrent,
      assertExecutable: assertCurrent,
      run,
    };
    const reader = new HuntGitProbeReader({
      readExecution: () => execution,
      assertSettled: assertCurrent,
      guard: assertCurrent,
      executable: () => executable,
      signal: () => new AbortController().signal,
      progress: assertCurrent,
      register: assertCurrent,
      remaining: () => 4096,
      consume: assertCurrent,
      deadline: () => Date.now() + 1000,
      recordProgressFailure: assertCurrent,
    });
    return {
      run,
      probe: () =>
        reader.version({
          cwd: workspaceRoot,
          ceiling: workspaceRoot,
          assert: assertCurrent,
          check: async () => undefined,
        }),
    };
  }

  it.each([
    ["--no-lazy-fetch", "\n"],
    ["--no-optional-locks", "\r\n"],
  ])(
    "shows the original %s refusal in the probe and explicit Git tool",
    async (option, newline) => {
      const { run, probe } = setup();
      const stderr = "unknown option: " + option + newline + "PRIVATE DIAGNOSTIC";
      run.mockResolvedValueOnce({
        code: 129,
        stdout: "",
        stderr,
        stdoutBytes: Buffer.alloc(0),
        stderrBytes: Buffer.from(stderr),
      });
      const error: unknown = await probe().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(GitReadError);
      expect(error).toMatchObject({
        code: "version-capability",
        readFailure: { kind: "unavailable", cause: { code: 129, option } },
      });
      expect(run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          args: ["--version"],
          prefix: expect.arrayContaining(["--no-lazy-fetch", "--no-optional-locks"]),
          env: expect.objectContaining({ LC_ALL: "C", GIT_NO_LAZY_FETCH: "1" }),
        }),
      );
      if (!(error instanceof GitReadError)) throw new Error("Expected typed Git failure");
      expect(error.message).toContain("PATH");
      expect(error.message).not.toContain("PRIVATE DIAGNOSTIC");
      git.read.mockRejectedValueOnce(error);
      const tool = await executeGitTool("git_status", {}, context);
      expect(tool).toMatchObject({
        isError: true,
        output: "错误：" + error.message,
        readFailure: error.readFailure,
      });
      expect(() => gitSucceeded({ stdout: "", stderr, exitCode: 129 })).toThrow(error.message);
    },
  );

  it.each([
    [128, "unknown option: --no-lazy-fetch\n"],
    [129, "unknown option: --no-lazy-fetch-extra\n"],
    [129, "fatal: separate failure\nunknown option: --no-lazy-fetch\n"],
  ] as const)("keeps unrelated process failures generic (%s, %j)", async (code, stderr) => {
    const { run, probe } = setup();
    run.mockResolvedValueOnce({
      code,
      stdout: "",
      stderr,
      stdoutBytes: Buffer.alloc(0),
      stderrBytes: Buffer.from(stderr),
    });
    await expect(probe()).rejects.toThrow("同可信Git实际版本读取未完成");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the original unconfirmed close ahead of the version hint", async () => {
    const { run, probe } = setup();
    const error = new GitReadError("close", {
      kind: "unconfirmed",
      cause: new Error("unknown option: --no-lazy-fetch"),
      confirmClose: async () => undefined,
    });
    run.mockRejectedValueOnce(error);
    await expect(probe()).rejects.toBe(error);
    expect(gitReadFailureMessage(error)).toBe("Git读取未完成，原进程/输出关闭仍未确认");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reads a compatible version through the same fixed command", async () => {
    const { run, probe } = setup();
    const stdout = "git version 2.55.0\n";
    run.mockResolvedValueOnce({
      code: 0,
      stdout,
      stderr: "",
      stdoutBytes: Buffer.from(stdout),
      stderrBytes: Buffer.alloc(0),
    });
    await expect(probe()).resolves.toMatchObject({ major: 2, minor: 55, vendor: "upstream" });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("W-G1 pure four-tool contracts", () => {
  it("advertises the four tools with strict object parameters and bounded values", () => {
    const specs = gitToolSpecs();
    expect(specs.map((tool) => tool.name).sort()).toEqual([
      "git_blame",
      "git_diff",
      "git_log",
      "git_status",
    ]);
    for (const spec of specs)
      expect(spec.parameters).toMatchObject({ type: "object", additionalProperties: false });
    expect(specs.find((tool) => tool.name === "git_log")?.parameters).toMatchObject({
      properties: { count: { type: "integer", minimum: 1, maximum: 100 } },
    });
    expect(specs.find((tool) => tool.name === "git_blame")?.parameters).toMatchObject({
      required: ["file"],
      properties: { file: { type: "string", minLength: 1, maxLength: 4096 } },
    });
  });

  it.each([
    ["git_status", null],
    ["git_status", []],
    ["git_status", "{"],
    ["git_status", " ".repeat(8193)],
    ["unknown_git_tool", {}],
    ["git_status", { extra: true }],
    ["git_log", { count: null }],
    ["git_log", { count: 0 }],
    ["git_log", { count: 101 }],
    ["git_log", { count: 1.5 }],
    ["git_log", { count: "10" }],
    ["git_log", { count: 10, extra: true }],
    ["git_diff", { file: "" }],
    ["git_diff", { file: "/outside-workspace" }],
    ["git_diff", { file: "a\u0000b" }],
    ["git_diff", { file: "界".repeat(1366) }],
    ["git_blame", {}],
  ] as const)(
    "rejects %s malformed input before entering its original execution guard",
    async (name, args) => {
      let guardCalls = 0;
      const context: GitReadContext = {
        workspaceRoot: "/pure-fixture-must-not-be-opened",
        assertCurrent: () => {
          guardCalls++;
          throw new Error("Malformed input must not enter Git execution");
        },
      };
      const result = await executeGitTool(name, args, context);
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/^错误：/u);
      expect(result.readFailure).toBeUndefined();
      expect(guardCalls).toBe(0);
    },
  );

  it.each([
    [undefined, "暂存区和工作区的已跟踪文件均无差异"],
    ["notes.txt", "所选路径无已暂存或未暂存的已跟踪文件差异"],
  ])("reports the actual empty tracked comparison scope for %s", async (file, message) => {
    const read = vi.fn<(request: GitReadRequest) => Promise<GitReadOutput>>(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    }));
    const context: GitReadContext = {
      workspaceRoot: "/pure-fixture-must-not-be-opened",
      assertCurrent: () => undefined,
    };
    git.read.mockImplementationOnce(async (_context, consume) =>
      consume({
        boundary: { logicalRoot: context.workspaceRoot, realRoot: context.workspaceRoot },
        assertCurrent: context.assertCurrent,
        hasActiveWork: false,
        finish: async () => undefined,
        read,
        readBytes: async () => {
          throw new Error("Unexpected raw Git operation");
        },
      }),
    );
    const args = file === undefined ? {} : { file };
    const result = await executeGitTool("git_diff", args, context);
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain(message);
    expect(result.output).toContain("git_status 查看未跟踪文件");
    expect(read.mock.calls.map(([request]) => request)).toEqual(
      ["staged", "worktree"].map((part) => ({
        kind: "diff",
        part,
        view: "names",
        files: file === undefined ? [] : [file],
      })),
    );
  });
});

describe("W-G2 structured current facts and redaction", () => {
  it("preserves incomplete-repository facts as one schema-valid optional message", () => {
    const original = structuredClone(facts);
    const context = gitWorkspaceContext(facts);
    expect(context).toMatchObject({
      version: 1,
      source: "git-workspace-snapshot",
      workspace: "current-execution-root",
      branch: "main",
      dirtyCount: 2,
      omittedCount: 1,
      remoteState: "available",
    });
    expect(gitWorkspaceSchema.safeParse(context).success).toBe(true);
    const message = projectGitContext(context, 1000);
    expect(message?.role).toBe("system");
    expect(JSON.parse(message?.content ?? "null")).toEqual(context);
    expect(projectGitContext(context, 0)).toBeUndefined();
    expect(facts).toEqual(original);
  });

  it("bounds branch bytes without admitting control characters or an inconsistent remote", () => {
    const context = gitWorkspaceContext({ ...facts, branch: "界".repeat(300) + "\n\u0000" });
    expect(context.branchTruncated).toBe(true);
    expect(Buffer.byteLength(context.branch)).toBeLessThanOrEqual(512);
    expect(context.branch).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(() => gitWorkspaceContext({ ...facts, remoteState: "unavailable" })).toThrow();
    expect(
      gitWorkspaceSchema.safeParse({ ...gitWorkspaceContext(facts), extra: true }).success,
    ).toBe(false);
  });

  it.each([
    ["https://user:token@github.com/a/b?secret=value#private", "https://github.com/a/b"],
    ["https://github.com/a/b", "https://github.com/a/b"],
    ["git@github.com:a/b", "github.com:a/b"],
    ["file:///private/repo", ""],
    ["/private/repo", ""],
    ["../private/repo", ""],
    ["https://github.com/a/b\nprivate", ""],
  ])("removes credentials and local or unsupported locations from %s", (url, expected) => {
    expect(sanitizeGitUrl(url)).toBe(expected);
  });
});

describe("W-G3 git 危险结构化拦截", () => {
  it("矩阵：force-push/force-with-lease=false/--delete/--all 拒；普通 push 放行", () => {
    expect(isDangerousGitCommand(["git", "push"])).toBe(false);
    expect(isDangerousGitCommand(["git", "push", "origin", "main"])).toBe(false);
    expect(isDangerousGitCommand(["git", "push", "--force"])).toBe(true);
    expect(isDangerousGitCommand(["git", "push", "-f", "origin", "main"])).toBe(true);
    expect(isDangerousGitCommand(["git", "push", "--force-with-lease=false"])).toBe(true);
    expect(isDangerousGitCommand(["git", "push", "--delete", "origin", "main"])).toBe(true);
    expect(isDangerousGitCommand(["git", "push", "--all"])).toBe(true);
    expect(isDangerousGitCommand(["git", "push", "--mirror"])).toBe(true);
  });

  it("reset --hard/clean -f/checkout -- ./reflog expire/filter-branch 拒；安全变体放行", () => {
    expect(isDangerousGitCommand(["git", "reset", "--hard", "HEAD~1"])).toBe(true);
    expect(isDangerousGitCommand(["git", "reset", "HEAD~1"])).toBe(false);
    expect(isDangerousGitCommand(["git", "reset", "--soft", "HEAD~1"])).toBe(false);
    expect(isDangerousGitCommand(["git", "clean", "-fd"])).toBe(true);
    expect(isDangerousGitCommand(["git", "clean", "-n"])).toBe(false);
    expect(isDangerousGitCommand(["git", "clean", "-fdn"])).toBe(false);
    expect(isDangerousGitCommand(["git", "checkout", "--", "."])).toBe(true);
    expect(isDangerousGitCommand(["git", "checkout", "--", "src/a.ts"])).toBe(false);
    expect(isDangerousGitCommand(["git", "checkout", "main"])).toBe(false);
    expect(isDangerousGitCommand(["git", "reflog", "expire", "--all"])).toBe(true);
    expect(isDangerousGitCommand(["git", "filter-branch", "--env-filter", "x"])).toBe(true);
    expect(isDangerousGitCommand(["git", "status"])).toBe(false);
    expect(isDangerousGitCommand(["git", "log", "-5"])).toBe(false);
    expect(isDangerousGitCommand(["git", "commit", "-m", "test"])).toBe(false);
  });
});
