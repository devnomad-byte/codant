// TUI 会话：渲染生命周期、键位路由、一次性服务探测、启动动画与统一退出。
// 所有状态归属根组件实例；stdin 只经 Ink 一个输入通道（useInput/usePaste）。
//
// SafeAltStdout 是 DDD 02 §5.1.2 规定的历史保护适配：Ink 7.1.1 在 Windows 满屏帧
// 与缩窗转换时会发送 clearTerminal（ESC[2J ESC[3J ESC[H]），其中 CSI 3J 会清除
// 主屏滚回历史。备用屏内可见清屏由 2J+H 完成，本适配按整笔写入精确移除完整
// ESC[3J，其余字节（UTF-8、光标、SGR、1049/2026 等）原样转发。缩宽时在 Ink
// 重画前清除备用屏可见区，避免旧帧重排后留下残影。_write 的回调
// 链到真实 target 的写回调，因此 Ink 用作退出屏障的空写能等到真实 target 的写回调完成（写回调完成不等于终端落盘，V09 勘误）。
// 它不是通用 ANSI 安全过滤器（外部文本清理在 view.tsx），字节级验证见
// test/tui/altscreen.test.ts 与 test/tui/session-exit.test.ts。

import { Writable } from "node:stream";
import { createElement } from "react";
import { render } from "ink";
import { SqliteRuntime } from "@codant/api/client";
import { Root } from "./root.js";
import type { HistoryCloseStatus } from "./history-browser.js";
import { LocalClipboard } from "@codant/api/local-clipboard";
import { CopyController } from "./copy-controller.js";
import type { ComputerCommand } from "../computer-command.js";
import { sanitize } from "./screen-text.js";

export interface TuiOptions {
  readonly setup?: boolean;
  readonly animation: boolean;
  readonly ascii: boolean;
  /** DDD08 阶段 D：--mode 启动参数（连接建立后下发给 daemon）。 */
  readonly mode?: string;
  /** DDD14：--continue/-c——连接后自动恢复最近会话（claude -c 同款）。 */
  readonly continueLast?: boolean;
  readonly computerAllow?: Extract<ComputerCommand, { kind: "allow" }>;
}

const shrinkRepaint = Buffer.alloc(0);
const enterAlternateScreen = "\x1b[?1049h";
const leaveAlternateScreen = "\x1b[?1049l";

/** 过滤 CSI 3J（清除保存行）的 stdout 窄适配：Node Writable，回调链到真实 target。 */
export class SafeAltStdout extends Writable {
  readonly isTTY = true;
  columns: number;
  rows: number;

  #target: NodeJS.WriteStream;
  #onResize: () => void;
  #poll: NodeJS.Timeout;
  #pending: { callback: (error?: Error | null) => void } | undefined;
  #released = false;
  #inAlternateScreen = false;
  #screenModePrefix = "";

