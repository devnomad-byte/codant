import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

interface Original {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  physicalClosed: boolean;
  stop(): void;
}

/** Serial host utility owner. A command result never discards an unclosed child. */
export class ClipboardCommand {
  #original: Original | undefined;
  #disposed = false;
  get hasActiveOwner(): boolean {
    return this.#original !== undefined;
  }

  async run(
    command: string,
    args: readonly string[],
    input: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (this.#disposed || this.#original) throw new Error("原终端复制仍在进行或未关闭。");
    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let confirm!: () => void, cancel!: (cause: Error) => void;
    let failure: Error | undefined,
      killRequested = false;
    const original: Original = {
      child,
      physicalClosed: false,
      closed: new Promise<void>((resolve) => {
        confirm = resolve;
      }),
      stop: () => {
        if (killRequested || original.physicalClosed) return;
        killRequested = true;
        try {
          if (child.pid !== undefined && !child.kill("SIGKILL"))
            failure ??= new Error("终端复制助手终止未确认。");
        } catch (cause) {
          failure ??= new Error("终端复制助手终止失败。", { cause });
        }
      },
    };
    this.#original = original;
    const output: Buffer[] = [];
    let used = 0,
      stoppedTimer: NodeJS.Timeout | undefined;
    const onAbort = (): void => cancel(new Error("终端复制已取消，结果未确认。"));
    const result = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => cancel(new Error("终端复制等待超时，结果未确认。")), 5000);
      const cleanup = (): void => {
        clearTimeout(timer);
        if (stoppedTimer !== undefined) clearTimeout(stoppedTimer);
        signal?.removeEventListener("abort", onAbort);
      };
      cancel = (cause) => {
        failure ??= cause;
        original.stop();
        if (stoppedTimer === undefined)
          stoppedTimer = setTimeout(() => {
            cleanup();
            reject(new Error("终端复制助手未确认关闭；请等待原操作结束。", { cause: failure }));
          }, 5000);
      };
      child.on("error", () => cancel(new Error("无法启动终端复制助手。")));
      child.stdin.on("error", () => cancel(new Error("终端复制输入失败，结果未确认。")));
      child.stdout.on("error", () => cancel(new Error("终端复制输出失败。")));
      child.stderr.on("error", () => cancel(new Error("终端复制诊断通道失败。")));
      const collect = (chunk: Buffer, keep: boolean): void => {
        used += chunk.length;
        if (used > 64 * 1024) {
          cancel(new Error("终端复制助手响应超限。"));
          return;
        }
        if (keep) output.push(chunk);
      };
      child.stdout.on("data", (chunk: Buffer) => collect(chunk, true));
      child.stderr.on("data", (chunk: Buffer) => collect(chunk, false));
      child.once("close", (code, exitSignal) => {
        original.physicalClosed = true;
        if (this.#original === original) this.#original = undefined;
        confirm();
        cleanup();
        if (failure || this.#disposed) {
          reject(failure ?? new Error("客户端已关闭，复制结果未确认。"));
          return;
        }
        if (code !== 0 || exitSignal) {
          reject(new Error("终端复制助手报告失败，请检查终端设置。"));
          return;
        }
        try {
          resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output)));
        } catch {
          reject(new Error("终端复制助手响应编码无效。"));
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        child.stdin.end(input, "utf8");
      } catch {
        cancel(new Error("终端复制输入失败，结果未确认。"));
      }
    });
    return result;
  }

  async close(): Promise<void> {
    this.#disposed = true;
    const original = this.#original;
    if (!original) return;
    original.stop();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        original.closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("原终端复制助手尚未确认关闭。")), 5000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
