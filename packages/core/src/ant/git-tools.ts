/**
 * git 只读工具组（DDD28 §4.1）：status/diff/log/blame 结构化。
 * 四工具使用原scope/预算的固定GitRead动作与真实ToolResult。
 * legacy git()/workspaceDiff保持DDD30原归属；该路径尚未接本轮runner。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isAbsolute } from "node:path";
import { GitReadError } from "./git-read.js";
import { gitReadFailureMessage } from "./git-read-error.js";
import { withGitRead } from "./git-read-operation.js";
import type { GitReadContext } from "./git-read.js";
import { gitFields, parseGitLog, parseGitStatus, renderGitBlame } from "./git-parsers.js";
import type { GitStatusFile, GitStatusResult } from "./git-parsers.js";
import { gitPathAllowed, gitRepositoryRoot, gitSucceeded, gitWorkspacePath } from "./git-scope.js";
import { toolOutput } from "./tool-read.js";
import type { ToolResult } from "./tools.js";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;

async function git(
  workspaceRoot: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return run("git", [...args], {
    cwd: workspaceRoot,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
}

export interface WorkspaceDiffResult {
  readonly isGitRepo: boolean;
  readonly text: string;
  readonly truncated: boolean;
  readonly untrackedCount: number;
}

const WORKSPACE_DIFF_MAX = 64 * 1024;
const UNTRACKED_FILE_LIMIT = 200;

/**
 * 工作区改动全览（DDD30 D 组，codex get_git_diff 配方）：
 * tracked=git diff（--no-ext-diff/--no-textconv）；untracked=ls-files --others 逐文件
 * diff --no-index <空设备>。安全细节照搬 codex：-c core.hooksPath=空设备（禁钩子）；
 * --no-ext-diff 等参数已由 git() 直传保证（无 shell）。untracked>200 聚合为列表（防大仓慢）。
 */
export async function workspaceDiff(
  workspaceRoot: string,
  opts: { path?: string } = {},
): Promise<WorkspaceDiffResult> {
  if (!(await isInGitRepo(workspaceRoot))) {
    return { isGitRepo: false, text: "", truncated: false, untrackedCount: 0 };
  }
  // codex 安全配方：禁用仓库配置的钩子（win=NUL / unix=/dev/null）
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const base = ["-c", `core.hooksPath=${nullDevice}`];
  const diffArgs = [
    ...base,
    "diff",
    "--no-textconv",
    "--no-ext-diff",
    "--submodule=short",
    "--ignore-submodules=dirty",
    ...(opts.path !== undefined ? ["--", opts.path] : []),
  ];
  const parts: string[] = [];
  let truncated = false;
  let untrackedCount = 0;
  try {
    const { stdout: tracked } = await git(workspaceRoot, diffArgs);
    parts.push(tracked);
    if (opts.path === undefined) {
      const { stdout: others } = await git(workspaceRoot, [
        ...base,
        "ls-files",
        "--others",
        "--exclude-standard",
      ]);
      const files = others
        .split("\n")
        .map((f) => f.trim())
        .filter((f) => f.length > 0);
      untrackedCount = files.length;
      if (files.length > UNTRACKED_FILE_LIMIT) {
        // 大仓防慢：聚合列表不逐文件 diff（DDD30 评审整改②）
        parts.push(
          `\n（${files.length} 个未跟踪文件，超出 ${UNTRACKED_FILE_LIMIT} 上限——列表如下，不逐个展开）\n` +
            files.slice(0, UNTRACKED_FILE_LIMIT).join("\n") +
            `\n…（另 ${files.length - UNTRACKED_FILE_LIMIT} 个）`,
        );
      } else {
        for (const file of files) {
          // git diff --no-index 有差异时退出码 1（非错误）——从拒绝对象里取回 stdout
          const { stdout } = await git(workspaceRoot, [
            ...base,
            "diff",
            "--no-textconv",
            "--no-ext-diff",
            "--no-index",
            nullDevice,
            file,
          ]).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
          if (stdout.length > 0) parts.push(stdout);
        }
      }
    }
  } catch {
    // git 可用性中途失败——返回已收集部分
  }
  let text = parts.join("\n");
  if (text.length > WORKSPACE_DIFF_MAX) {
    text = text.slice(0, WORKSPACE_DIFF_MAX);
    truncated = true;
  }
  return { isGitRepo: true, text, truncated, untrackedCount };
}

