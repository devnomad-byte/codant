import { NativeClipboard, validateClipboardText } from "./clipboard-native.js";
import {
  TerminalClipboard,
  type ClipboardTerminal,
  OSC52_TEXT_BYTES,
} from "./clipboard-terminal.js";

export interface ClipboardCopyResult {
  readonly status: "accepted" | "requested";
  readonly destination: "local" | "terminal" | "wsl";
  readonly notice: string;
}
/** Host-only explicit text copying. This class is never installed as an agent or sandbox tool. */
export class TextClipboard {
  readonly #native = new NativeClipboard();
  readonly #terminal = new TerminalClipboard();
  #busy = false;
  #disposed = false;

  async copy(
    text: string,
    options: { signal?: AbortSignal; terminal?: ClipboardTerminal } = {},
  ): Promise<ClipboardCopyResult> {
    validateClipboardText(text);
    options.signal?.throwIfAborted();
    if (this.#disposed || this.#busy || this.#terminal.hasPendingWrite)
      throw new Error("原复制仍在进行或关闭未确认；请等待。");
    this.#busy = true;
    const remote = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
    const tmux = Boolean(process.env.TMUX);
    const checkActive = (): void => {
      options.signal?.throwIfAborted();
      if (this.#disposed) throw new Error("客户端已关闭，复制结果未确认。");
    };
    let accepted = false;
    let nativeFailure: unknown;
    try {
      if ((remote || tmux) && Buffer.byteLength(text, "utf8") > OSC52_TEXT_BYTES)
        throw new Error("远程终端复制最多100000字节，请选择较小文本范围；未截断或复制。");
      try {
        const status = await this.#native.write(text, options.signal);
        accepted = status === "accepted";
        if (!accepted) nativeFailure = new Error(`本机剪贴板后端未接受：${status}`);
      } catch (cause) {
        nativeFailure = cause;
      }
      checkActive();
      if (remote || tmux) {
        try {
          if (tmux) await this.#terminal.tmux(text, options.signal);
          else await this.#terminal.osc52(text, options.terminal, options.signal);
          checkActive();
          return {
            status: "requested",
            destination: "terminal",
            notice: "已向当前终端请求复制，尚未确认客户端剪贴板接收。",
          };
        } catch (cause) {
          throw new Error(
            accepted
              ? "运行主机剪贴板已接受，但终端转发失败；客户端复制未确认。"
              : "终端复制失败；请使用宿主选择复制或检查OSC52/tmux设置。",
            { cause },
          );
        }
      }
      if (accepted)
        return {
          status: "accepted",
          destination: "local",
          notice: "本机剪贴板后端已接受复制内容。",
        };
      let wslFailure: unknown;
      try {
        const sent = await this.#terminal.wsl(text, options.signal);
        checkActive();
        if (sent)
          return {
            status: "requested",
            destination: "wsl",
            notice: "已向Windows剪贴板发送复制，尚未确认宿主接收。",
          };
      } catch (cause) {
        wslFailure = cause;
      }
      checkActive();
      try {
        await this.#terminal.osc52(text, options.terminal, options.signal);
        checkActive();
        return {
          status: "requested",
          destination: "terminal",
          notice: "本机后端不可用；已向终端请求复制，尚未确认接收。",
        };
      } catch (cause) {
        throw new AggregateError(
          [nativeFailure, wslFailure, cause].filter((failure) => failure !== undefined),
          "复制失败：请检查剪贴板后端安装与终端OSC52支持，或使用宿主选择复制。",
        );
      }
    } finally {
      this.#busy = false;
    }
  }

  async close(): Promise<void> {
    this.#disposed = true;
    const results = await Promise.allSettled([this.#native.close(), this.#terminal.close()]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length) throw new AggregateError(failures, "原复制资源尚未确认关闭。");
  }
}
