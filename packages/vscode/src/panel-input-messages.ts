import type { SessionInputViewWire } from "@codant/api/session-input-view-protocol";
import type { PanelInputIdentity, PanelMessage } from "./panel-types.js";

function sameInput(left: PanelInputIdentity, right: PanelInputIdentity): boolean {
  if (left.instanceId !== right.instanceId || left.sessionId !== right.sessionId) return false;
  if (left.submissionId !== undefined || right.submissionId !== undefined)
    return left.submissionId !== undefined && left.submissionId === right.submissionId;
  return (
    left.taskId !== undefined &&
    left.turnId !== undefined &&
    left.taskId === right.taskId &&
    left.turnId === right.turnId
  );
}

function beforeTurn(
  messages: PanelMessage[],
  index: number,
  input: PanelInputIdentity,
): PanelMessage[] {
  const anchor = messages.findIndex(
    (message, at) =>
      at !== index &&
      message.origin?.instanceId === input.instanceId &&
      message.origin.sessionId === input.sessionId &&
      message.origin.turnId === input.turnId,
  );
  if (anchor < 0 || index < anchor) return messages;
  const row = messages[index];
  if (row === undefined) return messages;
  const without = messages.filter((_, at) => at !== index);
  return [...without.slice(0, anchor), row, ...without.slice(anchor)];
}

/** Keep the local key and queue status regardless of which representation arrived first. */
export function mergeLocalInput(
  messages: readonly PanelMessage[],
  local: PanelMessage,
): PanelMessage[] {
  const identity = local.input;
  if (identity === undefined) return [...messages, local];
  const index = messages.findIndex(
    (message) => message.input !== undefined && sameInput(message.input, identity),
  );
  if (index < 0) return [...messages, local];
  const previous = messages[index];
  if (previous?.input === undefined) return [...messages, local];
  if (previous.input.local === true) return [...messages];
  const next = messages.map((message, at) =>
    at === index
      ? {
          ...local,
          input: { ...previous.input, ...identity, local: true as const, state: "local" as const },
        }
      : message,
  );
  return beforeTurn(next, index, next[index]?.input ?? identity);
}

export function mergeStartedInput(
  messages: readonly PanelMessage[],
  instanceId: string,
  sessionId: string,
  input: SessionInputViewWire,
  recovered: boolean,
): { messages: PanelMessage[]; conflict: boolean; local: boolean; complete: boolean } {
  const identity: PanelInputIdentity = {
    instanceId,
    sessionId,
    taskId: input.taskId,
    turnId: input.turnId,
    generation: input.generation,
    recordId: input.recordId,
    imageCount: input.imageCount,
    fileCount: input.fileCount,
    ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
    ...(recovered ? { recovered: true } : {}),
    state: input.available ? "loading" : "unavailable",
  };
  const index = messages.findIndex(
    (message) => message.input !== undefined && sameInput(message.input, identity),
  );
  const previous = index < 0 ? undefined : messages[index];
  const original = previous?.input;
  if (
    original !== undefined &&
    ((original.taskId !== undefined && original.taskId !== identity.taskId) ||
      (original.turnId !== undefined && original.turnId !== identity.turnId) ||
      (original.generation !== undefined && original.generation !== identity.generation))
  )
    return { messages: [...messages], conflict: true, local: false, complete: false };
  const local = original?.local === true;
  const complete =
    original !== undefined && original.recordId === input.recordId && original.state === "ready";
  const merged: PanelInputIdentity = {
    ...identity,
    ...(local
      ? { local: true, state: "local" as const }
      : complete
        ? { state: "ready" as const }
        : {}),
  };
  const row: PanelMessage =
    previous === undefined
      ? {
          key: "remote-user:" + input.recordId,
          role: "user",
          text: input.available
            ? "（正在读取其他入口的输入…）"
            : "（原输入正文未确认；请查看会话历史）",
          at: null,
          origin: null,
          streaming: false,
          input: merged,
        }
      : { ...previous, input: merged };
  const next =
    previous === undefined
      ? [...messages, row]
      : messages.map((item, at) => (at === index ? row : item));
  return {
    messages: beforeTurn(next, previous === undefined ? next.length - 1 : index, merged),
    conflict: false,
    local,
    complete,
  };
}

export function finishInputRead(
  messages: readonly PanelMessage[],
  instanceId: string,
  sessionId: string,
  recordId: string,
  text: string | undefined,
  budget = false,
): PanelMessage[] {
  return messages.map((message) => {
    const input = message.input;
    if (
      input?.instanceId !== instanceId ||
      input.sessionId !== sessionId ||
      input.recordId !== recordId ||
      input.local
    )
      return message;
    if (text === undefined && input.state === "ready") return message;
    return {
      ...message,
      text:
        text ??
        (budget
          ? "（正文较长或自动显示额度已满；请查看会话历史）"
          : "（原输入正文未确认；请查看会话历史）"),
      input: { ...input, state: text === undefined ? "unavailable" : "ready" },
    };
  });
}