export async function isInGitRepo(workspaceRoot: string): Promise<boolean> {
  try {
    await git(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

export async function gitStatus(
  context: GitReadContext,
): Promise<GitStatusResult & { omittedFiles: number }> {
  return withGitRead(context, async (op) => {
    const repository = await gitRepositoryRoot(op);
    const status = parseGitStatus(gitSucceeded(await op.read({ kind: "status" })));
    const files: GitStatusFile[] = [];
    let omittedFiles = 0;
    for (const file of status.files) {
      const path = gitWorkspacePath(op, repository, file.path);
      const originalPath =
        file.originalPath === undefined
          ? undefined
          : gitWorkspacePath(op, repository, file.originalPath);
      if (
        !(await gitPathAllowed(op, path)) ||
        (originalPath !== undefined && !(await gitPathAllowed(op, originalPath)))
      ) {
        omittedFiles++;
        continue;
      }
      files.push({ ...file, path, ...(originalPath === undefined ? {} : { originalPath }) });
    }
    op.assertCurrent();
    return { ...status, files, omittedFiles };
  });
}

export async function gitDiff(context: GitReadContext, file?: string): Promise<string> {
  return withGitRead(context, async (op) => {
    if (file !== undefined && !(await gitPathAllowed(op, file)))
      throw new Error("git_diff文件越出原工作区或无法确认读取范围");
    const sets: { part: "staged" | "worktree"; files: string[] }[] = [];
    let omitted = 0;
    // Obtain BOTH complete, bounded path lists before asking for any body.
    for (const part of ["staged", "worktree"] as const) {
      const names = gitFields(
        gitSucceeded(
          await op.read({
            kind: "diff",
            part,
            view: "names",
            files: file === undefined ? [] : [file],
          }),
        ),
        10_000,
      );
      const allowed: string[] = [];
      for (const path of names) {
        if (path === "" || isAbsolute(path) || path.includes("\0"))
          throw new Error("Git差异文件清单无效");
        if (await gitPathAllowed(op, path)) allowed.push(path);
        else omitted++;
      }
      sets.push({ part, files: [...new Set(allowed)] });
    }
    const parts: string[] = [];
    for (const set of sets) {
      if (set.files.length === 0) continue;
      const batches: string[][] = [];
      let batch: string[] = [],
        bytes = 0;
      for (const path of set.files) {
        const size = Buffer.byteLength(path) + 1;
        if (batch.length !== 0 && (batch.length >= 256 || bytes + size > 7 * 1024)) {
          batches.push(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(path);
        bytes += size;
      }
      if (batch.length !== 0) batches.push(batch);
      const stats: string[] = [],
        patches: string[] = [];
      for (const files of batches) {
        for (const path of files) {
          if (!(await gitPathAllowed(op, path)))
            throw new Error("Git差异路径在正文读取前失去原范围");
        }
        stats.push(
          gitSucceeded(await op.read({ kind: "diff", part: set.part, view: "stat", files })),
        );
        // Check the same original boundary again before a distinct body dispatch.
        for (const path of files) {
          if (!(await gitPathAllowed(op, path)))
            throw new Error("Git差异路径在正文读取前失去原范围");
        }
        patches.push(
          gitSucceeded(await op.read({ kind: "diff", part: set.part, view: "patch", files })),
        );
      }
      parts.push(
        "[" +
          (set.part === "staged" ? "已暂存" : "工作区") +
          "统计]\n" +
          stats.join("\n") +
          "\n[" +
          (set.part === "staged" ? "已暂存" : "工作区") +
          "变更]\n" +
          patches.join("\n"),
      );
    }
    op.assertCurrent();
    const emptyComparison =
      file === undefined
        ? "暂存区和工作区的已跟踪文件均无差异"
        : "所选路径无已暂存或未暂存的已跟踪文件差异";
    return toolOutput(
      parts.length === 0
        ? omitted === 0
          ? `（${emptyComparison}。用 git_status 查看未跟踪文件。）`
          : "（有变更，但没有获准的正文路径）"
        : parts.join("\n\n"),
      omitted === 0
        ? []
        : ["已省略" + String(omitted) + "个无法确认原工作区读取范围的路径；结果不完整"],
    );
  });
}

export async function gitLog(context: GitReadContext, count: number): Promise<string> {
  if (!Number.isSafeInteger(count) || count < 1 || count > 100)
    throw new Error("count必须为1～100的安全整数");
  return withGitRead(context, async (op) => {
    const head = await op.read({ kind: "head" });
    if (head.exitCode === 1 && head.stdout === "" && head.stderr === "") {
      const status = parseGitStatus(gitSucceeded(await op.read({ kind: "status" })));
      if (status.unborn) return "（当前分支尚无提交历史）";
      throw new Error("当前Git分支HEAD不可用，未冒充空仓库");
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(gitSucceeded(head)))
      throw new Error("Git HEAD记录无效");
    const entries = parseGitLog(gitSucceeded(await op.read({ kind: "log", count })), count);
    return entries.length === 0
      ? "（无提交历史）"
      : toolOutput(
          entries
            .map(
              (e) =>
                e.sha.slice(0, 8) +
                " " +
                JSON.stringify(e.author) +
                " " +
                e.date +
                " — " +
                JSON.stringify(e.message),
            )
            .join("\n"),
        );
  });
}

export async function gitBlame(context: GitReadContext, file: string): Promise<string> {
  return withGitRead(context, async (op) => {
    if (!(await gitPathAllowed(op, file)))
      throw new Error("git_blame文件越出原工作区或无法确认读取范围");
    return toolOutput(renderGitBlame(gitSucceeded(await op.read({ kind: "blame", file }))));
  });
}

export function gitToolSpecs(): ToolSpecLike[] {
  return [
    {
      name: "git_status",
      description:
        "查看 git 仓库状态：当前分支、领先/落后、文件变更分类（index/worktree双面及conflict/staged/unstaged/untracked）。只读。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "git_diff",
      description:
        "查看已跟踪文件的 git 变更（统一 diff）：工作区和暂存区两段及统计。可选 file 过滤相对路径。用 git_status 查看未跟踪文件。只读；写操作（commit/push）用 bash。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "限定单文件的相对路径（可选）",
          },
        },
      },
    },
    {
      name: "git_log",
      description:
        "查看 git 提交历史（最近 N 条结构化：sha/作者/日期/消息）。默认 10 条，最多 100。只读。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          count: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "条数（默认10，1～100安全整数）",
          },
        },
      },
    },
    {
      name: "git_blame",
      description: "查看文件行级归属（每行的提交与作者）。大文件自动摘要为作者统计。只读。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: { type: "string", minLength: 1, maxLength: 4096, description: "文件相对路径" },
        },
        required: ["file"],
      },
    },
  ];
}

