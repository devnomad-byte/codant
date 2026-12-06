import type { Message } from "./view.js";
import type { TuiDaemonEvent, UserInputIdentity } from "./daemon-types.js";

/** 当前会话完整显示记录；渲染视口限制不删除源消息。 */
export function appendMessage(
  previous: readonly Message[],
  text: string,
  kind?: "user" | "assistant" | "tool",
  extra?: {
    readonly hookConfiguration?: true;
    readonly streaming?: boolean;
    readonly outputUnconfirmed?: true;
    readonly toolState?: "running" | "done" | "error" | "interrupted";
    readonly toolAntId?: string;
    readonly turnId?: string;
    readonly turnClosed?: boolean;
    readonly planKey?: string;
    readonly inputOperationId?: string;
    readonly userInputOperationId?: string;
    readonly userInputIdentity?: UserInputIdentity;
    readonly userInputLocal?: true;
  },
): Message[] {
  const next = [
    ...previous,
    {
      id: previous.reduce((maximum, message) => Math.max(maximum, message.id), 0) + 1,
      text,
      copySource: {
        text,
        completeness:
          kind === "user"
            ? ("complete" as const)
            : kind === "assistant"
              ? ("fragment" as const)
              : ("summary" as const),
      },
      at: new Date(),
      ...(kind ? { kind } : {}),
      ...(extra?.hookConfiguration === true ? { hookConfiguration: true as const } : {}),
      ...(extra !== undefined && extra.streaming !== undefined
        ? { streaming: extra.streaming }
        : {}),
      ...(extra?.outputUnconfirmed === true ? { outputUnconfirmed: true as const } : {}),
      ...(extra !== undefined && extra.toolState !== undefined
        ? { toolState: extra.toolState }
        : {}),
      ...(extra?.toolAntId === undefined ? {} : { toolAntId: extra.toolAntId }),
      ...(extra !== undefined && extra.turnId !== undefined ? { turnId: extra.turnId } : {}),
      ...(extra?.turnClosed !== undefined ? { turnClosed: extra.turnClosed } : {}),
      ...(extra?.planKey !== undefined ? { planKey: extra.planKey } : {}),
      ...(extra?.inputOperationId !== undefined
        ? { inputOperationId: extra.inputOperationId }
        : {}),
      ...(extra?.userInputOperationId !== undefined
        ? { userInputOperationId: extra.userInputOperationId }
        : {}),
      ...(extra?.userInputIdentity !== undefined
        ? { userInputIdentity: extra.userInputIdentity }
        : {}),
      ...(extra?.userInputLocal === true ? { userInputLocal: true as const } : {}),
    },
  ];
  return next;
}

/**
 * DDD09 §5.3 事件投影（纯函数，可测）：assistant-delta 只更新流式尾块，
 * assistant-final 权威替换（丢 delta 不截断终态，U04/U05）；工具行 start→end 原行改写。
 */
export function applyTuiEvent(
  prev: readonly Message[],
  event: TuiDaemonEvent,
  ascii = false,
): Message[] {
  const next = projectTuiEvent(prev, event, ascii);
  if (event.kind === "user-input-start" || event.kind === "user-input-content") return next;
  const originals = new Map(prev.map((message) => [message.id, message]));
  const finalId =
    event.kind === "assistant-final"
      ? next.findLast(
          (message) =>
            message.kind === "assistant" &&
            message.turnId === event.turnId &&
            message !== originals.get(message.id),
        )?.id
      : undefined;
  return next.map((message) => {
    if (message.id === finalId && event.kind === "assistant-final")
      return { ...message, copySource: { text: event.text, completeness: "complete" } };
    if (message.text === originals.get(message.id)?.text) return message;
    return {
      ...message,
      copySource: {
        text: message.text,
        completeness:
          message.kind === "assistant"
            ? "fragment"
            : message.kind === "user"
              ? "complete"
              : "summary",
      },
    };
  });
}

