import { createConnection } from "node:net";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { stripVTControlCharacters } from "node:util";
import type { z } from "zod";

import { SessionManager } from "@codant/core/ant";
import { PheromoneBus, systemClock } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { runtimePaths } from "@codant/core/platform";
import { JsonLineDecoder } from "./framing.js";
import { SessionOutputReader } from "./session-output-client.js";
import { sessionOutputEnableResponseSchema } from "./session-output-protocol.js";
import { redactEventText } from "./event-redaction.js";
import { readHuntAnswer } from "./hunt-answer.js";
import { runHunt } from "./hunt.js";
import type { HuntApprovalDecision, HuntObservationOrigin, HuntOptions } from "./hunt.js";
import {
  modeSetParamsSchema,
  modeSetResponseSchema,
  responseSchema,
  sessionResumeResponseSchema,
  sessionStartResponseSchema,
} from "./protocol.js";
import { negotiateSessionProtocol } from "./session-handshake.js";
import type { sessionListResponseSchema } from "./protocol.js";

/** Offline history entry: owns core access without starting a daemon or loading model config. */
export async function listSavedSessions(): Promise<
  z.infer<typeof sessionListResponseSchema>["sessions"]
> {
  const manager = new SessionManager({
    bus: new PheromoneBus(systemClock()),
    modelClient: new ModelClient(),
  });
  return manager.listSaved();
}

type DaemonReply = z.infer<typeof responseSchema>;

export class DaemonRpcError extends Error {
  constructor(
    readonly code: number,
    method: string,
    message: string,
  ) {
    super(`Daemon rejected ${method} (${code}): ${message}`);
    this.name = "DaemonRpcError";
  }
}

/** 轻量 daemon 客户端：单连接上顺序发 JSON-RPC 请求，收响应+审批通知。 */
export class DaemonChannel {
  readonly socket;
  #decoder = new JsonLineDecoder();
  readonly #output: SessionOutputReader;
  #outputEnableId: string | undefined;
  #nextId = 0;
  #pending = new Map<string, (reply: DaemonReply | Error) => void>();
  onApprovalRequest:
    | ((request: { approvalId: string; tool: string; path: string; preview?: string }) => void)
    | undefined;

  constructor(endpoint: string) {
    this.socket = createConnection(endpoint);
    const failPending = (error: Error): void => {
      this.#outputEnableId = undefined;
      this.#output.dispose();
      for (const finish of this.#pending.values()) finish(error);
    };
    const invalid = (reason: string): void => {
      failPending(new Error(reason));
      this.socket.destroy();
    };
    this.#output = new SessionOutputReader({
      write: (frame) => {
        this.socket.write(frame, (error) => {
          if (error) invalid("读取后台回复分片时连接中断。");
        });
      },
      deliver: (value) => this.#dispatch(value),
      invalid,
    });
    this.socket.on("error", (cause) => failPending(new Error("daemon 连接发生错误。", { cause })));
    this.socket.once("close", () => failPending(new Error("daemon 连接已关闭。")));
    this.socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.#decoder.push(chunk))
          this.#output.receive(JSON.parse(frame), Buffer.byteLength(frame) + 1);
      } catch {
        // 协议错误直接忽略
      }
    });
  }

  #dispatch(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const reply = value as {
      id?: unknown;
      method?: string;
      params?: { approvalId?: string; tool?: string; path?: string; preview?: unknown };
    };
    if (this.#outputEnableId !== undefined && reply.id === this.#outputEnableId) {
      this.#outputEnableId = undefined;
      const ack = responseSchema.safeParse(value);
      if (
        ack.success &&
        "result" in ack.data &&
        sessionOutputEnableResponseSchema.safeParse(ack.data.result).success
      )
        this.#output.enable();
    }
    if (reply.method === "approval/request" && reply.params?.approvalId !== undefined) {
      this.onApprovalRequest?.({
        approvalId: reply.params.approvalId,
        tool: reply.params.tool ?? "unknown",
        path: reply.params.path ?? "unknown",
        ...(typeof reply.params.preview === "string" ? { preview: reply.params.preview } : {}),
      });
      return;
    }
    const finish = typeof reply.id === "string" ? this.#pending.get(reply.id) : undefined;
    if (finish !== undefined) {
      const parsed = responseSchema.safeParse(reply);
      finish(parsed.success ? parsed.data : new Error("收到无效的 daemon 回执。"));
    }
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once("error", (error) =>
        reject(new Error(`Cannot connect to daemon; run codant serve first. ${error.message}`)),
      );
      this.socket.once("connect", () => resolve());
    });
  }

  async call<T>(method: string, params: Record<string, unknown>, timeoutMs = 300_000): Promise<T> {
    if (this.socket.destroyed || !this.socket.writable) throw new Error("daemon 连接不可写。");
    const id = `chat-${this.#nextId++}`;
    if (method === "session/outputEnable") this.#outputEnableId = id;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise<T>((resolve, reject) => {
      const finish = (reply: DaemonReply | Error): void => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        if (reply instanceof Error) reject(reply);
        else if ("error" in reply)
          reject(new DaemonRpcError(reply.error.code, method, reply.error.message));
        else resolve(reply.result as T);
      };
      const timer = setTimeout(() => finish(new Error(`Request '${method}' timed out`)), timeoutMs);
      this.#pending.set(id, finish);
      try {
        this.socket.write(frame, (cause) => {
          if (cause) finish(new Error("向 daemon 写入请求未确认。", { cause }));
        });
      } catch (cause) {
        finish(new Error("向 daemon 写入请求未确认。", { cause }));
      }
    });
  }

  async enableSessionOutput(): Promise<void> {
    try {
      await this.call("session/outputEnable", { version: 1 }, 1000);
    } catch {
      // An older daemon can continue without paginated output.
    }
  }

  close(): void {
    this.#outputEnableId = undefined;
    this.#output.dispose();
    this.socket.destroy();
  }
}

