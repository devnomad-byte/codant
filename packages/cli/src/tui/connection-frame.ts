import { MAX_FRAME_BYTES } from "@codant/api/framing";
import type { SessionSendV13Params } from "@codant/api/daily-input-protocol";
import { SESSION_INPUT_BYTES } from "@codant/api/session-input-protocol";

/** Only facts established before socket.write; a write error is never this error. */
export class TuiNotSentError extends Error {}

export class TuiRpcError extends Error {
  constructor(
    readonly code: number,
    readonly rawMessage: string,
    readonly data?: unknown,
  ) {
    super(`(${code}): ${rawMessage}`);
    this.name = "TuiRpcError";
  }
}

export function isSessionResumeWorkspaceRejection(error: unknown): boolean {
  return (
    error instanceof TuiRpcError &&
    error.code === -32022 &&
    typeof error.data === "object" &&
    error.data !== null &&
    Object.keys(error.data).length === 1 &&
    Object.hasOwn(error.data, "kind") &&
    "kind" in error.data &&
    error.data.kind === "session-resume-workspace-rejected"
  );
}

export function tuiRequestId(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 0)
    throw new TuiNotSentError("本地请求编号预算已用尽，内容未发送，请重新连接。");
  return `tui-${sequence}`;
}

export function encodeTuiFrame(
  id: string,
  method: string,
  params: Record<string, unknown>,
): string {
  let frame: string;
  try {
    frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
  } catch {
    throw new TuiNotSentError("请求无法编码，内容未发送。");
  }
  if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES)
    throw new TuiNotSentError("请求超过64KiB帧预算，内容未发送，请缩短输入。");
  return frame;
}

/** All actual IDs are guarded safe integers. The longest one bounds a later FIFO send. */
export function assertSkillSubmissionBudget(
  params: SessionSendV13Params,
  fragmentedInput = false,
): void {
  try {
    if ((params.images?.length ?? 0) > 0 || fragmentedInput) {
      if (Buffer.byteLength(JSON.stringify(params), "utf8") > SESSION_INPUT_BYTES)
        throw new TuiNotSentError("提交超过32MiB完整输入预算，内容未发送，草稿及附件保留。");
      return;
    }
    encodeTuiFrame(tuiRequestId(Number.MAX_SAFE_INTEGER), "session/send", params);
  } catch (error) {
    if (error instanceof TuiNotSentError)
      throw new TuiNotSentError(
        "任务提交超过本地完整输入预算，内容未发送，草稿及附件保留。请缩短输入或附件。",
      );
    throw error;
  }
}
