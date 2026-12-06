import type { RefObject } from "react";
import type { Composer } from "./composer.js";
import type { DaemonHook } from "./daemon-types.js";
import { parseSandboxArgs, type SandboxCommand } from "../sandbox-args.js";
import {
  sandboxResourcesNext,
  sandboxErrorText,
  sandboxResourcesText,
  sandboxStatusText,
  sandboxVisible,
} from "../sandbox-status-view.js";

const help =
  "/sandbox [status] [--workspace '绝对路径'] [--mode read-only|workspace-write]\n/sandbox resources [--workspace '绝对路径'] [--cursor 游标] [--limit 1..32]\n每次读取一页；按输出中的下一页命令继续，PgUp/PgDn 浏览完整输出。只读诊断保留原附件。\n初始化请在终端显式运行 codant sandbox setup；离线诊断请用 codant sandbox status --offline。";
const asciiHelp = [
  "/sandbox [status] [--workspace 'ABSOLUTE_PATH'] [--mode read-only|workspace-write]",
  "/sandbox resources [--workspace 'ABSOLUTE_PATH'] [--cursor CURSOR] [--limit 1..32]",
  "Read-only diagnostics keep attachments. Use the displayed next-page command and PgUp/PgDn to scroll.",
  "Use the host terminal for codant sandbox setup or codant sandbox status --offline.",
].join("\n");

export function runSandboxCommand(options: {
  text: string;
  daemon: Pick<DaemonHook, "sandbox">;
  composerRef: RefObject<Composer>;
  addMessage(text: string): void;
  ascii?: boolean;
}): boolean {
  if (!/^\s*\/sandbox(?=\s|$)/u.test(options.text)) return false;
  const ascii = options.ascii === true;
  const usage = ascii ? asciiHelp : help;
  let command: SandboxCommand;
  try {
    command = parseSandboxArgs(options.text.trim().slice("/sandbox".length).trim(), {
      ascii,
      help: usage,
    });
    if (command.kind === "setup" || (command.kind !== "help" && (command.offline || command.json)))
      throw new Error(usage);
  } catch (error: unknown) {
    options.addMessage(sandboxVisible(error instanceof Error ? error.message : usage));
    return true;
  }
  if (options.composerRef.current.text === options.text) options.composerRef.current.clear();
  if (command.kind === "help") {
    options.addMessage(usage);
    return true;
  }
  options.addMessage(
    ascii
      ? "Reading sandbox diagnostics from the current daemon..."
      : "正在读取当前 daemon 的沙箱诊断…",
  );
  const query =
    command.kind === "status"
      ? options.daemon.sandbox
          .status(command.params)
          .then((result) => sandboxStatusText(result, ascii))
      : options.daemon.sandbox
          .resources(command.params)
          .then((result) =>
            [
              sandboxResourcesText(result, ascii),
              sandboxResourcesNext(result, command.params, { tui: true }),
            ]
              .filter(Boolean)
              .join("\n"),
          );
  void query.then(
    (text) =>
      options.addMessage(
        text +
          (ascii
            ? "\n/sandbox to refresh | /sandbox resources to list resources | PgUp/PgDn to scroll"
            : "\n/sandbox 重查状态；/sandbox resources 查看资源；PgUp/PgDn 浏览。"),
      ),
    (error: unknown) =>
      options.addMessage(
        (ascii ? "Sandbox status unconfirmed: " : "沙箱状态未确认：") +
          sandboxErrorText(error, ascii),
      ),
  );
  return true;
}
