import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";

/** Native line editing, with secret output suppressed before it reaches any terminal. */
export async function askModelQuestion(query: string, secret = false): Promise<string> {
  if (secret && (!input.isTTY || typeof input.setRawMode !== "function")) {
    throw new Error("终端无法安全隐藏密钥；请使用标准输入管道，不会降级为回显输入。");
  }
  const wasRaw = input.isRaw === true;
  const wasFlowing = input.readableFlowing;
  const controller = new AbortController();
  const abort = (error: Error): void => {
    controller.abort(error);
  };
  const ended = (): void => abort(new Error("输入已关闭，未保存未完成的内容。"));
  const cancelled = (): void => abort(new Error("输入已取消。"));
  const ownedWrites: Promise<void>[] = [];
  const visible = (text: string): void => {
    const write = new Promise<void>((resolve, reject) => {
      try {
        output.write(text, (error) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error);
      }
    });
    ownedWrites.push(write);
    void write.catch((error: unknown) =>
      abort(error instanceof Error ? error : new Error("终端输出失败")),
    );
  };
  const display = new Writable({
    write(chunk: Buffer, encoding, callback) {
      if (secret) {
        callback();
        return;
      }
      try {
        output.write(chunk, encoding, callback);
      } catch (error) {
        callback(error instanceof Error ? error : new Error("终端输出失败"));
      }
    },
  });
  let rl: ReturnType<typeof createInterface> | undefined;
  let answer: string | undefined;
  let failure: unknown;
  input.on("error", abort);
  input.once("end", ended);
  input.once("close", ended);
  output.on("error", abort);
  output.once("close", ended);
  display.on("error", abort);
  try {
    if (input.readableEnded || input.destroyed) throw new Error("标准输入已关闭。");
    rl = createInterface({
      input,
      output: display,
      terminal: input.isTTY === true,
      historySize: 0,
    });
    rl.once("SIGINT", cancelled);
    rl.once("close", ended);
    rl.on("error", abort);
    if (secret && input.isRaw !== true) throw new Error("终端未能关闭回显，已取消密钥输入。");
    if (secret) visible(query);
    answer = await rl.question(secret ? "" : query, { signal: controller.signal });
    if (controller.signal.aborted) throw controller.signal.reason;
    if (secret) visible("\n");
  } catch (error) {
    failure = controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    const cleanupErrors: unknown[] = [];
    try {
      rl?.removeListener("close", ended);
      rl?.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
    for (const write of await Promise.allSettled(ownedWrites)) {
      if (write.status === "rejected" && write.reason !== failure) cleanupErrors.push(write.reason);
    }
    try {
      display.end();
      await finished(display, { cleanup: true });
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (failure === undefined && controller.signal.aborted) failure = controller.signal.reason;
    input.removeListener("error", abort);
    input.removeListener("end", ended);
    input.removeListener("close", ended);
    output.removeListener("error", abort);
    output.removeListener("close", ended);
    try {
      if (input.isTTY && input.isRaw !== wasRaw) input.setRawMode(wasRaw);
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      if (wasFlowing === true) input.resume();
      else input.pause();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        failure === undefined ? cleanupErrors : [failure, ...cleanupErrors],
        "终端输入清理失败，未保存输入内容",
      );
    }
  }
  if (failure !== undefined) throw failure;
  if (answer === undefined) throw new Error("输入未完成。");
  return answer;
}
