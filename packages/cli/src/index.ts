#!/usr/bin/env node
import { readFile } from "node:fs/promises";

// Replaced from this package's metadata by the standalone executable builder.
declare const __CODANT_CLI_VERSION__: string;

const execHelp = `  exec <prompt> 非交互执行，按需启动并连接同一本地后台
  exec resume --last <新提示词> 恢复最近归档exec；新提交不继承旧授权
    提示词支持多词/多行；'-' 显式读stdin，管道stdin与参数以空行连接
    --json          stdout仅JSONL回执/有界事件/一个最终结果；诊断在stderr
    --progress      显式输出等待提示；--json 时新增 exec/progress 帧（可丢弃）
    -o, --output-last-message <文件> 保存完整答复；写入或关闭失败非零退出
    --mode <plan|confirm|auto|full> 默认confirm；非交互审批立即拒绝
    --model <alias> 本次模型；--ephemeral 不建可恢复档/自动记忆，审计保留
    --image <路径> 可重复至4张png/jpeg/gif/webp，每张base64字符≤5MiB
    --check <ID>  按用户配置的可信 artifact 条件验收本次文件成果，可重复指定
    --skip-git-repo-check 跳过仓库入口检查，仍保原沙箱和审批
    --              后续全部作为正文；未知/重复/缺值选项会明确拒绝
`;

const help = `Codant · 码蚁

Usage: codant [command]

  (bare)        Start the interactive terminal UI (requires an interactive TTY)
  --help        Show this help
  --version     Show the local package version
  serve         Run the local daemon in the foreground; Ctrl+C stops it
  serve --recover-lock  Preserve an unreadable daemon lock and start in the foreground (Windows)
  serve --recover-task-store  Preserve the task database, validate recovery, and start in the foreground (Windows)
  stop [--ascii] Stop the daemon; --ascii shows English status and errors
${execHelp}  serve --ide [port] Start an authenticated IDE bridge (port 1..65535; default random)
  serve --stdio Relay stdin/stdout to the running daemon (same as bridge)
  bridge        Relay a stdio client to the running daemon (byte-transparent)
  ping          Check the running daemon through initialize + ping
  mcp           Manage MCP servers/tools through the current daemon (mcp help)
  network       Inspect complete tool network policy through the daemon (network status)
  sandbox       Inspect status/resources (--offline/--json); explicit local setup
  computer      同连接交互授权、状态与停止（computer help）
  rules         查阅和撤销持久命令规则（rules help）
  screen        选择窗口/区域/显示器截图并保存到新PNG文件（screen help）
  mcp-server    Run codant as an MCP server (stdio; for other agents/IDEs)
  model list    List configured models and credential status (offline)
  model capabilities <alias> [--vision on|off]  Query or set declared image support (unverified)
  model test    Run the four-check smoke test on a model (via daemon)
    [alias] --vision  Test only a fixed builtin image; no user content or automatic capability grant
  model login   Save a provider API key into ~/.codant/auth.toml (key via stdin)
  model discover  Fetch vendor model lists and generate config entries
  model use     Set the default model alias
  model providers  List builtin/custom vendors and how to add one
  logs status|list|read|memory  Query request/daemon logs and local memory diagnostics
  model capacity  Show shared limits/requests; probe explicitly or query an original probe ID
  model setup   Interactive first-time setup wizard (login+discover+use)
  codant [--mode M] [-c]  Interactive TUI (-c/--continue: restore last session)
  chat [--mode M]  Interactive conversation (--mode plan|confirm|auto|full)
  resume [--mode M]  Restore last chat session with history
  history       List saved sessions without starting the daemon
  history --queue [--session ID] [--after SEQ] Read saved queue records from this workspace
  hunt "task"   Submit a real hunt to the swarm (uses configured model)
    --answer      Deliver an answer without workspace changes
    --check <id>  Select a configured check; repeat for multiple checks
    --from-task <UUID> [--from-artifact <UUID>] Reuse original retained workspace results
    --            Treat following arguments as the task title
  task history [ID] [filters]   Browse persistent swarm trees and complete execution history
  task changes ID [filters]    List retained file results (--source writes|candidate|delivered)
  task change ID ENTRY [--part diff|before|after]  Read a retained file result
  task list|show|evidence|cancel  Inspect full task pages, evidence or request cancellation
  task artifacts [--task <UUID>] [--cursor <cursor>] [--limit 1..32]
                          List retained artifacts with full IDs and original byte locators
  task artifact <entryId> [--cursor <cursor>] [--limit 1..2]
                          Read original retained manifest bytes as complete base64 pages
  memory list [--scope project|user|all] [--cursor <续点>] [--limit 1..20]
                          查看一页记忆元数据；默认当前项目
  memory show <完整ID>     查看完整卡JSON（有界续读，保留来源与正文）
  memory forget <完整ID>   明确删除记忆并等待确认
  memory usage [--offline|--online] [--cursor <续点>] [--limit 1..20] [--run <UUID>]
                          查询后台记忆用量；--online 可能启动后台并恢复待处理作业
  memory recovery list|show  只读查找和预览可能未完成的记忆文件

Options for the bare command, chat and resume in an interactive terminal:
  --no-animation  Disable the startup animation
  --ascii         Use ASCII art and English setup, session and approval controls

Interactive chat and real hunts require a configured model. Model requests
may contact the configured provider. This is an unpublished development build.
`;

