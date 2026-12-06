/**
 * 中断/取消系统（DDD15 §4）：
 * 宿主取消请求、100ms 收束宽限和当前轮次终态资格。
 * 实际执行收尾由运行时负责；abort 信号本身不证明工具/进程已经停止。
 */
import type { PheromoneBus } from "../bus/bus.js";
import type { AntStatus, AntRegistry } from "./registry.js";

/** 中断紧急度（Wilson 1965：同一信息素低浓度=招募/高浓度=告警）。 */
export type InterruptUrgency = "gentle" | "urgent";

/** 中断后状态（interrupted 是一等终态，≠failed——可续跑）。 */
export const INTERRUPTED_MARKER = "[中断标记] 用户有意中断了上一轮。正在运行的工具可能部分执行了。";

/** 中断控制器管理：每个蚁持一个 controller，从父级 signal 级联。 */
export interface InterruptContext {
  readonly antId: string;
  readonly controller: AbortController;
  readonly registry: AntRegistry;
  readonly bus: PheromoneBus;
  readonly taskId: string;
  readonly generation: number;
  readonly isCurrent?: () => boolean;
}

/**
 * 双阶段中断（gentle→urgent 自动升级）：
 * 1. 请求 abort；gentle 等至多 100ms 观察当前轮次收束。
 * 2. 仍活动且有 onForced 时等待宿主完成实际收尾；无回调返回真实状态。
 * 3. 回调完成且本轮仍活动才标 interrupted，保留终态/注销/新轮赢家。
 * onForced 的 Promise 完成必须表示实际收尾完成，而非仅发送终止指令。
 */
export async function interruptAnt(
  ctx: InterruptContext,
  urgency: InterruptUrgency,
  onForced?: (antId: string) => Promise<void>,
): Promise<AntStatus> {
  const handle = ctx.registry.get(ctx.antId);
  if (handle === undefined) return "shutdown";
  const currentStatus = (): AntStatus => ctx.registry.get(ctx.antId)?.status ?? "shutdown";
  const isCurrent = (): boolean =>
    ctx.isCurrent?.() !== false &&
    ctx.registry.get(ctx.antId) === handle &&
    handle.abortController === ctx.controller;
  const isActive = (): boolean => handle.status === "running" || handle.status === "pending-init";
  if (!isCurrent() || !isActive()) return currentStatus();

  ctx.controller.abort();
  if (!isCurrent() || !isActive()) return currentStatus();

  if (urgency === "gentle") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let check: ReturnType<typeof setInterval> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(resolve, 100);
        check = setInterval(() => {
          try {
            if (!isCurrent() || !isActive()) resolve();
          } catch (cause) {
            reject(cause);
          }
        }, 10);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (check !== undefined) clearInterval(check);
    }
  }

  if (!isCurrent() || !isActive() || onForced === undefined) return currentStatus();
  await onForced(ctx.antId);
  if (!isCurrent() || !isActive()) return currentStatus();

  ctx.registry.setStatus(ctx.antId, "interrupted");
  if (!isCurrent() || handle.status !== "interrupted") return currentStatus();
  ctx.bus.deposit(
    ctx.taskId,
    "queen",
    ctx.generation,
    "alarm",
    5,
    `ant ${ctx.antId} interrupted (urgent)`,
  );

  return currentStatus();
}

/** 信息素中断广播（gentle=intent / urgent=alarm，Wilson 1965 浓度分层）。 */
export function broadcastInterrupt(
  bus: PheromoneBus,
  taskId: string,
  sourceId: string,
  generation: number,
  urgency: InterruptUrgency,
  targetCount: number,
): void {
  const signalType = urgency === "gentle" ? "intent" : "alarm";
  bus.deposit(
    taskId,
    sourceId,
    generation,
    signalType,
    Math.min(10, targetCount + 2), // 浓度=目标数+2（浓度分层）
    `中断广播：${urgency}（${targetCount} 只蚁受影响）`,
  );
}

/** 轮次中断错误（worker 捕获后走 interrupted 终态而非 failed——一等终态）。 */
export class TurnInterrupted extends Error {
  constructor(antId: string) {
    super(`轮次被中断（${antId}）`);
    this.name = "TurnInterrupted";
  }
}

/** 中断 marker 消息（写入历史的 system 消息）。 */
export function interruptMarker(
  antId: string,
  antCaste: string,
): { role: "system"; content: string } {
  return {
    role: "system",
    content: `${INTERRUPTED_MARKER}（${antCaste} ${antId} 被中断）`,
  };
}
