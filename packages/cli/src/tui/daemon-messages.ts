import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

import type { TuiDaemonEvent, UserInputIdentity } from "./daemon-types.js";
import { appendMessage, applyTuiEvent } from "./messages.js";
import type { TranscriptAnchor } from "./transcript.js";
import type { Message } from "./view.js";

interface DaemonMessages {
  messages: Message[];
  messageAnchor: TranscriptAnchor | undefined;
  setMessageAnchor: Dispatch<SetStateAction<TranscriptAnchor | undefined>>;
  addMessage: (
    text: string,
    kind?: "user",
    operationId?: string,
    identity?: UserInputIdentity,
  ) => void;
  onDaemonEvent: (event: TuiDaemonEvent) => void;
  captureScene: () => () => boolean;
}

function withHookConfiguration(previous: readonly Message[], replacement: Message[]): Message[] {
  const start = replacement.at(-1)?.id ?? 0;
  return replacement.concat(
    previous
      .filter((message) => message.hookConfiguration)
      .map((message, index) => ({ ...message, id: start + index + 1 })),
  );
}

export function useDaemonMessages(ascii = false): DaemonMessages {
  const [messages, setMessages] = useState<Message[]>([]);
  const [messageAnchor, setMessageAnchor] = useState<TranscriptAnchor | undefined>(undefined);
  const scene = useRef<object>({});
  const captureScene = useCallback(() => {
    const original = scene.current;
    return () => scene.current === original;
  }, []);

  const addMessage = useCallback(
    (text: string, kind?: "user", operationId?: string, identity?: UserInputIdentity): void => {
      setMessages((previous) => {
        if (
          kind === "user" &&
          operationId !== undefined &&
          previous.some((message) => message.userInputOperationId === operationId)
        )
          return previous;
        if (kind === "user" && identity?.submissionId !== undefined) {
          const match = previous.findIndex(
            (message) =>
              message.userInputIdentity?.instanceId === identity.instanceId &&
              message.userInputIdentity.sessionId === identity.sessionId &&
              message.userInputIdentity.submissionId === identity.submissionId,
          );
          if (match >= 0)
            return previous.map((message, index) =>
              index === match
                ? {
                    ...message,
                    text,
                    copySource: { text, completeness: "complete" as const },
                    userInputLocal: true as const,
                    ...(operationId === undefined ? {} : { userInputOperationId: operationId }),
                  }
                : message,
            );
        }
        return appendMessage(
          previous,
          text,
          kind,
          kind === "user"
            ? {
                userInputLocal: true,
                ...(operationId === undefined ? {} : { userInputOperationId: operationId }),
                ...(identity === undefined ? {} : { userInputIdentity: identity }),
              }
            : undefined,
        );
      });
      if (kind === "user") setMessageAnchor(undefined);
    },
    [],
  );

  // DDD09 §5.3：daemon 事件 → 消息区投影（纯函数 applyTuiEvent，四形态）。
  const onDaemonEvent = useCallback(
    (event: TuiDaemonEvent): void => {
      if (event.kind === "session-restored" || event.kind === "session-cleared") scene.current = {};
      if (event.kind === "hook-configuration-reset") {
        setMessages((previous) => previous.filter((message) => !message.hookConfiguration));
        return;
      }
      if (event.kind === "system") {
        const text = ascii ? (event.asciiText ?? event.text) : event.text;
        if (event.hookConfiguration) {
          setMessages((previous) => {
            const notices = previous.filter((message) => message.hookConfiguration);
            const base =
              notices.length >= 64
                ? previous.filter((message) => message !== notices[0])
                : previous;
            return appendMessage(base, text, undefined, { hookConfiguration: true });
          });
        } else addMessage(text);
        return;
      }
      if (event.kind === "session-restored") {
        // 清屏回放 preview 尾部（user=>/assistant 无前缀，四形态复用）
        const replay: Message[] = event.preview.map((item, index) => ({
          id: index + 1,
          text: item.text,
          copySource: { text: item.text, completeness: "preview" as const },
          at: new Date(),
          ...(item.role === "user" ? { kind: "user" as const } : { kind: "assistant" as const }),
        }));
        const folded = event.restored - event.preview.length;
        const foldedNote: Message[] =
          folded > 0
            ? [
                {
                  id: replay.length + 1,
                  text:
                    event.selection === "live"
                      ? ascii
                        ? `${folded} earlier in-memory messages are outside the preview.`
                        : `（更早 ${folded} 条现场内容未在预览中展示）`
                      : ascii
                        ? `${folded} earlier messages are outside the preview. The full context was restored.`
                        : `（更早 ${folded} 条已折叠，完整上下文已恢复）`,
                  at: new Date(),
                },
              ]
            : [];
        setMessages((previous) =>
          withHookConfiguration(previous, [
            {
              id: 0,
              text:
                event.selection === "live"
                  ? ascii
                    ? `Connected to an active session (${event.restored} in memory). Earlier activity may be incomplete and persistence is unconfirmed.`
                    : `已连接活动会话（${event.restored} 条内存内容；此前过程可能不完整，尚未确认落盘）`
                  : ascii
                    ? `Session restored (${event.restored} messages).`
                    : `已恢复会话（${event.restored} 条消息）`,
              at: new Date(),
            },
            ...replay,
            ...foldedNote,
          ]),
        );
        setMessageAnchor(undefined);
        return;
      }
      if (event.kind === "session-cleared") {
        setMessages((previous) =>
          withHookConfiguration(previous, [
            { id: 0, text: ascii ? "New session opened" : "已开新会话", at: new Date() },
          ]),
        );
        setMessageAnchor(undefined);
        return;
      }
      setMessages((prev) => applyTuiEvent(prev, event, ascii));
    },
    [addMessage, ascii],
  );

  return { messages, messageAnchor, setMessageAnchor, addMessage, onDaemonEvent, captureScene };
}
