import { useRef, useState, type RefObject } from "react";
import type { DaemonHook } from "./daemon-types.js";
import type { Composer } from "./composer.js";
import type { QueueDelivery } from "./queue-submissions.js";

export function queueModeName(mode: QueueDelivery["mode"], ascii = false): string {
  if (mode === "queue") return ascii ? "Send to queue" : "排队发送";
  if (mode === "steer") return ascii ? "Guide current task" : "指导当前任务";
  return ascii ? "Stop, then send" : "停止后发送";
}

/** A selected target stays the exact activity the user saw, including its connection generation. */
export function useQueueMode(
  daemon: DaemonHook,
  composer: RefObject<Composer>,
  report: (text: string) => void,
  draftGeneration: RefObject<number>,
  ascii = false,
) {
  const [delivery, setDelivery] = useState<QueueDelivery>({ mode: "queue" });
  const choice = useRef(0);
  const command = (text: string): boolean => {
    if (!/^\s*\/queue(?:\s|$)/u.test(text)) return false;
    const args = text.trim().split(/\s+/u);
    if (args[1] !== "mode") return false;
    const mode = args[2];
    if (args.length !== 3 || !["queue", "steer", "interrupt-send"].includes(mode ?? "")) {
      report(
        ascii
          ? "Send mode: /queue mode <queue|steer|interrupt-send>."
          : "发送模式：/queue mode queue（排队） · steer（指导所见任务） · interrupt-send（停止所见任务后优先发送）。",
      );
      return true;
    }
    const revision = ++choice.current;
    if (mode === "queue") {
      setDelivery({ mode });
      composer.current.clear();
      report(
        ascii
          ? "Send mode: queue. Running tasks continue."
          : "发送模式：普通排队；不会停止或指导正在运行的任务。",
      );
      return true;
    }
    const observer = daemon.inputQueue.capture();
    if (!observer?.current) {
      report(
        ascii
          ? "Queue not ready. Send mode and draft preserved."
          : "当前队列未就绪，发送方式未改变；原稿保留。",
      );
      return true;
    }
    const originalComposer = composer.current,
      generation = draftGeneration.current;
    void observer.pair.client
      .activity(observer.sessionId)
      .then((value) => {
        if (
          !observer.current ||
          choice.current !== revision ||
          composer.current !== originalComposer ||
          draftGeneration.current !== generation ||
          originalComposer.text !== text
        )
          return;
        const activity = value.activity;
        if (
          activity?.identity === undefined ||
          activity.phase !== "running" ||
          (mode === "steer" && (activity.kind !== "message" || !value.guidanceOpen))
        )
          throw new Error(
            value.reason ??
              (ascii
                ? "The selected task cannot accept this operation. Send mode unchanged."
                : "所见活动目前不能接收此操作；发送模式未改变。"),
          );
        const target = Object.freeze({ ...activity.identity });
        setDelivery({
          mode: mode as "steer" | "interrupt-send",
          target,
          current: () => observer.current,
        });
        originalComposer.clear();
        draftGeneration.current += 1;
        report(
          ascii
            ? `${queueModeName(mode === "steer" ? "steer" : "interrupt-send", true)} | Task ${target.taskId} | Agent ${target.agentId} | Generation ${target.generation}. The draft stays bound to this target.`
            : (mode === "steer" ? "指导当前任务" : "停止后优先发送") +
                `：任务 ${target.taskId} · 码蚁 ${target.agentId} · 世代 ${target.generation}。下一份输入绑定此目标；目标变化时保稿，不改投新任务。`,
        );
      })
      .catch((error: unknown) => {
        if (observer.current && choice.current === revision)
          report(
            error instanceof Error
              ? error.message
              : ascii
                ? "Task lookup failed. Draft preserved."
                : "活动读取失败，原稿保留。",
          );
      });
    return true;
  };
  return {
    ordinaryMessage: (): void => {
      choice.current += 1;
      setDelivery({ mode: "queue" });
    },
    delivery,
    label:
      delivery.mode === "queue"
        ? queueModeName(delivery.mode, ascii)
        : ascii
          ? `${queueModeName(delivery.mode, true)} | ${delivery.current() ? "" : "Target expired, reselect | "}Task ${delivery.target.taskId} | Generation ${delivery.target.generation}`
          : `${delivery.mode === "steer" ? "指导" : "停止后优先发送"} · 固定Task ${delivery.target.taskId} · 世代${delivery.target.generation}${delivery.current() ? "" : " · 原目标失效，请重选"}`,
    command,
    newDraft: () => setDelivery((current) => (current === delivery ? { mode: "queue" } : current)),
  };
}