const DUMB_TERMINAL_NOTICE = `codant 交互界面需要支持 ANSI/VT 的现代终端（如 Windows Terminal）。
当前终端报告 TERM=dumb 或缺少必需能力，已退回纯文本模式。
可用命令：codant serve（前台守护进程）、codant ping（探测服务）、
codant --version、codant --help。
`;

const TUI_DISPLAY_FLAGS = new Set(["--no-animation", "--ascii"]);
const INTERACTIVE_FLAGS = new Set([...TUI_DISPLAY_FLAGS, "-c", "--continue"]);

function isInteractiveEntry(args: readonly string[]): boolean {
  return args.every((arg) => INTERACTIVE_FLAGS.has(arg));
}

const PERMISSION_MODES = new Set(["plan", "confirm", "auto", "full"]);

/** 解析会话入口的 --mode M 旗标：返回模式与剩余旗标。 */
function parseModeFlag(args: readonly string[]): { mode: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let mode: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      if (arg.startsWith("--mode=")) {
        const value = arg.slice("--mode=".length);
        if (PERMISSION_MODES.has(value)) mode = value;
        else throw new Error(`Invalid --mode value: ${value} (plan|confirm|auto|full)`);
        continue;
      }
      const next = args[i + 1];
      if (next !== undefined && PERMISSION_MODES.has(next)) {
        mode = next;
        i += 1;
        continue;
      }
      throw new Error("--mode requires plan|confirm|auto|full");
    }
    rest.push(arg);
  }
  return { mode, rest };
}

function canInteract(): boolean {
  const stdin = process.stdin;
  const stdout = process.stdout;
  return (
    stdin.isTTY === true &&
    stdout.isTTY === true &&
    process.env.TERM !== "dumb" &&
    (stdout.columns ?? 0) > 0 &&
    (stdout.rows ?? 0) > 0 &&
    typeof stdin.setRawMode === "function"
  );
}