function approvalText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === "\n" ? char : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

async function* promptLines(rl: ReturnType<typeof createInterface>): AsyncGenerator<string> {
  for (;;) {
    const text = await rl.question("you> ").catch(() => undefined);
    if (text === undefined) return;
    yield text;
  }
}

/** 共享的 chat readline 循环（runChat 和 runResume 复用）。 */
async function chatLoop(
  channel: DaemonChannel,
  sessionId: string,
  greeting: string,
  nonInteractive: boolean,
): Promise<number> {
  const rl = createInterface(
    nonInteractive ? { input, terminal: false, crlfDelay: Infinity } : { input, output },
  );
  let inputError: Error | undefined;
  if (nonInteractive)
    rl.on("error", (error) => {
      inputError = error;
      rl.close();
    });
  channel.onApprovalRequest = (request) => {
    if (nonInteractive) {
      void channel
        .call("approval/respond", { approvalId: request.approvalId, decision: "denied" })
        .catch(() => undefined);
      return;
    }
    process.stdout.write(
      `\n⚠️  工蚁请求 ${approvalText(request.tool)} → ${approvalText(request.path)}\n${request.preview === undefined ? "" : `${approvalText(request.preview)}\n`}批准？(y=本次 / s=本会话 / n=拒绝 / a=中止): `,
    );
    void rl.question("").then(async (answer) => {
      const trimmed = answer.trim().toLowerCase();
      const decision =
        trimmed === "y" || trimmed === "yes"
          ? "approved"
          : trimmed === "s" || trimmed === "session"
            ? "approved_for_session"
            : trimmed === "a" || trimmed === "abort"
              ? "abort"
              : "denied";
      await channel
        .call("approval/respond", { approvalId: request.approvalId, decision })
        .catch(() => undefined);
      process.stdout.write("you> ");
    });
  };
  try {
    process.stdout.write(greeting);
    await consumeChatLines(channel, sessionId, nonInteractive ? rl : promptLines(rl));
    if (inputError !== undefined) throw new Error("读取会话输入失败。", { cause: inputError });
    return 0;
  } finally {
    channel.onApprovalRequest = undefined;
    rl.close();
    channel.close();
  }
}

