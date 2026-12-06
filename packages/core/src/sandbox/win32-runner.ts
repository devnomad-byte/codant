/**
 * Windows ACL 受限执行 runner（DDD16 T8）：deepseek-harness
 * sandbox-windows-acl/runner.ts 复刻。
 * 沙箱接缝用来取代调用方命令的 argv 前缀包装进程：造带 workspace
 * 写 SID 允许清单的 WRITE_RESTRICTED Token，以调用方 stdio 继承方式
 * 在其下生成被包裹 argv，镜像子进程退出码，退出时回收 temp 授予
 * （workspace ACE 常驻作复用缓存）。
 *
 * 稳定 argv 契约（接缝组装；原生 exe 替代品保持同契约）：
 *   [node, win32-runner-entry.js, --workspace, <dir>, --temp, <dir>,
 *    --mode, <read-only|workspace-write>,
 *    [--write-sid, <S-1-4-…>, --temp-write-sid, <S-1-4-…>], --, <argv...>]
 *
 * --write-sid + --temp-write-sid 成对出现 = 接缝持有授予契约：调用方
 * 已物化互异的 workspace 与私有 temp ACE 并持有其回收，runner 既不
 * 授予也不回收（manageDacls: false），两值与所属路径交叉校验。
 * 不带该对（独立使用）时 workspace-write 把 --temp 当根，创建随机
 * 私有子目录，派生自己的 temp SID，子进程退出后删除该目录。
 * 两种流程下 runner 都在生成前把自己进程的 TMP/TEMP 重写为私有目录，
 * 子进程继承该环境块（lpEnvironment NULL；经 koffi 传显式块会让
 * CreateProcessAsUserW 报 ERROR_INVALID_PARAMETER，实证）。read-only
 * 不动环境 temp 条目（那里的写反正被拒）。
 *
 * 失败契约：一切 runner 侧失败（坏 argv、目录缺失、Token/授予/生成
 * 错误）向 stderr 打印 `codant-sandbox-run: <detail>` 并退出 127——
 * 接缝的失败规则匹配该签名。子进程绝不无限制生成。
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AclSandbox } from "./win32-sandbox.js";
import { assertTempRootOutsideWorkspace } from "./win32-boundary.js";
import { tempWriteSid, workspaceWriteSid } from "./win32-sid.js";
import { win32Ffi } from "./win32-ffi.js";

export const RUNNER_SIGNATURE = "codant-sandbox-run";
export const RUNNER_FAILURE_EXIT = 127;

class RunnerFailure extends Error {}

/** 打印 runner 失败签名行并展开。 */
function fail(detail: string): never {
  process.stderr.write(`${RUNNER_SIGNATURE}: ${detail}\n`);
  throw new RunnerFailure(detail);
}

/** 解析后的 runner argv。 */
export interface ParsedRunnerArgs {
  workspace: string;
  temp: string;
  mode: "read-only" | "workspace-write";
  writeSid: string | undefined;
  tempWriteSid: string | undefined;
  /** --shell 原始 shell 命令（与 command 二选一）。 */
  shellCommand: string | undefined;
  command: string;
  args: string[];
}

/** 解析并校验 runner argv（未知参数/缺值/缺段 → RunnerFailure）。 */
export function parseRunnerArgs(raw: readonly string[]): ParsedRunnerArgs {
  let workspace: string | undefined;
  let temp: string | undefined;
  let mode: string | undefined;
  let writeSid: string | undefined;
  let parsedTempWriteSid: string | undefined;
  let shellCommand: string | undefined;
  let index = 0;
  for (; index < raw.length; index += 1) {
    const token = raw[index];
    if (token === "--") {
      index += 1;
      break;
    }
    index += 1;
    const value = raw[index];
    if (value === undefined) fail(`missing value after ${token}`);
    switch (token) {
      case "--workspace":
        workspace = value;
        break;
      case "--temp":
        temp = value;
        break;
      case "--mode":
        mode = value;
        break;
      case "--write-sid":
        writeSid = value;
        break;
      case "--temp-write-sid":
        parsedTempWriteSid = value;
        break;
      case "--shell":
        shellCommand = value;
        break;
      default:
        fail(`unknown argument: ${token}`);
    }
  }
  if (workspace === undefined) fail("missing --workspace");
  if (temp === undefined) fail("missing --temp");
  if (mode !== "read-only" && mode !== "workspace-write") fail(`unknown mode: ${String(mode)}`);
  const argv = raw.slice(index);
  const command = shellCommand === undefined ? argv[0] : "cmd";
  if (command === undefined) fail("missing command after --");
  return {
    workspace,
    temp,
    mode,
    writeSid,
    tempWriteSid: parsedTempWriteSid,
    shellCommand,
    command,
    args: shellCommand === undefined ? argv.slice(1) : ["/d", "/s", "/c"],
  };
}

/** 断言路径是已存在的目录。 */
export function requireDirectory(label: string, path: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    fail(`${label} is not an existing directory: ${path}`);
  }
}

/**
 * runner 主流程。返回子进程退出码（调用方镜像给 process.exitCode）。
 * 供 win32-runner-entry.ts 顶层调用与测试直接调用。
 */
