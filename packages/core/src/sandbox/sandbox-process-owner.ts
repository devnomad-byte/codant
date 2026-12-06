import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";

type Pipe = {
  original: Readable | Writable;
  firstClose: Promise<void>;
  closed: boolean;
  registered: boolean;
};
type Input = {
  bytes: Buffer;
  sha256: string;
  accepted: boolean;
  callbackSettled: boolean;
  callbackFailure?: unknown;
  completion: Promise<void>;
  settle: () => void;
};

/** Optional fixed-check consumer: original process/pipes and accepted raw IO, never caller close flags. */
export class SandboxProcessOwner {
  #child: ChildProcess | undefined;
  #noStartConfirmed = false;
  #childClose: Promise<void> | undefined;
  #childClosed = false;
  #childRegistered = false;
  #exitCode: number | null = null;
  #exitSignal: NodeJS.Signals | null = null;
  readonly #pipes = new Map<"stdin" | "stdout" | "stderr", Pipe>();
  readonly #pending = new Set<Promise<unknown>>();
  #input: Input | undefined;
  #rawChain: Promise<void> = Promise.resolve();
  #rawBytes = { stdout: 0, stderr: 0 };
  #failure: unknown;
  #hasFailure = false;
  #observationFailure: unknown;
  #revoked = false;
  #draining: Promise<void> | undefined;
  #stop: (() => void) | undefined;
  #framed = false;
  constructor(
    private readonly deps: {
      assertCurrent: () => void;
      rawSink: (channel: "stdout" | "stderr", raw: Buffer) => Promise<void>;
      progress: () => void;
    },
  ) {}