async function consumeChatLines(
  channel: DaemonChannel,
  sessionId: string,
  lines: AsyncIterable<string>,
): Promise<void> {
  for await (const text of lines) {
    const trimmed = text.trim();
    if (trimmed.length === 0) continue;
    if (trimmed === "/exit" || trimmed === "/quit") {
      await channel.call("session/exit", { sessionId }).catch((error: unknown) => {
        process.stdout.write(
          `会话退出未全部确认：${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
      break;
    }
    if (trimmed === "/refresh") {
      try {
        await channel.call("session/refresh", { sessionId });
        process.stdout.write("已清除已读缓存。下一问将重新侦查。\n");
      } catch (error) {
        process.stdout.write(`刷新失败：${error instanceof Error ? error.message : "未知错误"}\n`);
      }
      continue;
    }
    if (trimmed.split(/\s+/)[0] === "/mode") {
      const args = trimmed.split(/\s+/);
      const mode = args[1];
      if (
        args.length === 2 &&
        mode !== undefined &&
        ["plan", "confirm", "auto", "full"].includes(mode)
      ) {
        try {
          await channel.call("mode/set", { mode, sessionId });
          process.stdout.write(`权限模式已切换为 ${mode}。\n`);
        } catch (error) {
          process.stdout.write(
            `模式切换失败：${error instanceof Error ? error.message : "未知错误"}\n`,
          );
        }
      } else {
        process.stdout.write("用法: /mode <plan|confirm|auto|full>\n");
      }
      continue;
    }
    process.stdout.write("蚁> …\n");
    try {
      const reply = await channel.call<{ reply: string }>("session/send", {
        sessionId,
        text: trimmed,
      });
      process.stdout.write(`${reply.reply}\n`);
    } catch (error) {
      process.stdout.write(`错误: ${error instanceof Error ? error.message : "未知"}\n`);
    }
  }
}

async function confirmReadlineMode(
  channel: DaemonChannel,
  mode: z.infer<typeof modeSetParamsSchema>["mode"],
  sessionId?: string,
): Promise<void> {
  try {
    const reply = modeSetResponseSchema.safeParse(
      await channel.call<unknown>(
        "mode/set",
        { mode, ...(sessionId === undefined ? {} : { sessionId }) },
        30_000,
      ),
    );
    if (channel.socket.destroyed) throw new Error("daemon 连接已关闭。");
    if (!reply.success || reply.data.mode !== mode) throw new Error("收到不匹配的模式回执。");
  } catch (cause) {
    const phase =
      sessionId === undefined
        ? "启动模式未确认，未选择会话。"
        : "会话已恢复，所请求模式未确认；未读取输入。";
    const detail =
      cause instanceof DaemonRpcError && cause.code === -32601
        ? "当前 daemon 不支持模式确认，请升级后重新连接。"
        : cause instanceof Error
          ? cause.message
          : "未知错误";
    throw new Error(phase + detail, { cause });
  }
}

async function runReadlineSession(action: "start" | "resume", mode?: string): Promise<number> {
  let channel: DaemonChannel | undefined;
  let awaitingSession = false;
  try {
    const requested = modeSetParamsSchema.shape.mode.optional().safeParse(mode);
    if (!requested.success) throw new Error("启动模式无效，使用 plan、confirm、auto 或 full。");
    channel = new DaemonChannel(runtimePaths().endpoint);
    await channel.connect();
    const socket = channel.socket;
    const nonInteractive = input.isTTY !== true || output.isTTY !== true;
    const protocol = await negotiateSessionProtocol(
      channel,
      () => !socket.destroyed,
      (error) => error instanceof DaemonRpcError && error.code === -32001,
      {
        nonInteractive,
        isInvalidInitializeParams: (error) =>
          error instanceof DaemonRpcError && error.code === -32602,
      },
    );
    await channel.enableSessionOutput();
    if (action === "resume" && !protocol.supportsResumeCwd)
      throw new Error("尚未恢复会话：daemon不支持恢复工作目录，请升级daemon并重新连接。");
    if (requested.data !== undefined) await confirmReadlineMode(channel, requested.data);
    awaitingSession = true;
    const raw = await channel.call<unknown>(
      action === "start" ? "session/start" : "session/resume",
      {
        cwd: process.cwd(),
      },
    );
    const session =
      action === "start"
        ? sessionStartResponseSchema.parse(raw)
        : sessionResumeResponseSchema.parse(raw);
    awaitingSession = false;
    // A live restore retains its existing mode until the explicit scoped write.
    if (action === "resume" && requested.data !== undefined)
      await confirmReadlineMode(channel, requested.data, session.sessionId);
    const greeting =
      "restored" in session
        ? `已恢复会话 ${session.sessionId}（${session.restored} 条历史消息）。继续对话；/exit 退出。\n`
        : `已连接蚁群（会话 ${session.sessionId}）。输入消息对话；/refresh 重查；/mode <plan|confirm|auto|full>；/exit 退出。\n`;
    return await chatLoop(channel, session.sessionId, greeting, nonInteractive);
  } catch (error) {
    if (channel !== undefined && !channel.socket.destroyed) channel.close();
    const phase = awaitingSession ? "会话选择未确认，未读取输入。" : "";
    process.stderr.write(
      `codant: ${phase}${error instanceof Error ? error.message : "会话启动失败"}\n`,
    );
    return 1;
  }
}

/** `codant chat [--mode <plan|confirm|auto|full>]`：新会话。 */
export function runChat(mode?: string): Promise<number> {
  return runReadlineSession("start", mode);
}

/** `codant resume [--mode <plan|confirm|auto|full>]`：恢复上次会话。 */
export function runResume(mode?: string): Promise<number> {
  return runReadlineSession("resume", mode);
}

/** Optional terminal progress; it has no authority over the accepted task. */
export interface HuntProgressSink {
  observe(origin: HuntObservationOrigin): void;
  event(): void;
  pause(signal: AbortSignal): Promise<boolean>;
  resume(): void;
  close(): void;
}

/** `codant hunt "task"`：真围猎（事件流到终态）。 */
export async function runRealHunt(
  title: string,
  onApproval?: HuntOptions["onApproval"],
  selection: Pick<
    HuntOptions,
    "acceptance" | "deliverable" | "checkIds" | "fromTaskId" | "fromArtifactId"
  > = {},
  progress?: HuntProgressSink,
): Promise<number> {
  const controller = new AbortController();
  let progressClosed = false;
  const optional = (effect: () => void): void => {
    try {
      void Promise.resolve(effect()).catch(() => undefined);
    } catch {
      // Optional progress must not change the hunt outcome.
    }
  };
  const closeProgress = (): void => {
    if (progressClosed) return;
    progressClosed = true;
    if (progress !== undefined) optional(() => progress.close());
  };
  const onInterrupt = (): void => {
    closeProgress();
    controller.abort();
  };
  const approvalHandler: HuntOptions["onApproval"] =
    progress === undefined || onApproval === undefined
      ? onApproval
      : async (request, signal) => {
          if (signal.aborted) return "abort";
          try {
            let pending: Promise<boolean>;
            try {
              pending = progress.pause(signal);
            } catch {
              closeProgress();
              return "abort";
            }
            const paused = await new Promise<boolean>((resolve) => {
              let settled = false;
              const finish = (value: boolean): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", aborted);
                resolve(value);
              };
              const aborted = (): void => finish(false);
              signal.addEventListener("abort", aborted, { once: true });
              void Promise.resolve(pending).then(
                (value) => finish(value === true),
                () => finish(false),
              );
              if (signal.aborted) finish(false);
            });
            if (!paused || signal.aborted) {
              closeProgress();
              return "abort";
            }
            const decision = onApproval(request, signal);
            return await new Promise<HuntApprovalDecision>((resolve, reject) => {
              let settled = false;
              const finish = (value: HuntApprovalDecision): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", aborted);
                resolve(value);
              };
              const fail = (error: unknown): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", aborted);
                reject(error);
              };
              const aborted = (): void => {
                // A prompt that ignores abort may still own the terminal.
                closeProgress();
                finish("abort");
              };
              signal.addEventListener("abort", aborted, { once: true });
              void Promise.resolve(decision).then(finish, fail);
              if (signal.aborted) aborted();
            });
          } finally {
            optional(() => progress.resume());
          }
        };
  let outputFailed = false;
  process.on("SIGINT", onInterrupt);
  function write(line: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let returned = false;
      let completed = false;
      let drained = false;
      const finish = (error?: Error, awaitingError = false): void => {
        signal?.removeEventListener("abort", aborted);
        process.stdout.off("drain", onDrain);
        if (!awaitingError) {
          process.stdout.off("error", onError);
          process.stdout.off("close", onClose);
        }
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const check = (): void => {
        if (returned && completed && drained) finish();
      };
      const onDrain = (): void => {
        drained = true;
        check();
      };
      const onError = (error: Error): void => {
        outputFailed = true;
        finish(error);
      };
      const onClose = (): void => {
        outputFailed = true;
        finish(new Error("stdout closed before output completed"));
      };
      const aborted = (): void =>
        finish(new Error("Hunt observation ended before output completed"), !completed);
      process.stdout.once("error", onError);
      process.stdout.once("close", onClose);
      process.stdout.once("drain", onDrain);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) {
        aborted();
        return;
      }
      try {
        const accepted = process.stdout.write(line + "\n", (error) => {
          if (error) {
            outputFailed = true;
            finish(error, true);
          } else {
            completed = true;
            if (settled) finish();
            else check();
          }
        });
        drained ||= accepted;
        returned = true;
        check();
      } catch (error) {
        outputFailed = true;
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  let taskId: string | undefined;
  let rootTaskId: string | undefined;
  try {
    const outcome = await runHunt({
      ...selection,
      title,
      cwd: process.cwd(),
      timeoutMs: 300_000,
      abort: controller.signal,
      onAccepted: (receipt, signal) => {
        taskId = receipt.taskId;
        rootTaskId = receipt.rootTaskId;
        return write(`已受理任务 ${taskId}；查询：codant task show ${taskId}`, signal);
      },
      onEvent:
        progress === undefined
          ? write
          : (line, signal) => {
              if (!progressClosed) optional(() => progress.event());
              return write(line, signal);
            },
      ...(progress === undefined
        ? {}
        : { onObservation: (origin: HuntObservationOrigin) => progress.observe(origin) }),
      ...(approvalHandler === undefined ? {} : { onApproval: approvalHandler }),
    });
    closeProgress();
    taskId = outcome.taskId;
    if (controller.signal.aborted) {
      await write(`hunt ${outcome.taskId} ${outcome.status}`);
      return 130;
    }
    if (selection.deliverable === "answer" && outcome.status === "completed") {
      let answer: string;
      try {
        if (rootTaskId === undefined) throw new Error("原任务根身份未确认");
        answer = await readHuntAnswer(taskId, rootTaskId, controller.signal);
      } catch {
        if (controller.signal.aborted) {
          await write(`hunt ${outcome.taskId} ${outcome.status}`);
          return 130;
        }
        process.stderr.write(
          `原任务 ${taskId} 已完成，但答案读取未确认；请使用 codant task history ${taskId} 查看原记录，请勿重新提交。\n`,
        );
        await write(`hunt ${taskId} completed`, controller.signal);
        return 1;
      }
      if (controller.signal.aborted) {
        await write(`hunt ${outcome.taskId} ${outcome.status}`);
        return 130;
      }
      const safe = redactEventText(
        stripVTControlCharacters(answer)
          .replace(/\r\n/gu, "\n")
          .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ""),
      );
      await write(`答案：\n${safe}`, controller.signal);
    }
    await write(`hunt ${outcome.taskId} ${outcome.status}`, controller.signal);
    if (controller.signal.aborted) return 130;
    return outcome.status === "completed" ? 0 : outcome.status === "failed" ? 1 : 2;
  } catch (error) {
    process.stderr.write(
      `codant: ${error instanceof Error ? error.message : "Hunt failed"}${taskId ? `; inspect with codant task show ${taskId}` : ""}\n`,
    );
    return controller.signal.aborted && !outputFailed ? 130 : 1;
  } finally {
    closeProgress();
    process.off("SIGINT", onInterrupt);
  }
}