  constructor(target: NodeJS.WriteStream) {
    super();
    this.#target = target;
    this.columns = target.columns ?? 80;
    this.rows = target.rows ?? 24;
    this.#onResize = () => {
      if (this.#released || !this.writable || target.destroyed) return;
      const columns = target.columns ?? this.columns;
      const rows = target.rows ?? this.rows;
      if (columns === this.columns && rows === this.rows) return;
      const shrank = columns < this.columns;
      this.columns = columns;
      this.rows = rows;
      // Ink resets its render state on width shrink. Clear before it queues its repaint.
      if (shrank) this.write(shrinkRepaint);
      this.emit("resize");
    };
    target.on("resize", this.#onResize);
    // 轮询兜底（真机验收：个别 Windows 终端 resize 事件不投递）：
    // 500ms 对比 target 实际尺寸，变化即补发 resize——事件路径不受影响。
    this.#poll = setInterval(this.#onResize, 500);
    this.#poll.unref();
  }

  /** target 写回调完成前，本写入不完成；错误经标准 callback(err) 传播，只完成一次。 */
  override _write(
    chunk: Buffer,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    void encoding;
    if (this.#released || this.#target.destroyed) {
      callback(new Error(this.#released ? "stdout adapter released" : "stdout target destroyed"));
      return;
    }
    let output = chunk.toString("latin1");
    if (chunk === shrinkRepaint) {
      // Check ownership in dispatch order, including an exit queued before the resize.
      if (!this.#inAlternateScreen || this.#screenModePrefix !== "") {
        callback();
        return;
      }
      output = "\x1b[2J\x1b[H";
    } else {
      const modes = this.#screenModePrefix + output;
      const enter = modes.lastIndexOf(enterAlternateScreen);
      const leave = modes.lastIndexOf(leaveAlternateScreen);
      if (enter !== leave) this.#inAlternateScreen = enter > leave;
      output = output.split("\x1b[3J").join("");
      // A resize must not interrupt a mode sequence split across stdout writes.
      const tail = modes.slice(1 - enterAlternateScreen.length);
      const escape = tail.lastIndexOf("\x1b");
      const partial = escape < 0 ? "" : tail.slice(escape);
      this.#screenModePrefix = enterAlternateScreen.startsWith(partial) ? partial : "";
    }
    const record = { callback };
    this.#pending = record;
    let settled = false;
    const finish = (error?: Error | null): void => {
      if (settled || this.#pending !== record) return;
      settled = true;
      this.#pending = undefined;
      callback(error ?? null);
    };
    try {
      // 写回调和错误都归属真实 target；返回 false 的背压由标准 Writable 队列承载。
      this.#target.write(Buffer.from(output, "latin1"), (error) => {
        finish(error ? (error instanceof Error ? error : new Error(String(error))) : null);
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error("stdout write failed"));
    }
  }

  /** target 已不可写时由会话层调用，让在途写入以错误完成而不是永远等待。 */
  failPending(reason: string): void {
    if (this.#pending) {
      const pending = this.#pending;
      this.#pending = undefined;
      pending.callback(new Error(reason));
    }
  }

  /** 释放本适配注册的监听；不 end/destroy 共享 target（DDD §5.1.2 所有权规则）。 */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#target.removeListener("resize", this.#onResize);
    clearInterval(this.#poll);
    this.failPending("stdout adapter released");
  }
}

export interface SessionDeps {
  readonly signalExit?: { current: (() => void) | undefined };
  readonly stdout: NodeJS.WriteStream;
  /** The underlying terminal size, which can change before the adapter emits resize. */
  readonly terminalSize?: () => { columns: number | undefined; rows: number | undefined };
  readonly stdin: NodeJS.ReadStream;
  readonly options: TuiOptions;
  readonly version: string;
  readonly cwd?: () => string;
  readonly onExit: (code: number) => void;
  readonly onFatal: (error: unknown) => void;
  readonly closing: { current: boolean };
  readonly onBrandFrame?: (frame: number) => void;
}

export interface SessionHandle {
  readonly closeResources: () => Promise<void>;
  readonly historyNotices: () => readonly string[];
  readonly memoryForgetNotice: () => string | undefined;
  readonly unmount: () => void;
  readonly waitUntilExit: () => Promise<void>;
}

/** 渲染会话核心；测试可注入伪造 TTY 流与 cwd（字节级断言见 test/tui/）。 */
export function startSession(deps: SessionDeps): SessionHandle {
  const sqliteRuntime = new SqliteRuntime();
  const copy = new CopyController(new LocalClipboard(), { ascii: deps.options.ascii === true });
  const computerClose: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const setupClose: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const inputClose: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const historyClose: { current: (() => Promise<HistoryCloseStatus>) | undefined } = {
    current: undefined,
  };
  const memoryClose: { current: (() => string | undefined) | undefined } = { current: undefined };
  let memoryForgetNotice: string | undefined;
  const historyNotices = new Set<string>();
  const instance = render(
    createElement(Root, {
      sqliteRuntime,
      ...(deps.signalExit === undefined ? {} : { signalExit: deps.signalExit }),
      copy,
      computerClose,
      setupClose,
      inputClose,
      historyClose,
      memoryClose,
      options: deps.options,
      version: deps.version,
      terminalSize:
        deps.terminalSize ?? (() => ({ columns: deps.stdout.columns, rows: deps.stdout.rows })),
      cwd: deps.cwd ?? (() => process.cwd()),
      closing: deps.closing,
      onExit: deps.onExit,
      onFatal: deps.onFatal,
      ...(deps.onBrandFrame ? { onBrandFrame: deps.onBrandFrame } : {}),
    }),
    {
      // 运行时契约（isTTY+resize 的可写流）已由 test/tui/ 字节级验证；
      // Ink 的选项类型要求 NodeJS.WriteStream，这里做受控断言。
      stdout: deps.stdout as unknown as typeof process.stdout,
      stdin: deps.stdin as unknown as typeof process.stdin,
      alternateScreen: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  return {
    closeResources: async () => {
      const close = (operation: () => unknown): Promise<unknown> =>
        Promise.resolve().then(operation);
      const results = await Promise.allSettled([
        close(() => copy.close()),
        close(() => computerClose.current?.()),
        close(() => setupClose.current?.()),
        close(() => inputClose.current?.()),
        close(() => {
          memoryForgetNotice = memoryClose.current?.();
        }),
        close(async () => {
          const result = await historyClose.current?.();
          for (const notice of result?.unconfirmed ?? []) historyNotices.add(notice);
          if (result?.failures.length)
            throw new AggregateError(result.failures, "历史读取器关闭未确认");
        }),
        close(() => sqliteRuntime.stop()),
      ]);
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length) throw new AggregateError(errors, "本地资源关闭未确认");
    },
    historyNotices: () => [...historyNotices],
    memoryForgetNotice: () => memoryForgetNotice,
    unmount: () => instance.unmount(),
    waitUntilExit: async () => {
      await instance.waitUntilExit();
    },
  };
}

export interface RunDeps {
  /** 测试注入用；默认 process 流。 */
  readonly stdout?: NodeJS.WriteStream;
  readonly stdin?: NodeJS.ReadStream;
  readonly cwd?: () => string;
  readonly onBrandFrame?: (frame: number) => void;
}

async function writeDiagnostics(text: string): Promise<void> {
  // 诊断写回同样等待完成；stderr 已不可写时不无限等待（故障路径有界放弃）。
  await Promise.race([
    new Promise<void>((resolve) => {
      process.stderr.write(`${sanitize(text)}\n`, () => resolve());
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 500)),
  ]);
}

export async function runTui(
  options: TuiOptions,
  version: string,
  deps?: RunDeps,
): Promise<number> {
  const realStdout = deps?.stdout ?? process.stdout;
  const stdin = deps?.stdin ?? process.stdin;
  const closing = { current: false };
  const signalExit: { current: (() => void) | undefined } = { current: undefined };
  let settle: (code: number) => void = () => undefined;
  const userExit = new Promise<number>((resolve) => {
    settle = resolve;
  });
  let settleReason = "user";
  let exitCode = 0;
  let fatal: unknown;
  let outputFailed = false;
  let handle: SessionHandle | undefined;
  const adapter = new SafeAltStdout(realStdout);
  // 输出链路故障（适配器写失败 / 真实 target error/close）统一记账：
  // 在途屏障用 failPending 有界完成，最终退出码在收尾阶段统一升级（V01/V02）。
  const noteOutputFailure = (error: unknown, reason: string): void => {
    outputFailed = true;
    fatal ??= error;
    settleReason = reason;
    adapter.failPending(error instanceof Error ? error.message : String(error));
    settle(1);
  };
  const onAdapterError = (error: Error): void => {
    // Ink 的空写屏障不检查回调错误参数；此处独立观察（R01/H04）。
    noteOutputFailure(error, "stdout");
  };
  adapter.on("error", onAdapterError);
  const onTargetError = (error: Error): void => {
    noteOutputFailure(error, "stdout-target-error");
  };
  const onTargetClose = (): void => {
    noteOutputFailure(new Error("stdout target closed"), "stdout-target-close");
  };
  realStdout.on("error", onTargetError);
  realStdout.once("close", onTargetClose);
  const onStdinEnd = (): void => {
    settleReason = "eof";
    settle(0);
  };
  const onSigint = (): void => {
    if (signalExit.current !== undefined) {
      signalExit.current();
      return;
    }
    settleReason = "sigint";
    settle(0);
  };
  const onSigterm = (): void => {
    settleReason = "sigterm";
    settle(0);
  };
  const onSighup = (): void => {
    settleReason = "sighup";
    settle(0);
  };
  const onSigbreak = (): void => {
    settleReason = "sigbreak";
    settle(0);
  };
  try {
    stdin.once("end", onStdinEnd);
    stdin.once("close", onStdinEnd);
    // 信号处理用持久监听并保持到异步清理完成：once 自删会让 signal-exit
    // 判定应用已放弃处理并抢先自终止（V04）；重复信号只重复 settle（幂等）。
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("SIGHUP", onSighup);
    process.on("SIGBREAK", onSigbreak);
    handle = startSession({
      signalExit,
      stdout: adapter as unknown as NodeJS.WriteStream,
      terminalSize: () => ({ columns: realStdout.columns, rows: realStdout.rows }),
      stdin,
      options,
      version,
      ...(deps?.cwd ? { cwd: deps.cwd } : {}),
      closing,
      onExit: (code) => {
        settleReason = "user";
        settle(code);
      },
      onFatal: (error) => {
        fatal ??= error;
        settleReason = "fatal";
        settle(1);
      },
      ...(deps?.onBrandFrame ? { onBrandFrame: deps.onBrandFrame } : {}),
    });
    // 从启动即观察 Ink 的退出结果；Ink 存在 onError/unmount(error) 的拒绝
    // 路径，应用侧 onFatal 是不依赖框架细节的独立观察，两者互补（R01）。
    const inkExit = handle.waitUntilExit();
    void inkExit.catch(() => undefined);
    const outcome = await Promise.race([
      userExit.then((code) => ({ kind: "user" as const, code })),
      inkExit.then(
        () => ({ kind: "ink" as const }),
        (error: unknown) => ({ kind: "fatal" as const, error }),
      ),
    ]);
    if (outcome.kind === "fatal") {
      fatal = outcome.error;
      exitCode = 1;
    } else if (outcome.kind === "user") {
      exitCode = outcome.code;
    } else {
      exitCode = 0;
    }
    closing.current = true;
    try {
      await handle.closeResources();
    } catch (error) {
      fatal ??= error;
      exitCode = 1;
    }
    handle.unmount();
    // Node 的 destroy() 不会强制完成在途 _write 回调；目标已销毁时主动
    // 收束在途屏障，避免等待永远不来的回调（V01）。
    if (!outputFailed && realStdout.destroyed) {
      noteOutputFailure(new Error("stdout target destroyed"), "stdout-target-destroyed");
    }
    // 渲染异常不代表输出故障：健康适配器上的恢复字节照常冲完（V03）。
    // 只有输出链路确实失败/关闭时才中断不可完成的写入。
    if (outputFailed) {
      adapter.destroy();
    }
    // Ink 卸载的空写屏障在信号路径可能同步短路；追加自己的完成屏障，
    // 等适配器队列全部转发到真实 target 的写回调完成（V04）。
    // 目标在等待期间被销毁时（Node destroy 不完成在途回调），按状态轮询
    // 收束在途屏障，不等待永远不来的回调（V01）。
    let barriersDone = false;
    const destroyedPoll = setInterval(() => {
      if (!barriersDone && !outputFailed && realStdout.destroyed) {
        noteOutputFailure(new Error("stdout target destroyed"), "stdout-target-destroyed");
      }
    }, 25);
    try {
      await inkExit.catch(() => undefined);
      await new Promise<void>((resolve) => {
        adapter.write("", () => resolve());
      }).catch(() => undefined);
    } finally {
      barriersDone = true;
      clearInterval(destroyedPoll);
    }
    if (outputFailed && exitCode === 0) {
      // 用户/EOF 退出后收尾写失败也必须以失败上报，不能维持已兑现的 0（V02）。
      exitCode = 1;
      fatal ??= new Error("stdout write failed during teardown");
    }
  } catch (error) {
    fatal ??= error;
    exitCode = 1;
    handle?.unmount();
  } finally {
    closing.current = true;
    try {
      await handle?.closeResources();
    } catch (error) {
      fatal ??= error;
      exitCode = 1;
    }
    stdin.removeListener("end", onStdinEnd);
    stdin.removeListener("close", onStdinEnd);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGHUP", onSighup);
    process.removeListener("SIGBREAK", onSigbreak);
    adapter.removeListener("error", onAdapterError);
    realStdout.removeListener("error", onTargetError);
    realStdout.removeListener("close", onTargetClose);
    adapter.release();
  }
  for (const notice of handle?.historyNotices() ?? []) await writeDiagnostics(`codant: ${notice}`);
  const memoryForgetNotice = handle?.memoryForgetNotice();
  if (memoryForgetNotice !== undefined) await writeDiagnostics(`codant: ${memoryForgetNotice}`);
  if (fatal !== undefined && exitCode !== 0) {
    const message = fatal instanceof Error ? fatal.message : "Unexpected failure";
    await writeDiagnostics(`codant: ${message}（reason: ${settleReason}）`);
  }
  return exitCode;
}