export async function runWin32Runner(raw: readonly string[]): Promise<number> {
  const parsed = parseRunnerArgs(raw);
  // 两模式都校验两个目录：接缝传了坏根必须在 runner 边界大声失败，
  // 绝不带病进子进程。
  requireDirectory("--workspace", parsed.workspace);
  requireDirectory("--temp", parsed.temp);

  const seamManaged = parsed.writeSid !== undefined || parsed.tempWriteSid !== undefined;
  if (parsed.mode === "read-only" && seamManaged) {
    fail("read-only does not accept --write-sid or --temp-write-sid");
  }
  if (
    parsed.mode === "workspace-write" &&
    (parsed.writeSid === undefined) !== (parsed.tempWriteSid === undefined)
  ) {
    fail("workspace-write requires --write-sid and --temp-write-sid together");
  }
  if (parsed.mode === "workspace-write") {
    assertTempRootOutsideWorkspace(parsed.workspace, parsed.temp);
  }

  const api = win32Ffi();
  // 忽略本进程的 CTRL+C：受限子进程（同控制台）继续处理自己的；
  // runner 必须活到回收授予并镜像子进程退出码。
  if (api.setConsoleCtrlHandler(null, 1) === 0) {
    fail(`SetConsoleCtrlHandler failed (Win32 ${api.getLastError()})`);
  }

  let ownedTempDir: string | undefined;
  let sandbox: AclSandbox | undefined;
  let initialized = false;
  try {
    let privateTempDir: string | null = null;
    let writeSid: string | undefined;
    let privateTempSid: string | undefined;
    if (parsed.mode === "workspace-write") {
      writeSid = workspaceWriteSid(parsed.workspace);
      if (seamManaged) {
        if (parsed.writeSid !== writeSid) fail("--write-sid does not match --workspace");
        privateTempDir = parsed.temp;
        privateTempSid = tempWriteSid(privateTempDir);
        if (parsed.tempWriteSid !== privateTempSid) fail("--temp-write-sid does not match --temp");
      } else {
        ownedTempDir = mkdtempSync(join(parsed.temp, "codant-"));
        privateTempDir = ownedTempDir;
        privateTempSid = tempWriteSid(privateTempDir);
      }
    }
    sandbox = new AclSandbox({
      writableDirs: parsed.mode === "workspace-write" ? [parsed.workspace] : [],
      tempDir: privateTempDir,
      mode: parsed.mode,
      ...(writeSid === undefined ? {} : { writeSid }),
      ...(privateTempSid === undefined ? {} : { tempWriteSid: privateTempSid }),
      manageDacls: !seamManaged,
    });
    sandbox.init();
    initialized = true;

    if (privateTempDir !== null) {
      if (api.setEnvironmentVariableW("TMP", privateTempDir) === 0) {
        fail(`SetEnvironmentVariableW TMP failed (Win32 ${api.getLastError()})`);
      }
      if (api.setEnvironmentVariableW("TEMP", privateTempDir) === 0) {
        fail(`SetEnvironmentVariableW TEMP failed (Win32 ${api.getLastError()})`);
      }
    }

    const child = sandbox.spawn({
      command: parsed.command,
      args: parsed.args,
      // --shell：cmd.exe 不解析 MSVCRT \" 转义——原生命令行原样内联
      // （node exec 的 windowsVerbatimArguments 同款约束）。
      ...(parsed.shellCommand !== undefined
        ? { commandLine: `cmd /d /s /c ${parsed.shellCommand}` }
        : {}),
      stdio: "inherit",
    });
    const result = await child.wait();
    return result.exitCode;
  } finally {
    // 清理失败不得掩盖子进程退出码：报告后继续。
    if (initialized) {
      try {
        sandbox?.dispose();
      } catch (error) {
        process.stderr.write(
          `${RUNNER_SIGNATURE}: cleanup: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    if (ownedTempDir !== undefined) {
      try {
        rmSync(ownedTempDir, { recursive: true, force: true });
      } catch (error) {
        process.stderr.write(
          `${RUNNER_SIGNATURE}: cleanup: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  }
}

/**
 * 组装 spawn runner 的完整 argv（V 组 executeSandboxed 用）。
 * shellCommand 模式：`--shell <原始命令>`（runner 以 cmd /d /s /c 原样
 * 内联执行）；argv 模式：`-- <command> <args…>`。
 * seamManaged=true 时带上接缝已物化授予的 SID 对。
 */
export function buildWin32RunnerArgv(options: {
  runnerEntry: string;
  workspace: string;
  tempRoot: string;
  mode: "read-only" | "workspace-write";
  writeSid?: string;
  tempWriteSid?: string;
  command?: string;
  args?: readonly string[];
  shellCommand?: string;
}): string[] {
  const argv = [
    options.runnerEntry,
    "--workspace",
    options.workspace,
    "--temp",
    options.tempRoot,
    "--mode",
    options.mode,
  ];
  if (options.writeSid !== undefined && options.tempWriteSid !== undefined) {
    argv.push("--write-sid", options.writeSid, "--temp-write-sid", options.tempWriteSid);
  }
  if (options.shellCommand !== undefined) {
    argv.push("--shell", options.shellCommand);
  } else {
    argv.push("--", options.command ?? "", ...(options.args ?? []));
  }
  return argv;
}

/**
 * 解析 runner 入口的绝对路径（编译产物 dist/sandbox/win32-runner-entry.js）。
 * 依序探测：dist 同名兄弟（生产）→ src 相对的 dist 产物（vitest/tsx
 * 源码模式）。都未命中返回 undefined——调用方降级或先构建。
 */
export function resolveWin32RunnerEntry(): string | undefined {
  const candidates = [
    new URL("./win32-runner-entry.js", import.meta.url),
    new URL("../../dist/sandbox/win32-runner-entry.js", import.meta.url),
  ];
  for (const candidate of candidates) {
    const compiled = fileURLToPath(candidate);
    if (existsSync(compiled)) return compiled;
  }
  return undefined;
}

/** 顶层失败收敛：RunnerFailure 已打印；其他错误补印并退出 127。 */
export function runnerFailureExit(error: unknown): number {
  if (!(error instanceof RunnerFailure)) {
    process.stderr.write(
      `${RUNNER_SIGNATURE}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  return RUNNER_FAILURE_EXIT;
}
