// stdio↔UDS/命名管道 字节级桥（DDD 03）。
// 零协议知识：两侧成帧同为 JSONL（NDJSON），字节直拷；协议校验/帧上限/
// 版本协商全部由 daemon 侧既有逻辑执行。半关闭语义对标 Codex stdio-to-uds：
// stdin EOF → 对 daemon 连接做写侧 shutdown（冲刷后 FIN）；连接关闭 →
// 冲刷 stdout；两向均完成才算干净退出（0）。桥退出不影响 daemon 与已接受任务。

import { createConnection } from "node:net";

import { Writable } from "node:stream";
import type { Readable } from "node:stream";

import { runtimePaths } from "@codant/core/platform";

export interface BridgeOptions {
  /** 测试注入用；默认 process.stdin。 */
  readonly stdin?: Readable;
  /** 测试注入用；默认 process.stdout。 */
  readonly stdout?: Writable;
  readonly dataDirectory?: string;
  /** EOF drain/stalled-output deadline, not an active model request timeout. */
  readonly drainTimeoutMs?: number;
}

export async function runBridge(options: BridgeOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const paths = runtimePaths(options.dataDirectory);
  return new Promise<number>((resolve) => {
    const socket = createConnection({ path: paths.endpoint, allowHalfOpen: true });
    let connected = false;
    let settled = false;
    let outputFinished = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let writeTimer: NodeJS.Timeout | undefined;
    let inputWriteTimer: NodeJS.Timeout | undefined;

    const input = new Writable({
      highWaterMark: socket.writableHighWaterMark,
      write(chunk: Buffer, _encoding, callback) {
        inputWriteTimer = setTimeout(
          () => onError(new Error("Daemon input write timed out")),
          options.drainTimeoutMs ?? 30_000,
        );
        socket.write(chunk, (error) => {
          clearTimeout(inputWriteTimer);
          if (error) socket.once("error", () => undefined);
          callback(error);
        });
      },
      final(callback) {
        if (socket.destroyed) callback();
        else socket.end(callback);
      },
    });

    // This owned sink can finish without ending the parent's stdout. Its write
    // callbacks preserve pipe backpressure and acknowledge real stdout writes.
    const output = new Writable({
      highWaterMark: stdout.writableHighWaterMark,
      write(chunk: Buffer, _encoding, callback) {
        // Backpressure can defer the readable end event itself. Bound a stalled
        // write separately; no timer runs while waiting for model output.
        writeTimer = setTimeout(
          () => onError(new Error("Client output write timed out")),
          options.drainTimeoutMs ?? 30_000,
        );
        try {
          stdout.write(chunk, (error) => {
            clearTimeout(writeTimer);
            // Node invokes the write callback before emitting error. Our owned
            // sink can settle first, so retain a one-shot listener for that emit.
            if (error) stdout.once("error", () => undefined);
            callback(error);
          });
        } catch (error) {
          clearTimeout(writeTimer);
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });

    const finish = (code: number, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(drainTimer);
      clearTimeout(writeTimer);
      clearTimeout(inputWriteTimer);
      stdin.unpipe(input);
      stdin.pause();
      socket.unpipe(output);
      stdin.removeListener("end", onInputEnd);
      stdin.removeListener("close", onInputClose);
      stdin.removeListener("error", onError);
      stdout.removeListener("error", onError);
      stdout.removeListener("close", onOutputClose);
      socket.removeListener("connect", onConnect);
      socket.removeListener("end", onOutputEnd);
      socket.removeListener("finish", maybeFinish);
      socket.removeListener("close", onSocketClose);
      socket.once("close", () => socket.removeListener("error", onError));
      socket.destroy();
      input.destroy();
      output.destroy();
      if (error) {
        const message = connected
          ? `bridge relay failed: ${error.message}`
          : `Cannot connect to daemon at ${paths.endpoint}: ${error.message}. Run codant serve first.`;
        process.stderr.write(`codant: ${message}\n`);
      }
      resolve(code);
    };
    const onError = (error: Error): void => finish(1, error);
    const beginDrain = (): void => {
      if (drainTimer === undefined && !settled) {
        drainTimer = setTimeout(
          () => onError(new Error("Bridge output drain timed out")),
          options.drainTimeoutMs ?? 30_000,
        );
      }
    };
    const maybeFinish = (): void => {
      if (outputFinished && input.writableFinished) finish(0);
    };
    const onInputEnd = (): void => beginDrain();
    const onInputClose = (): void => {
      if (!stdin.readableEnded) onError(new Error("Client input closed unexpectedly"));
    };
    const onOutputClose = (): void => onError(new Error("Client output closed unexpectedly"));
    const onOutputEnd = (): void => {
      beginDrain();
      stdin.unpipe(input);
      stdin.pause();
      if (!input.writableEnded) input.end();
    };
    const onSocketClose = (): void => {
      if (!socket.readableEnded) onError(new Error("Daemon connection closed unexpectedly"));
      else {
        beginDrain();
        maybeFinish();
      }
    };
    const onConnect = (): void => {
      connected = true;
      clearTimeout(connectTimer);
      if (stdin.destroyed || stdout.destroyed) {
        onError(new Error("Client stream is closed"));
        return;
      }
      stdin.pipe(input);
      socket.pipe(output);
      if (stdin.readableEnded) beginDrain();
    };
    const connectTimer = setTimeout(() => onError(new Error("Connection timed out")), 5000);
    stdin.once("end", onInputEnd);
    stdin.once("close", onInputClose);
    stdin.on("error", onError);
    stdout.on("error", onError);
    stdout.once("close", onOutputClose);
    socket.once("connect", onConnect);
    socket.on("error", onError);
    socket.once("end", onOutputEnd);
    socket.once("close", onSocketClose);
    socket.once("finish", maybeFinish);
    input.on("error", onError);
    input.once("finish", maybeFinish);
    output.on("error", onError);
    output.once("finish", () => {
      outputFinished = true;
      maybeFinish();
    });
  });
}