function projectTuiEvent(
  prev: readonly Message[],
  event: TuiDaemonEvent,
  ascii: boolean,
): Message[] {
  if (event.kind === "user-input-start") {
    const identity = event.identity;
    const match = prev.findIndex((message) => {
      const original = message.userInputIdentity;
      if (original?.instanceId !== identity.instanceId || original.sessionId !== identity.sessionId)
        return false;
      return identity.submissionId !== undefined
        ? original.submissionId === identity.submissionId
        : original.submissionId === undefined &&
            original.taskId === identity.taskId &&
            original.turnId === identity.turnId;
    });
    if (match >= 0) {
      const row = prev[match];
      if (row === undefined) return [...prev];
      const original = row.userInputIdentity;
      if (
        (original?.taskId !== undefined && original.taskId !== identity.taskId) ||
        (original?.turnId !== undefined && original.turnId !== identity.turnId) ||
        (original?.generation !== undefined && original.generation !== identity.generation)
      )
        return appendMessage(prev, "原输入身份冲突，未合并；请查看原会话历史。");
      const updated = prev.map((message, index) =>
        index === match ? { ...message, userInputIdentity: identity } : message,
      );
      const anchor = updated.findIndex(
        (message, index) => index !== match && message.turnId === identity.turnId,
      );
      if (anchor < 0 || match < anchor) return updated;
      const repositioned = updated[match];
      if (repositioned === undefined) return updated;
      const without = updated.filter((_, index) => index !== match);
      return [...without.slice(0, anchor), repositioned, ...without.slice(anchor)];
    }
    const withRow = appendMessage(prev, "（正在读取其他客户端的输入…）", "user", {
      userInputIdentity: identity,
    });
    const row = withRow.at(-1);
    if (row === undefined) return [...prev];
    const pending: Message = {
      ...row,
      ...(event.recovered ? { userInputRecovered: true as const } : {}),
      copySource: { text: "", completeness: "preview" },
    };
    const at = prev.findIndex((message) => message.turnId === identity.turnId);
    return at < 0 ? [...prev, pending] : [...prev.slice(0, at), pending, ...prev.slice(at)];
  }
  if (event.kind === "user-input-content") {
    return prev.map((message) => {
      if (message.userInputIdentity?.recordId !== event.recordId || message.userInputLocal)
        return message;
      if (event.text === undefined && message.copySource?.completeness === "complete")
        return message;
      const { imageCount = 0, fileCount = 0 } = message.userInputIdentity;
      const attachments = [
        ...(imageCount > 0 ? [`图片 ${imageCount}`] : []),
        ...(fileCount > 0 ? [`文件 ${fileCount}`] : []),
      ];
      const suffix =
        attachments.length > 0 ? `\n（含${attachments.join("、")}；附件内容未在此展示）` : "";
      return event.text === undefined
        ? {
            ...message,
            text:
              (event.reason === "budget"
                ? "（正文较长或自动展示额度已满；结束后可查看会话历史）"
                : "（原输入正文未确认；请查看会话历史）") + suffix,
            copySource: { text: "", completeness: "preview" },
          }
        : {
            ...message,
            text: message.userInputRecovered
              ? `（恢复的实时输入；可能已在历史预览中，顺序未确认）\n${event.text}${suffix}`
              : event.text + suffix,
            copySource: { text: event.text, completeness: "complete" },
          };
    });
  }
  if (event.kind === "input-notice-clear")
    return prev.filter((message) => message.inputOperationId !== event.operationId);
  if (event.kind === "input-notice") {
    const text = ascii ? (event.asciiText ?? event.text) : event.text;
    const exists = prev.some((message) => message.inputOperationId === event.operationId);
    return exists
      ? prev.map((message) =>
          message.inputOperationId === event.operationId ? { ...message, text } : message,
        )
      : appendMessage(prev, text, undefined, { inputOperationId: event.operationId });
  }
  if (event.kind === "plan-clear") return prev.filter((message) => message.planKey !== event.key);
  if (event.kind === "plan-update") {
    const exists = prev.some((message) => message.planKey === event.key);
    return exists
      ? prev.map((message) =>
          message.planKey === event.key ? { ...message, text: event.text } : message,
        )
      : appendMessage(prev, event.text, undefined, { planKey: event.key });
  }
  if (event.kind === "assistant-step-start") {
    return prev.map((message) =>
      message.kind === "assistant" && message.turnId === event.turnId && message.streaming
        ? { ...message, streaming: false }
        : message,
    );
  }
  if (event.kind === "turn-failed" || event.kind === "turn-interrupted") {
    const interrupted = event.kind === "turn-interrupted";
    const closed = prev.map((message) =>
      (
        event.turnId !== undefined
          ? message.turnId === event.turnId
          : message.streaming || message.toolState === "running"
      )
        ? {
            ...message,
            streaming: false,
            turnClosed: true,
            ...(message.toolState === "running"
              ? {
                  toolState: interrupted ? ("interrupted" as const) : ("error" as const),
                  text: interrupted
                    ? message.text + (ascii ? " | Interrupted" : " · 已中断")
                    : message.text,
                }
              : {}),
          }
        : message,
    );
    return appendMessage(
      closed,
      interrupted
        ? ascii
          ? "Turn interrupted. You can continue the conversation."
          : "── 轮次已中断（可继续对话）──"
        : ascii
          ? `Turn failed: ${event.text}`
          : `轮次失败：${event.text}`,
      undefined,
      event.turnId === undefined ? undefined : { turnId: event.turnId },
    );
  }
  if (event.kind === "assistant-delta") {
    if (prev.some((message) => message.turnId === event.turnId && message.turnClosed))
      return [...prev];
    // 按 turnId 从尾部定位流式块：第二问在上一轮流式未收尾时到达也不会错杀（拼接修复）。
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      const candidate = prev[i];
      if (
        candidate !== undefined &&
        candidate.kind === "assistant" &&
        candidate.streaming === true &&
        !candidate.searchSealed &&
        candidate.turnId === event.turnId
      ) {
        return [
          ...prev.slice(0, i),
          { ...candidate, text: candidate.text + event.text },
          ...prev.slice(i + 1),
        ];
      }
    }
    return appendMessage(prev, event.text, "assistant", { streaming: true, turnId: event.turnId });
  }
  if (event.kind === "assistant-final" || event.kind === "assistant-output-unavailable") {
    const unavailable = event.kind === "assistant-output-unavailable";
    const settled = prev.map((message) => {
      if (message.turnId !== event.turnId) return message;
      if (message.kind === "assistant") {
        if (unavailable && message.streaming)
          return {
            ...message,
            streaming: false,
            turnClosed: true,
            outputUnconfirmed: true as const,
          };
        if (!unavailable && message.outputUnconfirmed) {
          const restored = { ...message, streaming: true };
          delete restored.outputUnconfirmed;
          return restored;
        }
      }
      if (message.toolState !== "running") return message;
      const line = { ...message, text: message.text + unconfirmedToolResult(ascii) };
      delete line.toolState;
      return line;
    });
    if (unavailable)
      return appendMessage(
        settled,
        ascii
          ? "Turn completed. The full reply was not delivered. Check session history for the original."
          : "本轮已完成，完整回复未交付。请在会话历史中查看原文。",
        undefined,
        { turnId: event.turnId, turnClosed: true, outputUnconfirmed: true },
      );
    const notice = settled.find(
      (message) =>
        message.kind === undefined && message.turnId === event.turnId && message.outputUnconfirmed,
    );
    const clearNotice = (messages: Message[]): Message[] =>
      notice === undefined ? messages : messages.filter((message) => message !== notice);
    const placeFinal = (messages: Message[], text: string): Message[] => {
      if (notice === undefined)
        return appendMessage(messages, text, "assistant", {
          turnId: event.turnId,
          turnClosed: true,
        });
      const final = { ...notice, text, kind: "assistant" as const };
      delete final.outputUnconfirmed;
      return messages.map((message) => (message === notice ? final : message));
    };
    const drafts = settled.filter(
      (message) =>
        message.kind === "assistant" && message.streaming && message.turnId === event.turnId,
    );
    if (drafts.some((message) => message.searchSealed)) {
      const draftSet = new Set(drafts);
      const prefix = drafts
        .filter((message) => message.searchSealed)
        .map((message) => message.text)
        .join("");
      // A revised final cannot be assigned to old search fragments by guessing offsets.
      if (!event.text.startsWith(prefix)) {
        const replaced = settled.filter((message) => !draftSet.has(message));
        return placeFinal(replaced, event.text);
      }
      const closed = settled.map((message) =>
        draftSet.has(message) ? { ...message, streaming: false, turnClosed: true } : message,
      );
      const tail = drafts.findLast((message) => !message.searchSealed);
      const remaining = event.text.slice(prefix.length);
      if (tail !== undefined) {
        return clearNotice(
          closed.map((message) =>
            message.id === tail.id ? { ...message, text: remaining } : message,
          ),
        );
      }
      return remaining.length > 0 ? placeFinal(closed, remaining) : clearNotice(closed);
    }
    for (let i = settled.length - 1; i >= 0; i -= 1) {
      const candidate = settled[i];
      if (
        candidate !== undefined &&
        candidate.kind === "assistant" &&
        candidate.streaming === true &&
        candidate.turnId === event.turnId
      ) {
        return clearNotice([
          ...settled.slice(0, i),
          { ...candidate, text: event.text, streaming: false, turnClosed: true },
          ...settled.slice(i + 1),
        ]);
      }
    }
    return placeFinal(settled, event.text);
  }
  if (event.kind === "tool-start") {
    const heading = toolHeading(event.tool, ascii, event.antLabel);
    const label = event.summary === undefined ? heading : `${heading} ${event.summary}`;
    const sealed = prev.map((message) =>
      message.turnId === event.turnId && message.streaming
        ? { ...message, streaming: false }
        : message,
    );
    return appendMessage(sealed, label, "tool", {
      toolState: "running",
      turnId: event.turnId,
      ...(event.antId === undefined ? {} : { toolAntId: event.antId }),
    });
  }
  /* No public call ID: retain search facts independently, in received order. */
  if (event.kind === "search-start" || event.kind === "search-complete") {
    const sealed = prev.map((message) =>
      message.kind === "assistant" && message.turnId === event.turnId && message.streaming
        ? { ...message, searchSealed: true }
        : message,
    );
    if (event.kind === "search-start") {
      return appendMessage(sealed, `${searchRowText(event.query)} · 已发起`, "tool", {
        turnId: event.turnId,
      });
    }
    const suffix =
      event.searchStatus === undefined
        ? ` · 状态未确认${event.error !== undefined ? `（${event.error}）` : ""}`
        : event.searchStatus === "failed"
          ? ` · 失败${event.error !== undefined ? `（${event.error}）` : ""}`
          : event.resultCount !== undefined
            ? ` · ${event.resultCount} 条结果`
            : " · 完成（结果数量未知）";
    return appendMessage(sealed, searchRowText(event.query) + suffix, "tool", {
      ...(event.searchStatus === undefined
        ? {}
        : { toolState: event.searchStatus === "failed" ? ("error" as const) : ("done" as const) }),
      turnId: event.turnId,
    });
  }
  /** DDD17 §6.3：压缩完成事件行（dim 分隔样式——kind 缺省=系统 · 行）。 */
  if (event.kind === "compact-done") {
    const before = event.beforeMessages ?? "?";
    const kept = event.keptMessages ?? "?";
    const seconds =
      event.durationMs !== undefined ? ` · ${(event.durationMs / 1000).toFixed(1)}s` : "";
    return appendMessage(prev, `── 上下文已压缩 ${before}→${kept} 条${seconds} ──`);
  }
  if (event.kind !== "tool-end") return [...prev];
  // tool-end：改写最后一个同名运行中工具行（preview ≤3 行由服务端保证）。
  const headings = [toolHeading(event.tool, ascii)];
  if (event.antLabel !== undefined) headings.push(toolHeading(event.tool, ascii, event.antLabel));
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    const candidate = prev[i];
    if (
      candidate !== undefined &&
      candidate.kind === "tool" &&
      candidate.turnId === event.turnId &&
      candidate.toolAntId === event.antId &&
      candidate.toolState === "running" &&
      headings.some(
        (heading) => candidate.text === heading || candidate.text.startsWith(heading + " "),
      )
    ) {
      const updated: Message = {
        ...candidate,
        toolState: event.isError === true ? "error" : "done",
        ...(event.preview !== undefined
          ? {
              text: `${candidate.text}
${event.preview}`,
            }
          : {}),
      };
      return [...prev.slice(0, i), updated, ...prev.slice(i + 1)];
    }
  }
  // A newly attached client can receive the result without having seen the start.
  const tool = event.tool || (ascii ? "Unknown tool" : "未知工具");
  const heading = toolHeading(tool, ascii, event.antLabel);
  const status = event.isError === undefined ? unconfirmedToolResult(ascii) : "";
  const preview = event.preview === undefined ? "" : `\n${event.preview}`;
  return appendMessage(prev, heading + status + preview, "tool", {
    turnId: event.turnId,
    ...(event.isError === undefined ? {} : { toolState: event.isError ? "error" : "done" }),
  });
}

function unconfirmedToolResult(ascii: boolean): string {
  return ascii ? " | Tool result unconfirmed" : " · 工具结果未确认";
}

/** Keep the running and completed projections on the same transcript row. */
function toolHeading(tool: string, ascii: boolean, antLabel?: string): string {
  const label = tool === "web_search" ? (ascii ? "Search" : "🔍 搜索") : tool;
  return `[${antLabel ?? (ascii ? "Tool" : "工具")}] ${label}`;
}

/** DDD18 §8.3：搜索行文案（query 空则省冒号段）。 */
function searchRowText(query: string | undefined): string {
  return query !== undefined && query.length > 0 ? `🔍 搜索：${query}` : "🔍 搜索";
}