  get hasFailure(): boolean {
    return this.#hasFailure;
  }
  get failure(): unknown {
    return this.#failure ?? this.#observationFailure;
  }
  get snapshot(): Readonly<{
    pid: number | null;
    childRecorded: boolean;
    childClosed: boolean;
    pipes: Readonly<Record<string, boolean>>;
    inputSHA256: string | null;
    inputAccepted: boolean;
    inputCallbackSettled: boolean;
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    rawBytes: Readonly<{ stdout: number; stderr: number }>;
  }> {
    return Object.freeze({
      pid: this.#child?.pid ?? null,
      childRecorded: this.#child !== undefined,
      childClosed: this.#childClosed,
      pipes: Object.freeze(
        Object.fromEntries([...this.#pipes].map(([name, pipe]) => [name, pipe.closed])),
      ),
      inputSHA256: this.#input?.sha256 ?? null,
      inputAccepted: this.#input?.accepted ?? false,
      inputCallbackSettled: this.#input?.callbackSettled ?? this.#child !== undefined,
      exitCode: this.#exitCode,
      exitSignal: this.#exitSignal,
      rawBytes: Object.freeze({ ...this.#rawBytes }),
    });
  }
  assertAvailable(): void {
    this.deps.assertCurrent();
    if (
      this.#child !== undefined ||
      this.#draining !== undefined ||
      this.#noStartConfirmed ||
      this.#revoked ||
      this.#hasFailure ||
      this.#observationFailure !== undefined
    )
      throw new Error("原检查process owner已派发/撤准入，不替换原child", { cause: this.failure });
  }
  #notify(): void {
    try {
      this.deps.progress();
    } catch (error) {
      if (!this.#hasFailure) this.#failure = error;
      this.#hasFailure = true;
      this.#stopOriginal();
    }
  }
  #stopOriginal(): void {
    try {
      this.#stop?.();
    } catch (error) {
      if (!this.#hasFailure) this.#failure = error;
      this.#hasFailure = true;
    }
    // Drain only registered original streams. No further report IO is admitted after failure.
    for (const [name, pipe] of this.#pipes) {
      if (name !== "stdin" && !pipe.closed && "resume" in pipe.original) {
        try {
          pipe.original.resume();
        } catch (error) {
          this.#observationFailure ??= error;
        }
      }
    }
  }
  #fail(error: unknown): void {
    if (!this.#hasFailure) this.#failure = error;
    this.#hasFailure = true;
    this.#revoked = true;
    this.#stopOriginal();
    this.#notify();
  }
  /** Actual executor reports a known pre-spawn failure; this can never establish check success. */
  notStarted(error: unknown): void {
    if (this.#child !== undefined || this.#noStartConfirmed)
      throw new Error("原executor不能将已有child改成未派发");
    this.#noStartConfirmed = true;
    if (!this.#hasFailure) this.#failure = error;
    this.#hasFailure = true;
    this.#revoked = true;
    this.#notify();
  }
  /** Called immediately on actual spawn return; registration precedes every listener or observer. */
  bind(
    child: ChildProcess,
    options: { stdin: "pipe" | "ignore"; input?: Buffer; stop: () => void; framed?: true },
  ): void {
    if (this.#child !== undefined) throw new Error("原检查child不可覆盖");
    this.#child = child;
    this.#framed = options.framed === true;
    this.#stop = options.stop;
    let childClosed!: () => void;
    this.#childClose = new Promise<void>((resolve) => {
      childClosed = resolve;
    });
    try {
      child.once("close", (code, signal) => {
        this.#childClosed = true;
        this.#exitCode = code;
        this.#exitSignal = signal;
        childClosed();
        this.#notify();
      });
      this.#childRegistered = true;
      child.on("error", (error) => this.#fail(error));
    } catch (error) {
      this.#observationFailure ??= error;
      this.#fail(error);
    }
    for (const [name, original] of [
      ["stdin", child.stdin],
      ["stdout", child.stdout],
      ["stderr", child.stderr],
    ] as const) {
      if (original === null) {
        if (name !== "stdin" || options.stdin !== "ignore") {
          const error = new Error("原检查必需pipe缺失");
          this.#observationFailure ??= error;
          this.#fail(error);
        }
        continue;
      }
      let closed!: () => void;
      const pipe: Pipe = {
        original,
        firstClose: new Promise<void>((resolve) => {
          closed = resolve;
        }),
        closed: false,
        registered: false,
      };
      this.#pipes.set(name, pipe);
      try {
        original.once("close", () => {
          pipe.closed = true;
          closed();
          this.#notify();
        });
        pipe.registered = true;
        original.on("error", (error) => this.#fail(error));
      } catch (error) {
        this.#observationFailure ??= error;
        this.#fail(error);
      }
    }
    if (
      (options.stdin === "pipe") !== (child.stdin !== null) ||
      (options.stdin === "pipe" && options.input === undefined && !this.#framed) ||
      (options.stdin === "ignore" && options.input !== undefined)
    ) {
      const error = new Error("原检查实际stdin类型与输入身份不符");
      this.#observationFailure ??= error;
      this.#fail(error);
    }
    if (options.input !== undefined) {
      let settle!: () => void;
      const bytes = Buffer.from(options.input);
      this.#input = {
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        accepted: false,
        callbackSettled: false,
        completion: new Promise<void>((resolve) => {
          settle = resolve;
        }),
        settle,
      };
    }
    // A revoked lease stops only this recorded child; physical observers stay attached.
    try {
      this.deps.assertCurrent();
    } catch (error) {
      this.#fail(error);
    }
  }
  /** Original end/callback is performed here; no business caller can manufacture callback completion. */
  endInput(onComplete: () => void): void {
    const input = this.#input,
      stdin = this.#child?.stdin;
    if (input === undefined || stdin === null || stdin === undefined || input.accepted)
      throw new Error("原检查stdin派发身份缺失或重派");
    this.deps.assertCurrent();
    if (this.#revoked) throw new Error("检查输入已撤准入", { cause: this.failure });
    input.accepted = true;
    // Register the accepted callback before end; a synchronous dispatch failure is retained as unknown.
    this.#pending.add(input.completion);
    try {
      stdin.end(input.bytes, (error?: Error | null) => {
        if (input.callbackSettled) {
          this.#fail(new Error("原检查stdin callback重复"));
          return;
        }
        input.callbackSettled = true;
        if (error) {
          input.callbackFailure = error;
          this.#fail(error);
        } else {
          try {
            onComplete();
          } catch (cause) {
            this.#fail(cause);
          }
        }
        this.#pending.delete(input.completion);
        input.settle();
        this.#notify();
      });
    } catch (error) {
      input.callbackFailure = error;
      this.#fail(error);
      throw error;
    }
  }
  /** Original data handler supplies its exact stream; complete bytes are backpressured and retained. */
  capture(channel: "stdout" | "stderr", stream: Readable, raw: Buffer): void {
    const pipe = this.#pipes.get(channel);
    if (pipe?.original !== stream || this.#child === undefined)
      throw new Error("检查raw数据不是同原child pipe");
    this.#capture(channel, stream, pipe, raw);
  }
  /** Only the installed native decoder supplies bytes from this original broker. */
  captureNative(channel: "stdout" | "stderr", child: ChildProcess, raw: Buffer): void {
    const pipe = this.#pipes.get("stdout");
    if (!this.#framed || child !== this.#child || !child.stdout || pipe?.original !== child.stdout)
      throw new Error("Native output is not from the original framed broker");
    this.#capture(channel, child.stdout, pipe, raw);
  }
  confirmNativeInput(child: ChildProcess): void {
    const input = this.#input;
    if (!this.#framed || child !== this.#child || !input || input.callbackSettled)
      throw new Error("Native input confirmation does not match the original target");
    input.accepted = true;
    input.callbackSettled = true;
    input.settle();
    this.#notify();
  }
  #capture(channel: "stdout" | "stderr", stream: Readable, pipe: Pipe, raw: Buffer): void {
    this.#rawBytes[channel] += raw.length;
    if (this.#revoked) {
      stream.resume();
      return;
    }
    const bytes = Buffer.from(raw);
    if (this.#rawBytes[channel] > 32 * 1024 * 1024) {
      this.#fail(new Error("检查完整raw报告超过32MiB，不能采用截断成功"));
      return;
    }
    stream.pause();
    const original = this.#rawChain.then(async () => {
      if (this.#revoked)
        throw new Error("检查raw派发已撤准入，原部分报告保留", { cause: this.failure });
      this.deps.assertCurrent();
      for (let at = 0; at < bytes.length; at += 65536) {
        await this.deps.rawSink(channel, bytes.subarray(at, at + 65536));
        this.deps.assertCurrent();
      }
    });
    this.#rawChain = original;
    this.#pending.add(original);
    void original.then(
      () => {
        this.#pending.delete(original);
        this.#notify();
        if (!this.#revoked && !pipe.closed) {
          try {
            this.deps.assertCurrent();
            stream.resume();
          } catch (error) {
            this.#fail(error);
          }
        }
      },
      (error: unknown) => {
        this.#pending.delete(original);
        this.#fail(error);
      },
    );
  }
  revoke(error: unknown): void {
    this.#fail(error);
  }
  /** Wait only accepted native raw callbacks; this never confirms child, pipes or Job closure. */
  async drainNativeOutput(): Promise<void> {
    if (!this.#framed || this.#child === undefined)
      throw new Error("原native输出callback缺同已绑定broker");
    const original = this.#rawChain;
    await original;
    if (this.#hasFailure || this.#revoked)
      throw new Error("原native输出callback失败或已撤准入", { cause: this.failure });
  }
  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    this.#draining = Promise.resolve().then(async () => {
      if (this.#child === undefined && this.#pipes.size === 0 && this.#pending.size === 0) {
        this.assertSettled();
        return;
      }
      if (
        !this.#childRegistered ||
        this.#observationFailure !== undefined ||
        this.#childClose === undefined ||
        [...this.#pipes.values()].some((pipe) => !pipe.registered)
      )
        throw new Error("原检查实体首次关闭观察未登记，保留同owner", {
          cause: this.#observationFailure,
        });
      await Promise.all([
        this.#childClose,
        ...[...this.#pipes.values()].map((pipe) => pipe.firstClose),
        ...(this.#input?.accepted ? [this.#input.completion] : []),
      ]);
      for (;;) {
        const pending = [...this.#pending];
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
      this.assertSettled();
    });
    return this.#draining;
  }
  /** Physical retirement and business failure are separate facts; failure never becomes pass. */
  assertSettled(): void {
    if (this.#child === undefined && this.#pipes.size === 0 && this.#pending.size === 0) return;
    if (
      !this.#childClosed ||
      !this.#childRegistered ||
      this.#observationFailure !== undefined ||
      [...this.#pipes.values()].some((pipe) => !pipe.closed || !pipe.registered) ||
      this.#pending.size !== 0 ||
      (this.#input?.accepted === true && !this.#input.callbackSettled)
    )
      throw new Error("原检查child/pipe/accepted IO/callback首次关闭未确认", {
        cause: this.#observationFailure ?? this.#input?.callbackFailure,
      });
  }
}
