// 测试用伪造 TTY 流：字节收集、可控写回调闸门、resize 与背压开关。
// 只替代 I/O 边界，不是通用终端模拟器（DDD §7）。

import { PassThrough, Writable } from "node:stream";

export interface RawRecorder {
  readonly rawModeCalls: boolean[];
}

export function fakeStdin(): NodeJS.ReadStream & RawRecorder {
  const stream = new PassThrough() as PassThrough & { isTTY: boolean };
  stream.isTTY = true;
  const recorder: RawRecorder = { rawModeCalls: [] };
  Object.assign(stream, {
    setRawMode: (mode: boolean) => {
      recorder.rawModeCalls.push(mode);
    },
    ref: () => undefined,
    unref: () => undefined,
    recorder,
  });
  return stream as unknown as NodeJS.ReadStream & RawRecorder;
}

interface TargetOptions {
  /** 每次写回调是否立即完成；false=进入闸门等待 release()。 */
  readonly auto?: boolean;
  /** write() 恒返回 false，模拟满缓冲背压。 */
  readonly alwaysBackpressure?: boolean;
}

/** 可控目标流：收集字节；写回调可闸门化，可注入错误。 */
export class GateTarget extends Writable {
  readonly isTTY = true;
  columns: number;
  rows: number;
  readonly chunks: Buffer[] = [];
  readonly pending: Array<(error?: Error | null) => void> = [];
  auto: boolean;
  readonly alwaysBackpressure: boolean;
  failMessage: string | undefined;

  constructor(columns = 120, rows = 40, options: TargetOptions = {}) {
    super();
    this.columns = columns;
    this.rows = rows;
    this.auto = options.auto ?? true;
    this.alwaysBackpressure = options.alwaysBackpressure ?? false;
  }

  get bytes(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  get byteLength(): number {
    return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  override write(chunk: Buffer | string, callback?: (error?: Error | null) => void): boolean;
  override write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback?: (error?: Error | null) => void,
  ): boolean;
  override write(
    chunk: Buffer | string,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    maybeCallback?: (error?: Error | null) => void,
  ): boolean {
    const callback = typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const done = (error?: Error | null): void => callback?.(error ?? null);
    if (this.auto) {
      if (this.failMessage) done(new Error(this.failMessage));
      else queueMicrotask(() => done());
    } else {
      this.pending.push(done);
    }
    return !this.alwaysBackpressure;
  }

  /** 释放闸门中的全部写回调。 */
  release(error?: Error): void {
    for (const done of this.pending.splice(0)) done(error);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.emit("resize");
  }
}

export type StandardBehavior = "ok" | "async-error" | "never-complete";

/**
 * 标准 Node Writable 目标：走真实 _write/错误/关闭机制（V01）。
 * ok=异步完成；async-error 以 callback(error) 失败并触发真实 error 事件；
 * never-complete 挂起回调直到 destroy()（销毁后回调带 PREMATURE_CLOSE 完成）。
 */
export class StandardTarget extends Writable {
  readonly isTTY = true;
  columns: number;
  rows: number;
  readonly chunks: Buffer[] = [];
  behavior: StandardBehavior = "ok";
  errorMessage = "REAL_STDOUT_ERROR";

  constructor(columns = 120, rows = 40) {
    super();
    this.columns = columns;
    this.rows = rows;
  }

  get bytes(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  get byteLength(): number {
    return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    if (this.behavior === "ok") {
      queueMicrotask(() => callback(null));
    } else if (this.behavior === "async-error") {
      queueMicrotask(() => callback(new Error(this.errorMessage)));
    }
    // never-complete：回调由 destroy() 负责完成。
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.emit("resize");
  }
}
