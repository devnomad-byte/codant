import { existsSync } from "node:fs";
import type { Writable } from "node:stream";
import { ClipboardCommand } from "./clipboard-command.js";

export type ClipboardTerminal = Writable & { readonly isTTY?: boolean };
export const OSC52_TEXT_BYTES = 100_000;

function systemTmux(): string {
  for (const directory of [
    "/usr/bin",
    "/bin",
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/local/bin",
    "/run/current-system/sw/bin",
  ])
    if (existsSync(`${directory}/tmux`)) return `${directory}/tmux`;
  throw new Error("未找到系统 tmux；请安装 tmux 或使用终端的选择复制。");
}

export class TerminalClipboard {
  readonly #commands = new ClipboardCommand();
  #pending: Promise<void> | undefined;
  #disposed = false;
  get hasPendingWrite(): boolean {
    return this.#pending !== undefined || this.#commands.hasActiveOwner;
  }

  async tmux(text: string, signal?: AbortSignal): Promise<void> {
    if (this.#disposed) throw new Error("客户端已关闭。");
    const executable = systemTmux(),
      pane = process.env.TMUX_PANE;
    if (!pane || !/^%\d+$/u.test(pane))
      throw new Error("无法定位当前 tmux pane，未向其它会话发送复制。");
    const run = (args: string[], input = ""): Promise<string> =>
      this.#commands.run(executable, args, input, signal);
    const setting = (await run(["show-options", "-gv", "set-clipboard"])).trim();
    if (setting !== "on" && setting !== "external")
      throw new Error("tmux set-clipboard 未开启；请在终端配置中启用，或使用终端选择复制。");
    const session = (await run(["display-message", "-p", "-t", pane, "#{session_id}"])).trim();
    if (!/^\$\d+$/u.test(session)) throw new Error("当前 tmux session 无效，未发送复制。");
    const clients = await run([
      "list-clients",
      "-t",
      session,
      "-F",
      "#{client_activity}\t#{client_name}",
    ]);
    const choices = clients
      .trim()
      .split("\n")
      .flatMap((line) => {
        const match = /^(\d+)\t([^\r\n\t]{1,256})$/u.exec(line);
        return match && Number.isSafeInteger(Number(match[1]))
          ? [{ activity: Number(match[1]), name: match[2] ?? "" }]
          : [];
      });
    choices.sort((a, b) => b.activity - a.activity);
    const client = choices[0]?.name;
    if (!client) throw new Error("当前 tmux session 没有连接的客户端，未发送复制。");
    const terminal = await run(["show-messages", "-T", "-t", client]);
    if (!/^.*\bMs:\s*\(string\)\s*\S+/mu.test(terminal))
      throw new Error("tmux 客户端未声明剪贴板能力 Ms；请检查终端 OSC52 支持。");
    await run(["load-buffer", "-w", "-t", client, "-"], text);
  }

  async wsl(text: string, signal?: AbortSignal): Promise<boolean> {
    if (this.#disposed) throw new Error("客户端已关闭。");
    if (process.platform !== "linux" || (!process.env.WSL_INTEROP && !process.env.WSL_DISTRO_NAME))
      return false;
    const executable = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    if (!existsSync(executable)) return false;
    const script =
      "$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false,$true); $text=[Console]::In.ReadToEnd(); Set-Clipboard -Value $text -ErrorAction Stop";
    await this.#commands.run(
      executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      text,
      signal,
    );
    return true;
  }

  async osc52(
    text: string,
    terminal: ClipboardTerminal | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.#disposed || this.#pending) throw new Error("原终端复制仍在发送或客户端已关闭。");
    if (!terminal?.isTTY) throw new Error("当前输出不是终端，未写入剪贴板控制序列。");
    if (Buffer.byteLength(text, "utf8") > OSC52_TEXT_BYTES)
      throw new Error("终端复制最多100000字节；请选择较小文本范围，未截断发送。");
    let complete!: () => void;
    const physical = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.#pending = physical;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("终端复制发送超时，结果未确认。")), 5000);
      const onAbort = (): void => reject(new Error("终端复制已取消；已写入的请求不能撤回。"));
      const finish = (cause?: Error | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        terminal.removeListener("error", finish);
        if (this.#pending === physical) this.#pending = undefined;
        complete();
        if (cause) reject(new Error("终端复制请求写入失败。", { cause }));
        else resolve();
      };
      terminal.once("error", finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        terminal.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`, finish);
      } catch (cause) {
        finish(cause instanceof Error ? cause : new Error("终端写入失败"));
      }
    });
  }

  async close(): Promise<void> {
    this.#disposed = true;
    const failures: unknown[] = [];
    try {
      await this.#commands.close();
    } catch (cause) {
      failures.push(cause);
    }
    if (this.#pending) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.#pending,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("原终端复制写入尚未确认结束。")), 5000);
          }),
        ]);
      } catch (cause) {
        failures.push(cause);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (failures.length) throw new AggregateError(failures, "复制资源关闭未确认。");
  }
}
