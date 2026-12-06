import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Writable } from "node:stream";

import {
  connectExecClient,
  ExecClientError,
  ExecNotSubmittedError,
  redactExecDiagnostic,
} from "@codant/api/exec";
import type { ExecEvent, ExecResult } from "@codant/api/exec";
import type { ModelCapacityActivity } from "@codant/api/model-capacity-protocol";
import { capacityActivityText } from "./capacity-display.js";
import { ensureDaemon } from "./daemon-spawn.js";
import { observeExecCapacity } from "./exec-capacity.js";
import type { ParsedExecArgs } from "./exec-arguments.js";
import { readExecImages, readExecStdin } from "./exec-input.js";
import { writeExecOutput, writeExecOutputFile } from "./exec-output.js";

type Connection = Awaited<ReturnType<typeof connectExecClient>>;
type Acquired = Awaited<ReturnType<Connection["client"]["run"]>>;

/** Preserve original acquired facts and original close ownership on CLI failure. */
export class ExecCliError extends ExecClientError {
  constructor(
    submissionId: string,
    receipt: ExecResult["receipt"] | undefined,
    cause: unknown,
    acquired: Acquired | undefined,
    readonly exitCode: 1 | 130,
    private readonly connection: Connection | undefined,
  ) {
    super(submissionId, receipt, cause, acquired);
  }

  confirmClose(): Promise<void> {
    if (this.connection === undefined) return Promise.reject(new Error("未取得原exec连接。"));
    return this.connection.close();
  }
}

/** Diagnostics are display projections; original causes stay on ExecCliError. */
export function execErrorText(error: unknown): string {
  if (!(error instanceof Error)) return JSON.stringify("未确认的exec错误");
  const message = (value: Error): string => {
    if (!(value instanceof ExecClientError)) return value.message;
    if (value.receipt === undefined && value.cause instanceof ExecNotSubmittedError)
      return value.cause.message;
    const result = value.acquired?.result;
    if (
      result === undefined ||
      result.status === "unconfirmed" ||
      value.receipt === undefined ||
      result.receipt.submissionId !== value.submissionId ||
      JSON.stringify(value.receipt) !== JSON.stringify(result.receipt)
    )
      return value.message;
    const status = { completed: "已完成", failed: "已失败", interrupted: "已中断" }[result.status];
    const closed = result.physicalClosed ? "已确认关闭" : "关闭未确认";
    const reply =
      result.reply !== null && value.acquired?.reply === undefined ? "完整答复未取得。" : "";
    const diagnostic = result.error === undefined ? "" : `${result.error.slice(0, 512)} `;
    return (
      `后台返回 exec 状态：${status}；原 exec 会话${closed}。${reply}${diagnostic}` +
      `提交ID ${value.submissionId}，任务ID ${result.receipt.taskId}；` +
      "请核对本次结果，勿自动重复提交。"
    );
  };
  const headline = message(error);
  let detail = "";
  if (error instanceof ExecNotSubmittedError || error.cause instanceof ExecNotSubmittedError) {
    // The typed message already supplies the actionable original admission result.
  } else if (
    error.cause instanceof ExecClientError ||
    error.cause instanceof AggregateError ||
    (error instanceof ExecClientError && error.acquired !== undefined && error.cause !== undefined)
  ) {
    // Nested errors may contain unlabelled credentials; keep them on the original owner only.
    detail = "；错误详情未展示。";
  } else if (error.cause instanceof Error) {
    detail = `；原因：${message(error.cause)}`;
  }
  const limit = 16 * 1024;
  const displayed =
    Buffer.byteLength(headline) > limit
      ? "exec错误详情过长，未展示。"
      : Buffer.byteLength(headline) + Buffer.byteLength(detail) > limit
        ? `${headline}；错误详情过长，未展示。`
        : headline + detail;
  const safe = redactExecDiagnostic(displayed).replace(
    /[\p{Cc}\p{Cf}]/gu,
    (value) => `\\u{${(value.codePointAt(0) ?? 0).toString(16)}}`,
  );
  return JSON.stringify(safe.slice(0, 4096));
}