async function readVersion(): Promise<string> {
  if (typeof __CODANT_CLI_VERSION__ !== "undefined") return __CODANT_CLI_VERSION__;
  const metadata: unknown = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    typeof metadata.version !== "string"
  ) {
    throw new Error("Invalid package version");
  }
  return metadata.version;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "--codant-internal-skill-importer-v1") {
    if (args.length !== 1)
      throw new Error("Skill importer entry requires its exact internal argument.");
    const { runSkillGithubImporterEntry } = await import("@codant/api/skill-import-entry");
    await runSkillGithubImporterEntry();
    return;
  }

  const command = args[0] ?? "--help";
  if (
    args.length === 0 ||
    (command.startsWith("-") && command !== "--help" && command !== "--version")
  ) {
    const { mode, rest } = parseModeFlag(args);
    if (!isInteractiveEntry(rest)) {
      throw new Error(
        `Unknown option '${rest.find((arg) => !INTERACTIVE_FLAGS.has(arg)) ?? command}'. Run codant --help.`,
      );
    }
    if (canInteract()) {
      const { runTui } = await import("./tui/session.js");
      const version = await readVersion();
      const code = await runTui(
        {
          animation: !rest.includes("--no-animation"),
          ascii: rest.includes("--ascii"),
          ...(mode !== undefined ? { mode } : {}),
          ...(rest.includes("-c") || rest.includes("--continue") ? { continueLast: true } : {}),
        },
        version,
      );
      // 探测等待中的本地连接由进程退出关闭；显式结束避免计时器拖住退出。
      process.exit(code);
    }
    if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
      process.stdout.write(DUMB_TERMINAL_NOTICE);
      return;
    }
    process.stdout.write(help);
    return;
  }
  if (command === "serve") {
    const valid =
      args.length === 1 ||
      (args.length === 2 &&
        (args[1] === "--stdio" ||
          args[1] === "--recover-lock" ||
          args[1] === "--recover-task-store")) ||
      (args[1] === "--ide" &&
        (args.length === 2 ||
          (args.length === 3 &&
            /^[1-9][0-9]{0,4}$/u.test(args[2] ?? "") &&
            Number(args[2]) <= 65535)));
    if (!valid)
      throw new Error(
        "Usage: codant serve | serve --stdio | serve --recover-lock | serve --recover-task-store | serve --ide [port 1..65535]",
      );
  }
  if (
    args.length > 1 &&
    command !== "serve" &&
    !(command === "stop" && args.length === 2 && args[1] === "--ascii") &&
    command !== "hunt" &&
    command !== "task" &&
    command !== "memory" &&
    !(command === "history" && args[1] === "--queue") &&
    command !== "chat" &&
    command !== "resume" &&
    command !== "model" &&
    command !== "exec" &&
    command !== "mcp" &&
    command !== "network" &&
    command !== "sandbox" &&
    command !== "screen" &&
    command !== "computer" &&
    command !== "rules" &&
    command !== "logs" &&
    command !== "mcp-server"
  ) {
    throw new Error("Unexpected arguments. Run codant --help.");
  }
  if (command === "--help") {
    process.stdout.write(help);
  } else if (command === "--version") {
    process.stdout.write((await readVersion()) + "\n");
  } else if (command === "logs") {
    const { runLogsCommand } = await import("./logs-command.js");
    process.exitCode = await runLogsCommand(args.slice(1));
  } else if (command === "rules") {
    const { runRulesCli } = await import("./rules.js");
    process.exitCode = await runRulesCli(args.slice(1));
  } else if (command === "network") {
    const { runNetworkCommand } = await import("./network-command.js");
    process.exitCode = await runNetworkCommand(args.slice(1));
  } else if (command === "sandbox") {
    const { runSandboxCommand } = await import("./sandbox-command.js");
    process.exitCode = await runSandboxCommand(args.slice(1));
  } else if (command === "screen") {
    const { runScreenCommand } = await import("./screen-command.js");
    process.exitCode = await runScreenCommand(args.slice(1));
  } else if (command === "mcp") {
    const { runMcpCommand } = await import("./mcp-command.js");
    process.exitCode = await runMcpCommand(args.slice(1));
  } else if (command === "mcp-server") {
    // DDD31 A：MCP 服务器（headless——stdout=协议帧专用，日志全 stderr）。
    // daemon 未运行时自动拉起（DDD10）；外部 agent 配置示例：
    //   codex mcp add codant -- codant mcp-server
    //   claude mcp add codant -- codant mcp-server
    const { ensureDaemon } = await import("./daemon-spawn.js");
    const status = await ensureDaemon();
    if (status === "failed") {
      process.stderr.write(
        "codant mcp-server：后台启动尚未确认，可稍后运行 codant ping 查看状态。\n",
      );
      process.exitCode = 1;
      return;
    }
    const { runMcpServer } = await import("@codant/api/mcp-server");
    await runMcpServer();
  } else if (command === "ping") {
    const { pingDaemon } = await import("@codant/api/client");
    process.stdout.write(JSON.stringify(await pingDaemon()) + "\n");
  } else if (command === "serve" && args[1] === "--ide") {
    const { runIdeServe } = await import("./serve-ide.js");
    await runIdeServe(args[2] === undefined ? undefined : Number(args[2]));
  } else if (command === "serve") {
    if (args[1] === "--stdio") {
      const { runBridge } = await import("@codant/api/bridge");
      const code = await runBridge();
      if (code !== 0) process.exit(code);
      process.exitCode = code;
      return;
    }
    const { takeStartupDiagnosticChannel } = await import("./startup-child-diagnostic.js");
    const channel = takeStartupDiagnosticChannel();
    const daemon = await (async () => {
      try {
        const { startDaemon, classifyDaemonStartupFailure } = await import("@codant/api/daemon");
        const { cliSkillGithubImporterHost } = await import("@codant/api/skill-import-entry");
        const skillGithubImporterHost = cliSkillGithubImporterHost();
        const { cliHuntCheckerHostSource } = await import("@codant/api/checker-host-entry");
        const checkerHostSource = cliHuntCheckerHostSource();
        try {
          return await startDaemon({
            captureStderr: true,
            ...(args[1] === "--recover-lock" ? { recoverDaemonLock: true } : {}),
            ...(args[1] === "--recover-task-store" ? { recoverTaskStore: true } : {}),
            ...(skillGithubImporterHost === undefined ? {} : { skillGithubImporterHost }),
            ...(checkerHostSource === undefined ? {} : { checkerHostSource }),
          });
        } catch (error) {
          channel?.report(error, classifyDaemonStartupFailure(error));
          throw error;
        }
      } finally {
        channel?.close();
      }
    })();
    const stop = (): void => {
      // daemon.closed reports cleanup failure to the command's existing error handler.
      void daemon.close().catch(() => undefined);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      process.stdout.write(
        JSON.stringify({ ready: true, instanceId: daemon.instanceId, pid: process.pid }) + "\n",
      );
      await daemon.closed;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  } else if (command === "computer") {
    const { runComputerCli } = await import("./computer.js");
    process.exitCode = await runComputerCli(args.slice(1), await readVersion(), canInteract());
  } else if (command === "exec") {
    const { parseExecArgs } = await import("./exec-arguments.js");
    const { writeExecOutput } = await import("./exec-output.js");
    try {
      const parsed = parseExecArgs(args.slice(1));
      if (parsed.help === true) {
        await writeExecOutput(
          process.stdout,
          `Usage: codant exec [options] <prompt> | codant exec resume --last [options] <prompt>\n\n${execHelp}    -h, --help      显示文本帮助，不执行任务（与 --json 同用仍为文本）\n`,
        );
        return;
      }
      const { runExecCli } = await import("./exec.js");
      process.exitCode = await runExecCli(parsed, process.cwd());
    } catch (error) {
      const { ExecCliError, execErrorText } = await import("./exec.js");
      process.exitCode = error instanceof ExecCliError ? error.exitCode : 1;
      try {
        await writeExecOutput(process.stderr, `codant exec: ${execErrorText(error)}\n`);
      } catch (displayError) {
        // Broken stderr cannot deliver another notice. Retain the original cause
        // and acquired facts; the nonzero exit code remains the failure signal.
        if (error instanceof Error) {
          const previous = error.cause;
          error.cause = new AggregateError(
            previous === undefined ? [displayError] : [previous, displayError],
            "exec诊断输出也未确认。",
            { cause: previous },
          );
        }
      }
    }
    return;
  } else if (command === "task") {
    const { runTaskCommand } = await import("./task.js");
    await runTaskCommand(args.slice(1));
  } else if (command === "memory") {
    const { runMemoryCommand } = await import("./memory.js");
    await runMemoryCommand(args.slice(1));
  } else if (command === "hunt") {
    const { parseHuntArguments } = await import("./hunt-arguments.js");
    const input = parseHuntArguments(args.slice(1));
    // 真围猎（DDD06）：经 daemon → ScoutAnt → ModelClient；daemon 未运行时自动拉起（DDD10）
    const { ensureDaemon } = await import("./daemon-spawn.js");
    if ((await ensureDaemon()) === "failed") {
      process.stderr.write("后台启动尚未确认，可稍后运行 codant ping 查看状态。\n");
      process.exitCode = 1;
      return;
    }
    let title = input.title;
    if (title.length === 0 && input.selection.fromTaskId !== undefined) {
      const { requestHuntQuery } = await import("@codant/api/client");
      const original = await requestHuntQuery("task/get", { taskId: input.selection.fromTaskId });
      title = `继续成果：${original.task.title}`;
    }
    const { runRealHunt } = await import("@codant/api/chat");
    const { createHuntApprovalHandler } = await import("./hunt-approval.js");
    const approval = createHuntApprovalHandler();
    const progress = process.stderr.isTTY
      ? (await import("./hunt-capacity.js")).createHuntProgress()
      : undefined;
    try {
      process.exitCode = await runRealHunt(title, approval, input.selection, progress);
    } finally {
      progress?.close();
    }
  } else if (command === "model") {
    const { runModelCommand } = await import("./model.js");
    process.exitCode = await runModelCommand(
      args.slice(1),
      args[1] === "setup"
        ? {
            version: await readVersion(),
            interactive: canInteract(),
          }
        : undefined,
    );
  } else if (command === "chat" || command === "resume") {
    const { mode, rest } = parseModeFlag(args.slice(1));
    if (rest.some((arg) => !TUI_DISPLAY_FLAGS.has(arg)))
      throw new Error("Unexpected arguments. Run codant --help.");
    if (canInteract()) {
      const { runTui } = await import("./tui/session.js");
      const code = await runTui(
        {
          animation: !rest.includes("--no-animation"),
          ascii: rest.includes("--ascii"),
          ...(mode !== undefined ? { mode } : {}),
          ...(command === "resume" ? { continueLast: true } : {}),
        },
        await readVersion(),
      );
      process.exit(code);
      return;
    }
    if (rest.length > 0)
      throw new Error("--ascii and --no-animation require an interactive ANSI/VT terminal.");
    if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
      process.stdout.write(DUMB_TERMINAL_NOTICE);
      return;
    }
    // daemon 未运行时自动拉起（DDD10）
    const { ensureDaemon } = await import("./daemon-spawn.js");
    if ((await ensureDaemon()) === "failed") {
      process.stderr.write("后台启动尚未确认，可稍后运行 codant ping 查看状态。\n");
      process.exitCode = 1;
      return;
    }
    const { runChat, runResume } = await import("@codant/api/chat");
    process.exit(command === "chat" ? await runChat(mode) : await runResume(mode));
  } else if (command === "history") {
    if (args[1] === "--queue") {
      const { runQueueHistory } = await import("./queue-history.js");
      await runQueueHistory(args.slice(2));
      return;
    }
    const { listSavedSessions } = await import("@codant/api/chat");
    const sessions = await listSavedSessions();
    if (sessions.length === 0) {
      process.stdout.write("没有历史会话。\n");
      return;
    }
    process.stdout.write(`最近会话（显示 ${Math.min(10, sessions.length)} 条）：\n`);
    for (const session of sessions.slice(0, 10)) {
      const age = Date.now() - session.updatedAt;
      const ageStr =
        age < 3600_000
          ? `${Math.floor(age / 60_000)} 分钟前`
          : age < 86400_000
            ? `${Math.floor(age / 3600_000)} 小时前`
            : `${Math.floor(age / 86400_000)} 天前`;
      const title = session.firstUserMessage?.slice(0, 50) ?? session.id;
      const count = session.messages < 0 ? "待统计" : `${session.messages} 条`;
      process.stdout.write(`  ${session.id}  ${ageStr}  ${count}  ${title}\n`);
    }
    process.stdout.write("\n恢复：codant resume（最近）；完整历史：TUI 内 /sessions，v 查看原文\n");
  } else if (command === "stop") {
    const { stopDaemon } = await import("./daemon-spawn.js");
    process.stdout.write((await stopDaemon(undefined, args[1] === "--ascii")) + "\n");
  } else if (command === "bridge") {
    const { runBridge } = await import("@codant/api/bridge");
    const code = await runBridge();
    if (code !== 0) process.exit(code);
    process.exitCode = code;
  } else {
    throw new Error(
      command.startsWith("-")
        ? `Unknown option '${command}'. Run codant --help.`
        : "Unknown command. Run codant --help.",
    );
  }
}

try {
  await main();
} catch (error) {
  process.exitCode = 1;
  if (!process.stderr.destroyed) {
    try {
      const { writeCliMessage } = await import("./terminal-output.js");
      await writeCliMessage(
        process.stderr,
        `codant: ${error instanceof Error ? error.message : "Unexpected failure"}\n`,
      );
    } catch {
      // A failed diagnostic channel cannot replace the original failure or its nonzero exit.
    }
  }
}