interface ToolSpecLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export async function executeGitTool(
  name: string,
  args: unknown,
  context: GitReadContext,
): Promise<ToolResult> {
  const fail = (message: string): ToolResult => ({
    output: toolOutput("错误：" + message),
    isError: true,
  });
  let parsed: unknown;
  try {
    if (typeof args === "string" && Buffer.byteLength(args) > 8 * 1024)
      return fail("Git参数超过8KiB");
    parsed = typeof args === "string" ? (JSON.parse(args) as unknown) : args;
  } catch {
    return fail("参数不是合法JSON对象");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return fail("参数必须是JSON对象");
  const record = parsed as Record<string, unknown>;
  const fields =
    name === "git_status"
      ? []
      : name === "git_log"
        ? ["count"]
        : name === "git_diff" || name === "git_blame"
          ? ["file"]
          : undefined;
  if (fields === undefined) return fail("未知Git工具");
  if (Object.keys(record).some((key) => !fields.includes(key))) return fail("包含未知Git参数");
  const file = record.file;
  if (
    file !== undefined &&
    (typeof file !== "string" ||
      file === "" ||
      file.includes("\0") ||
      Buffer.byteLength(file) > 4096 ||
      isAbsolute(file))
  )
    return fail("file必须为非空、有界、无NUL的相对文件路径");
  if (name === "git_blame" && typeof file !== "string") return fail("git_blame需要file");
  const count = record.count ?? 10;
  if (
    name === "git_log" &&
    (!Number.isSafeInteger(count) ||
      (count as number) < 1 ||
      (count as number) > 100 ||
      record.count === null)
  )
    return fail("count必须为1～100的安全整数");
  try {
    context.signal?.throwIfAborted();
    context.assertCurrent();
    let output: string;
    if (name === "git_status") {
      const status = await gitStatus(context);
      const tracking =
        status.ahead === undefined && status.behind === undefined
          ? ""
          : "（ahead " + String(status.ahead ?? 0) + "/behind " + String(status.behind ?? 0) + "）";
      const lines = status.files.map(
        (f) =>
          f.state +
          " index=" +
          JSON.stringify(f.index) +
          " worktree=" +
          JSON.stringify(f.worktree) +
          " " +
          JSON.stringify(f.path) +
          (f.originalPath === undefined ? "" : " ← " + JSON.stringify(f.originalPath)),
      );
      output = toolOutput(
        "分支：" +
          JSON.stringify(status.branch) +
          (status.unborn ? "（尚无提交）" : "") +
          tracking +
          "\n" +
          (lines.length !== 0
            ? lines.join("\n")
            : status.omittedFiles === 0
              ? "（工作区干净）"
              : "（无获准的文件状态）"),
        status.omittedFiles === 0
          ? []
          : ["已省略" + String(status.omittedFiles) + "个范围未确认的记录；结果不完整"],
      );
    } else if (name === "git_diff") output = await gitDiff(context, file as string | undefined);
    else if (name === "git_log") output = await gitLog(context, count as number);
    else output = await gitBlame(context, file as string);
    return { output: toolOutput(output) };
  } catch (error) {
    // Transfer an original failed close BEFORE any fallible guard/observer/storage check.
    if (error instanceof GitReadError)
      return {
        ...fail(gitReadFailureMessage(error)),
        readFailure: error.readFailure,
      };
    context.signal?.throwIfAborted();
    context.assertCurrent();
    return fail(error instanceof Error ? error.message : "Git读取失败");
  }
}
