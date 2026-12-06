import { stripVTControlCharacters } from "node:util";
import type { HuntApprovalDecision, HuntApprovalRequest, HuntOptions } from "@codant/api/hunt";
import { APPROVAL_CHOICES, DEFAULT_APPROVAL_SELECTION, handleApprovalKey } from "./tui/approval.js";

/** Hunt uses the same visible choices as the TUI; stdout remains an event stream. */
export function createHuntApprovalHandler(): HuntOptions["onApproval"] {
  if (
    !process.stdin.isTTY ||
    !process.stderr.isTTY ||
    typeof process.stdin.setRawMode !== "function"
  )
    return undefined;
  let tail = Promise.resolve();
  return (request, signal) => {
    const result = tail.then(() => (signal.aborted ? ("abort" as const) : prompt(request, signal)));
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

function prompt(request: HuntApprovalRequest, signal: AbortSignal): Promise<HuntApprovalDecision> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stderr;
    const wasRaw = input.isRaw;
    const wasFlowing = input.readableFlowing === true;
    let selection = DEFAULT_APPROVAL_SELECTION;
    let settled = false;
    let visible = false;
    let writing = false;
    let callbackPending = false;
    let awaitingError = false;
    let callbackDone = false;
    let drained = false;
    let returned = false;
    let painted = selection;
    let keys = "";
    let escapeTimer: NodeJS.Timeout | undefined;
    const detachOutput = (): void => {
      output.off("error", onError);
      output.off("close", onClose);
    };
    const finish = (decision: HuntApprovalDecision = "denied", error?: Error): void => {
      if (!callbackPending && !awaitingError) detachOutput();
      if (settled) return;
      settled = true;
      clearTimeout(escapeTimer);
      signal.removeEventListener("abort", aborted);
      input.off("data", onData);
      input.off("end", ended);
      input.off("error", inputError);
      output.off("drain", onDrain);
      try {
        input.setRawMode(wasRaw);
      } catch (restoreError) {
        error ??= restoreError instanceof Error ? restoreError : new Error(String(restoreError));
      }
      try {
        if (wasFlowing) input.resume();
        else input.pause();
      } catch (restoreError) {
        error ??= restoreError instanceof Error ? restoreError : new Error(String(restoreError));
      }
      if (error) reject(error);
      else resolve(decision);
    };
    const onError = (error: Error): void => {
      callbackPending = false;
      awaitingError = false;
      finish("denied", error);
    };
    const onClose = (): void => onError(new Error("Approval display closed"));
    const inputError = (error: Error): void => finish("denied", error);
    const ended = (): void => finish("denied");
    const aborted = (): void => finish("abort");
    const rendered = (): void => {
      if (settled) {
        if (!callbackPending && !awaitingError) detachOutput();
        return;
      }
      if (!returned || !callbackDone || !drained) return;
      writing = false;
      output.off("drain", onDrain);
      visible = painted === selection;
      if (!visible) render();
    };
    const onDrain = (): void => {
      drained = true;
      rendered();
    };
    const safe = (value: string, limit: number): string => {
      const text = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, " ");
      return text.length > limit ? text.slice(0, limit) + "… [truncated]" : text;
    };
    function render(): void {
      if (writing || settled) return;
      writing = true;
      visible = false;
      callbackPending = true;
      callbackDone = false;
      drained = false;
      returned = false;
      painted = selection;
      const frame =
        `\n审批请求 ${safe(request.approvalId, 80)}\n工具: ${safe(request.tool, 80)}\n路径: ${safe(request.path, 240)}\n预览: ${safe(request.preview ?? "", 4096)}\n` +
        APPROVAL_CHOICES.map(
          (choice, index) => `${index === selection ? ">" : " "} ${choice.label}`,
        ).join("\n") +
        "\n↑/↓ 选择，Enter 确认，Esc 拒绝，Ctrl+C 取消围猎\n";
      output.once("drain", onDrain);
      try {
        const accepted = output.write(frame, (error) => {
          callbackPending = false;
          if (error) {
            awaitingError = true;
            finish("denied", error);
          } else {
            callbackDone = true;
            rendered();
          }
        });
        drained ||= accepted;
        returned = true;
        rendered();
      } catch (error) {
        callbackPending = false;
        finish("denied", error instanceof Error ? error : new Error(String(error)));
      }
    }
    function onData(chunk: Buffer | string): void {
      if (settled || chunk.length > 64) return;
      clearTimeout(escapeTimer);
      keys += chunk.toString();
      while (keys.length > 0 && !settled) {
        if (keys === "\u001b" || keys === "\u001b[") {
          escapeTimer = setTimeout(() => {
            keys = "";
            handleApprovalKey("escape", finish);
          }, 500);
          return;
        }
        if (keys.startsWith("\u001b[A") || keys.startsWith("\u001b[B")) {
          selection =
            (selection + (keys[2] === "A" ? -1 : 1) + APPROVAL_CHOICES.length) %
            APPROVAL_CHOICES.length;
          keys = keys.slice(3);
          visible = false;
          render();
          continue;
        }
        const key = keys[0];
        keys = keys.slice(1);
        if (key === "\u0003") {
          process.emit("SIGINT", "SIGINT");
          finish("abort");
        } else if (key === "\u001b") handleApprovalKey("escape", finish);
        else if (key === "\r" || key === "\n")
          handleApprovalKey("return", finish, selection, visible);
      }
    }
    output.once("error", onError);
    output.once("close", onClose);
    input.on("data", onData);
    input.once("end", ended);
    input.once("error", inputError);
    signal.addEventListener("abort", aborted, { once: true });
    try {
      if (signal.aborted) {
        aborted();
        return;
      }
      input.setRawMode(true);
      input.resume();
      render();
    } catch (error) {
      finish("denied", error instanceof Error ? error : new Error(String(error)));
    }
  });
}