/** The same daemon owns ordinary exec and existing resume --last. */
export async function runExecCli(args: ParsedExecArgs, cwd: string): Promise<number> {
  const submissionId = randomUUID();
  const inputAbort = new AbortController();
  const outputAbort = new AbortController();
  let interrupted = false;
  let outputPhase = false;
  let connection: Connection | undefined;
  let receipt: ExecResult["receipt"] | undefined;
  let acquired: Acquired | undefined;
  let dispatchStarted = false;
  let cancelSent = false;
  let cancelPromise: Promise<void> | undefined;
  let cancelAck: string | undefined;
  let connectionClosed = false;
  let fileSaved = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let closeCapacity: (() => void) | undefined;
  let lastCapacityHint: string | undefined;
  let progressClosed = false;
  let progressStdoutFailed = false;
  const failures: unknown[] = [];
  const record = (error: unknown): void => {
    if (!failures.includes(error)) failures.push(error);
  };
  const cause = (): unknown =>
    failures.length === 1
      ? failures[0]
      : new AggregateError(failures, "exec发生多个错误。", { cause: failures[0] });

  // One bounded display queue, not one pending promise per incoming event.
  const notices: {
    stream: Writable;
    text: string;
    bytes: number;
    droppable: boolean;
    advisory: boolean;
    keepOnActivity: boolean;
    batchable: boolean;
  }[] = [];
  // Explicit progress has one independent waiting slot; the pump owns at most
  // one further frame already being written. Neither uses the business budget.
  let pendingProgress: { stream: Writable; text: string; capacityKey?: string } | undefined;
  let displayCount = 0;
  let displayBytes = 0;
  let dropped = 0;
  let receiptAttempted = false;
  let receiptQueued = false;
  let batchCreditCount = 0;
  let batchCreditBytes = 0;
  let displayFailed = false;
  let pumping = false;
  let pump: Promise<void> | undefined;
  const startPump = (): void => {
    if (pumping) return;
    pumping = true;
    pump = (async () => {
      try {
        while (notices.length > 0 || pendingProgress !== undefined) {
          const item = notices.shift();
          if (item === undefined) {
            const progress = pendingProgress;
            pendingProgress = undefined;
            if (progress !== undefined) {
              try {
                await writeExecOutput(progress.stream, progress.text);
              } catch (error) {
                if (args.json) progressStdoutFailed = true;
                throw error;
              }
            }
            continue;
          }
          // Only adjacent model-delta JSONL frames share a write. Each original
          // frame remains charged until that write settles, including failures.
          const batch = [item];
          let batchBytes = item.bytes;
          if (item.batchable && item.bytes <= 8 * 1024) {
            while (batch.length < 16) {
              const next = notices[0];
              if (
                next === undefined ||
                !next.batchable ||
                next.stream !== item.stream ||
                batchBytes + next.bytes > 8 * 1024
              )
                break;
              notices.shift();
              batch.push(next);
              batchBytes += next.bytes;
            }
          }
          batchCreditCount = batch.length - 1;
          batchCreditBytes = batchBytes - item.bytes;
          try {
            try {
              await writeExecOutput(
                item.stream,
                batch.length === 1 ? item.text : batch.map((entry) => entry.text).join(""),
              );
            } catch (error) {
              if (!item.advisory) throw error;
              // An optional terminal hint cannot turn a completed JSON run into a failure.
            }
          } finally {
            // Logical settlement revokes this batch's credit; physical output
            // ownership remains with writeExecOutput if its callback is late.
            batchCreditCount = 0;
            batchCreditBytes = 0;
            displayCount -= batch.length;
            displayBytes -= batchBytes;
          }
        }
      } catch (error) {
        displayFailed = true;
        dropped += notices.filter((item) => !item.advisory).length;
        notices.length = 0;
        pendingProgress = undefined;
        displayCount = 0;
        displayBytes = 0;
        record(error);
      } finally {
        pumping = false;
      }
    })();
  };
  const enqueue = (
    stream: Writable,
    text: string,
    critical = false,
    droppable = false,
    advisory = false,
    keepOnActivity = false,
    kind: "ordinary" | "business" | "delta" = "ordinary",
  ): boolean => {
    const bytes = Buffer.byteLength(text, "utf8");
    if (displayFailed) {
      if (!advisory) dropped += 1;
      return false;
    }
    const useBatchCredit =
      kind === "business" && !critical && !droppable && !advisory && receiptQueued;
    const countLimit = 127 + (useBatchCredit ? batchCreditCount : 0);
    const byteLimit = 56 * 1024 + (useBatchCredit ? batchCreditBytes : 0);
    const full = (count = displayCount, queued = notices.length, used = displayBytes): boolean =>
      count >= countLimit || used + bytes > byteLimit || queued >= countLimit;
    if (!critical && !droppable && full() && bytes <= 56 * 1024) {
      // Preserve the oldest visible prefix. Never evict the in-flight write or receipt.
      const candidates: number[] = [];
      let releasedBytes = 0;
      for (let index = notices.length - 1; index >= 0; index -= 1) {
        const item = notices[index];
        if (item === undefined || !item.droppable) continue;
        candidates.push(index);
        releasedBytes += item.bytes;
        if (
          !full(
            displayCount - candidates.length,
            notices.length - candidates.length,
            displayBytes - releasedBytes,
          )
        )
          break;
      }
      // If the new event still cannot fit, keep the existing queued deltas intact.
      if (
        !full(
          displayCount - candidates.length,
          notices.length - candidates.length,
          displayBytes - releasedBytes,
        )
      ) {
        for (const index of candidates) {
          const [item] = notices.splice(index, 1);
          if (item === undefined) throw new Error("exec待发事件归属未确认。");
          displayCount -= 1;
          displayBytes -= item.bytes;
          if (!item.advisory) dropped += 1;
        }
      }
    }
    if (!critical && (bytes > 56 * 1024 || full())) {
      if (!advisory) dropped += 1;
      return false;
    }
    if (critical && (bytes > 8 * 1024 || displayCount >= 128 || notices.length >= 128)) {
      throw new Error("exec受理回执展示超过保留预算。");
    }
    displayCount += 1;
    displayBytes += bytes;
    notices.push({
      stream,
      text,
      bytes,
      droppable,
      advisory,
      keepOnActivity,
      batchable:
        kind === "delta" && args.json && stream === process.stdout && droppable && !advisory,
    });
    startPump();
    return true;
  };
  const discardAdvisories = (): boolean => {
    let removed = false;
    if (pendingProgress !== undefined) {
      if (pendingProgress.capacityKey === lastCapacityHint) lastCapacityHint = undefined;
      pendingProgress = undefined;
      removed = true;
    }
    for (let index = notices.length - 1; index >= 0; index -= 1) {
      const item = notices[index];
      if (item === undefined || !item.advisory || item.keepOnActivity) continue;
      removed = true;
      notices.splice(index, 1);
      displayCount -= 1;
      displayBytes -= item.bytes;
    }
    return removed;
  };
  const enqueueProgress = (text: string, capacityKey?: string): boolean => {
    if (progressClosed || displayFailed || Buffer.byteLength(text, "utf8") > 8 * 1024) return false;
    if (
      pendingProgress?.capacityKey !== undefined &&
      pendingProgress.capacityKey === lastCapacityHint
    )
      lastCapacityHint = undefined;
    pendingProgress = {
      stream: args.json ? process.stdout : process.stderr,
      text,
      ...(capacityKey === undefined ? {} : { capacityKey }),
    };
    startPump();
    return true;
  };
  const wantsProgress = (): boolean =>
    args.progress === true ? !progressClosed : !args.json && process.stderr.isTTY === true;
  const progressFrame = (
    kind: "waiting" | "model/capacity",
    observedAt: number,
    notice: string,
  ): string =>
    JSON.stringify({
      ...(args.json ? { type: "exec/progress", submissionId } : {}),
      progress: kind,
      observedAt,
      notice,
      ...(args.json && receipt !== undefined
        ? { sessionId: receipt.sessionId, taskId: receipt.taskId }
        : {}),
    }) + "\n";
  const clearQuietTimer = (): void => {
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = undefined;
  };
  const armQuietTimer = (): void => {
    clearQuietTimer();
    if (!wantsProgress() || interrupted || acquired !== undefined || !dispatchStarted) return;
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      if (interrupted || acquired !== undefined) return;
      const observedAt = Date.now();
      const text = progressFrame(
        "waiting",
        Math.floor(observedAt / 1000),
        (receipt === undefined
          ? "正在等待受理回执，结果尚未确认；请勿重复提交。"
          : "已受理，暂未收到新的过程更新；等待原因未确认，请勿重复提交。") +
          `（观察于 ${new Date(observedAt).toISOString()}，状态可能已变化）`,
      );
      if (args.progress === true) enqueueProgress(text);
      else enqueue(process.stderr, text, false, true, true);
    }, 15000);
  };
  const onCapacity = (activity: ModelCapacityActivity | undefined, observedAt: number): void => {
    if (!wantsProgress() || interrupted || acquired !== undefined || receipt === undefined) return;
    if (activity === undefined) {
      discardAdvisories();
      lastCapacityHint = undefined;
      return;
    }
    const text = capacityActivityText(activity);
    if (text === undefined) return;
    const key = JSON.stringify(activity);
    if (key === lastCapacityHint) return;
    discardAdvisories();
    const observation = new Date(observedAt * 1000);
    const observedText = Number.isFinite(observation.getTime())
      ? observation.toISOString()
      : "时间未知";
    const frame = progressFrame(
      "model/capacity",
      observedAt,
      text +
        (activity.phase === "cooling" ? "；时间为估计，到点后仍可能等待" : "") +
        `（观察于 ${observedText}，状态可能已变化）`,
    );
    if (args.progress === true) lastCapacityHint = enqueueProgress(frame, key) ? key : undefined;
    else {
      lastCapacityHint = key;
      enqueue(process.stderr, frame, false, true, true);
    }
    armQuietTimer();
  };
  const onEvent = (event: ExecEvent): void => {
    if (discardAdvisories() || args.progress === true) lastCapacityHint = undefined;
    armQuietTimer();
    const legacySearchFailure =
      event.event.type === "search/completed" &&
      event.event.searchStatus === "failed" &&
      connection?.client.supportsSearchStatusEvents !== true;
    if (args.json) {
      const isDelta =
        event.event.type === "model/text-delta" || event.event.type === "model/reasoning-delta";
      enqueue(
        process.stdout,
        JSON.stringify({ type: "exec/event", ...event }) + "\n",
        false,
        isDelta,
        false,
        false,
        isDelta ? "delta" : "business",
      );
      if (legacySearchFailure)
        enqueue(
          process.stderr,
          JSON.stringify({
            progress: "search/status",
            submissionId: event.submissionId,
            turnId: event.event.turnId,
            seq: event.event.seq,
            notice: "旧版后台：搜索失败或状态未确认，请核对原任务。",
          }) + "\n",
          false,
          true,
          true,
          true,
        );
    } else if (
      event.event.type !== "model/text-delta" &&
      event.event.type !== "model/reasoning-delta"
    ) {
      enqueue(
        process.stderr,
        JSON.stringify({
          progress: event.event.type,
          ...(event.event.tool === undefined ? {} : { tool: event.event.tool.slice(0, 1024) }),
          ...(event.event.summary === undefined
            ? {}
            : { summary: event.event.summary.slice(0, 1024) }),
          ...(event.event.type === "search/completed"
            ? {
                notice: legacySearchFailure
                  ? "旧版后台：搜索失败或状态未确认"
                  : event.event.searchStatus === "ok"
                    ? "搜索完成"
                    : event.event.searchStatus === "failed"
                      ? "搜索失败"
                      : "搜索状态未确认；请勿自动重试",
              }
            : {}),
        }) + "\n",
      );
    }
  };
  const requestCancel = (): void => {
    if (
      connection === undefined ||
      receipt === undefined ||
      cancelSent ||
      acquired?.result.physicalClosed === true
    )
      return;
    cancelSent = true;
    cancelPromise = connection.client.cancel(submissionId, "CLI SIGINT").then((ack) => {
      cancelAck = ack.status;
      if (!ack.ok || ack.status === "unconfirmed")
        record(new Error("原exec取消未确认；请按原提交ID查询。"));
    }, record);
  };
  const onInterrupt = (): void => {
    interrupted = true;
    if (args.progress === true) progressClosed = true;
    clearQuietTimer();
    discardAdvisories();
    closeCapacity?.();
    if (!inputAbort.signal.aborted) inputAbort.abort(new Error("CLI SIGINT"));
    if (outputPhase && !outputAbort.signal.aborted) outputAbort.abort(new Error("CLI输出中断"));
    requestCancel();
  };
  let throwing = false;
  let primary: unknown;
  try {
    process.on("SIGINT", onInterrupt);
    try {
      const stdin = await readExecStdin(process.stdin, args.stdin, inputAbort.signal);
      const text =
        args.prompt === undefined
          ? (stdin ?? "")
          : stdin === undefined || stdin.length === 0
            ? args.prompt
            : args.prompt + "\n\n" + stdin;
      if (text.length > 1024 * 1024 || Buffer.byteLength(text, "utf8") > 1024 * 1024) {
        throw new Error("codant exec：合并提示词超过1MiB UTF-8预算。");
      }
      for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i);
        if (unit >= 0xd800 && unit <= 0xdbff) {
          const next = text.charCodeAt(++i);
          if (!(next >= 0xdc00 && next <= 0xdfff))
            throw new Error("codant exec：提示词包含无效Unicode。");
        } else if (unit >= 0xdc00 && unit <= 0xdfff)
          throw new Error("codant exec：提示词包含无效Unicode。");
      }
      const images = await readExecImages(args.images, cwd, inputAbort.signal);
      if (text.trim().length === 0 && images.length === 0)
        throw new Error("codant exec：需要提示词、stdin或合法图片。");
      inputAbort.signal.throwIfAborted();
      let startupNotice: string | undefined;
      const daemon = await ensureDaemon({
        signal: inputAbort.signal,
        onStartupNotice: (notice) => {
          startupNotice = notice;
        },
      });
      inputAbort.signal.throwIfAborted();
      if (daemon === "failed")
        throw new Error(startupNotice ?? "后台启动尚未确认，请运行 codant ping 查看状态。");
      connection = await connectExecClient({
        signal: inputAbort.signal,
        onApproval: (notice) => {
          enqueue(
            process.stderr,
            JSON.stringify({
              approval: "denial_requested",
              tool: notice.tool.slice(0, 1024),
              path: notice.path.slice(0, 1024),
              notice: "非交互exec不自动授权；原协议负责确认拒绝，提示不代表操作完成。",
            }) + "\n",
            false,
            false,
            false,
            false,
            "business",
          );
        },
      });
      inputAbort.signal.throwIfAborted();
      dispatchStarted = true;
      armQuietTimer();
      acquired = await connection.client.run(
        {
          submissionId,
          cwd,
          text,
          mode: args.mode,
          ...(args.model === undefined ? {} : { modelAlias: args.model }),
          ephemeral: args.ephemeral,
          resumeLast: args.command === "resume",
          skipGitRepoCheck: args.skipGitRepoCheck,
          ...(images.length === 0 ? {} : { images: [...images] }),
          ...(args.checkIds === undefined ? {} : { checkIds: [...args.checkIds] }),
        },
        {
          onAccepted: (accepted) => {
            if (args.progress === true) {
              discardAdvisories();
              lastCapacityHint = undefined;
            }
            receipt = accepted;
            if (interrupted) requestCancel();
            if (!receiptAttempted) {
              receiptAttempted = true;
              receiptQueued = enqueue(
                args.json ? process.stdout : process.stderr,
                JSON.stringify({ type: "exec/receipt", receipt: accepted }) + "\n",
                true,
              );
              armQuietTimer();
              if (wantsProgress() && !interrupted && connection?.instanceId !== undefined)
                closeCapacity = observeExecCapacity(connection.instanceId, accepted, onCapacity);
            }
          },
          onEvent,
        },
      );
      receipt = acquired.result.receipt;
    } catch (error) {
      record(error);
      if (error instanceof ExecNotSubmittedError) dispatchStarted = false;
      if (error instanceof ExecClientError) {
        receipt = error.receipt ?? receipt;
        acquired = error.acquired;
      }
    } finally {
      if (args.progress === true) progressClosed = true;
      clearQuietTimer();
      discardAdvisories();
      closeCapacity?.();
      if (interrupted) requestCancel();
      if (cancelPromise !== undefined) await cancelPromise;
      if (connection !== undefined) {
        try {
          await connection.close();
          connectionClosed = true;
        } catch (error) {
          record(error);
        }
      }
      if (cancelPromise !== undefined) await cancelPromise;
    }
    // All original notification writes settle before the authoritative final.
    while (pumping || notices.length > 0 || pendingProgress !== undefined) {
      if (!pumping && (notices.length > 0 || pendingProgress !== undefined)) startPump();
      await pump;
    }
    outputPhase = true;
    if (args.outputFile !== undefined) {
      if (acquired?.reply === undefined) record(new Error("没有已取得的完整答复可保存到-o路径。"));
      else {
        try {
          await writeExecOutputFile(
            resolve(cwd, args.outputFile),
            acquired.reply,
            outputAbort.signal,
          );
          fileSaved = true;
        } catch (error) {
          record(error);
        }
      }
    }
    const result = acquired?.result;
    const succeeded =
      result?.status === "completed" &&
      result.answerCompleted &&
      result.physicalClosed &&
      result.taskValidation !== "unverified" &&
      (result.reply === null || acquired?.reply !== undefined);
    if (result?.error !== undefined) record(new Error(result.error));
    if (result !== undefined && !succeeded) {
      record(
        new Error(
          `exec状态${result.status}；答复完成${result.answerCompleted}，验收${result.taskValidation}，物理关闭${result.physicalClosed}。`,
        ),
      );
    }
    let exitCode: 0 | 1 | 130 = interrupted ? 130 : succeeded && failures.length === 0 ? 0 : 1;
    if (args.json && !progressStdoutFailed) {
      // This frame cannot claim that its own future write callback has succeeded.
      const errorDisplay = failures.map(execErrorText);
      const final =
        JSON.stringify({
          type: "exec/result",
          submissionId,
          receipt: receipt ?? null,
          result: result ?? null,
          reply: acquired?.reply ?? null,
          outcome:
            result === undefined ? (dispatchStarted ? "unknown" : "not_submitted") : "result",
          replyIncluded: acquired?.reply !== undefined,
          connectionClosed,
          fileRequested: args.outputFile !== undefined,
          fileSaved,
          cancelRequested: cancelSent,
          cancelAcknowledgment: cancelAck ?? null,
          displayDropped: dropped,
          exitCode,
          errors: errorDisplay.slice(0, 8).map((text) => text.slice(0, 256)),
          errorCount: failures.length,
          errorsDisplayTruncated:
            errorDisplay.length > 8 || errorDisplay.some((text) => text.length > 256),
        }) + "\n";
      try {
        await writeExecOutput(process.stdout, final, outputAbort.signal);
      } catch (error) {
        record(error);
        exitCode = interrupted ? 130 : 1;
      }
    } else if (!args.json && acquired?.reply !== undefined) {
      try {
        await writeExecOutput(process.stdout, acquired.reply, outputAbort.signal);
      } catch (error) {
        record(error);
        exitCode = interrupted ? 130 : 1;
      }
    }
    if (!args.json) {
      try {
        await writeExecOutput(
          process.stderr,
          JSON.stringify({
            exec: result?.status ?? (dispatchStarted ? "unknown" : "not_submitted"),
            submissionId,
            taskId: receipt?.taskId ?? null,
            answerCompleted: result?.answerCompleted ?? null,
            taskValidation: result?.taskValidation ?? null,
            physicalClosed: result?.physicalClosed ?? null,
            connectionClosed,
            fileRequested: args.outputFile !== undefined,
            fileSaved,
            displayDropped: dropped,
            exitCode,
          }) + "\n",
          outputAbort.signal,
        );
      } catch (error) {
        record(error);
        exitCode = interrupted ? 130 : 1;
      }
    }
    if (failures.length > 0) {
      throw new ExecCliError(
        submissionId,
        receipt,
        cause(),
        acquired,
        interrupted ? 130 : 1,
        connection,
      );
    }
    return exitCode;
  } catch (error) {
    throwing = true;
    primary = error;
    throw error;
  } finally {
    try {
      process.removeListener("SIGINT", onInterrupt);
    } catch (cleanup) {
      throw new ExecCliError(
        submissionId,
        receipt,
        new AggregateError(throwing ? [primary, cleanup] : [cleanup], "exec SIGINT监听收束失败。", {
          cause: primary,
        }),
        acquired,
        interrupted ? 130 : 1,
        connection,
      );
    }
  }
}

/** Existing exported resume entry uses the same API path and fresh submission. */
export function runExecResumeCli(args: ParsedExecArgs, cwd: string): Promise<number> {
  return runExecCli({ ...args, command: "resume" }, cwd);
}
