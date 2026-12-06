import { createConnection } from "node:net";
import { z } from "zod";

import { runtimePaths } from "@codant/core/platform";

import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import {
  busEventNotificationSchema,
  busSubscribeResponseSchema,
  busStateResponseSchema,
  approvalRespondParamsSchema,
  approvalRespondResponseSchema,
  initializeV12ResponseSchema,
  HUNT_PROTOCOL_VERSION,
  requestSchema,
  responseSchema,
  taskCancelResponseSchema,
  taskSubmitResponseSchema,
} from "./protocol.js";
import type { BusEventWire } from "./protocol.js";
import { huntSubmitParamsSchema, HUNT_PLAN_CAPABILITY } from "./hunt-protocol.js";
import {
  approvalClosedNotificationSchema,
  approvalSubscribeResponseSchema,
} from "./approval-notice-protocol.js";

const approvalRequestSchema = z.strictObject({
  approvalId: z.string().min(1),
  tool: z.string(),
  path: z.string(),
  preview: z.string().optional(),
});
export type HuntApprovalRequest = z.infer<typeof approvalRequestSchema>;
export type HuntApprovalDecision = z.infer<typeof approvalRespondParamsSchema>["decision"];

export type HuntStatus = "completed" | "failed" | "cancelled";

export interface HuntOutcome {
  readonly taskId: string;
  readonly status: HuntStatus;
}

export interface BusEventShape {
  seq?: number | undefined;
  kind?: string | undefined;
  taskId?: string | undefined;
  agentId?: string | undefined;
  status?: string | undefined;
  message?: string | undefined;
  note?: string | undefined;
  signalType?: string | undefined;
}

/** An optional display observer bound to the submitting daemon connection. */
export interface HuntObservationOrigin {
  readonly instanceId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly signal: AbortSignal;
}

export interface HuntOptions {
  readonly dataDirectory?: string;
  readonly title: string;
  readonly cwd?: string;
  readonly acceptance?: string;
  readonly deliverable?: "workspace" | "answer";
  readonly checkIds?: readonly string[];
  readonly fromTaskId?: string;
  readonly fromArtifactId?: string;
  /** Original durable receipt, observed before terminal events or long output. */
  readonly onAccepted?: (
    receipt: { taskId: string; rootTaskId: string },
    signal: AbortSignal,
  ) => void | Promise<void>;
  /** Optional, non-authoritative observation after the receipt has been displayed. */
  readonly onObservation?: (origin: HuntObservationOrigin) => void;
  /** 每条 bus/event 的可打印行（纯文本，无控制码）。 */
  readonly onEvent?: (line: string, signal: AbortSignal) => void | Promise<void>;
  readonly onApproval?: (
    request: HuntApprovalRequest,
    signal: AbortSignal,
  ) => HuntApprovalDecision | Promise<HuntApprovalDecision>;
  /** 中止信号：发送 task/cancel 后等待终态。 */
  readonly abort?: AbortSignal;
  readonly timeoutMs?: number;
}

/** 事件行格式化：`[seq] kind taskId前8位 by agent -> status (message)`。 */
export function formatHuntEvent(event: BusEventShape): string {
  const parts = [event.kind ?? "event"];
  if (event.taskId !== undefined) parts.push(event.taskId.slice(0, 8));
  if (event.agentId !== undefined) parts.push(`by ${event.agentId}`);
  if (event.status !== undefined) parts.push(`-> ${event.status}`);
  if (event.message !== undefined) parts.push(`(${event.message})`);
  if (event.note !== undefined) parts.push(event.note.slice(0, 80));
  if (event.signalType !== undefined) parts.push(event.signalType);
  return `[${event.seq ?? 0}] ${parts.join(" ")}`;
}

const TERMINAL_STATUSES = new Set<string>(["completed", "failed", "cancelled"]);
const APPROVAL_SUBSCRIPTION_ERROR = "审批状态订阅未确认；请检查后台服务。";

/**
 * hunt 客户端（DDD 04 §7.3）：连接 daemon → initialize → bus/subscribe（先订阅防漏早期事件）
 * → task/submit → 消费事件流至终态。断连≠取消；abort 才显式 task/cancel。
 */
export function runHunt(options: HuntOptions): Promise<HuntOutcome> {
  if (["scenario", "mockScenario", "mock"].some((name) => name in options)) {
    return Promise.reject(new Error("Mock hunt options are no longer supported"));
  }
  if (options.abort?.aborted)
    return Promise.reject(new Error("Hunt interrupted before submission"));
  const parsed = huntSubmitParamsSchema.safeParse({
    title: options.title,
    real: true,
    cwd: options.cwd ?? process.cwd(),
    ...(options.acceptance !== undefined ? { acceptance: options.acceptance } : {}),
    ...(options.deliverable !== undefined ? { deliverable: options.deliverable } : {}),
    ...(options.checkIds !== undefined ? { checkIds: [...options.checkIds] } : {}),
    ...(options.fromTaskId !== undefined ? { fromTaskId: options.fromTaskId } : {}),
    ...(options.fromArtifactId !== undefined ? { fromArtifactId: options.fromArtifactId } : {}),
  });
  if (!parsed.success)
    return Promise.reject(new Error("Hunt plan parameters are invalid", { cause: parsed.error }));
  const input = parsed.data;
  if (
    Buffer.byteLength(
      JSON.stringify({ jsonrpc: "2.0", id: "submit", method: "task/submit", params: input }) + "\n",
      "utf8",
    ) > MAX_FRAME_BYTES
  )
    return Promise.reject(
      new Error("Hunt request exceeds the complete frame budget; no task was submitted"),
    );
  return new Promise<HuntOutcome>((resolve, reject) => {
    const endpoint = runtimePaths(options.dataDirectory).endpoint;
    let socket = createConnection(endpoint);
    let decoder = new JsonLineDecoder();
    let detach = (): void => undefined;
    let retryTimer: NodeJS.Timeout | undefined;
    let observing = false;
    let approvalClosedSubscribed = false;
    let replayThrough = 0;
    const pending = new Map<string, string>();
    const approvals = new Map<string, { controller: AbortController; timer: NodeJS.Timeout }>();
    let approvalSequence = 0;
    const early: BusEventWire[] = [];
    const frames: { text: string; receivedAt: number }[] = [];
    const observation = new AbortController();
    let waiting = false;
    let pumping = false;
    let peerClosed = false;
    const timeoutMs = options.timeoutMs ?? 30_000;
    let taskId: string | undefined;
    let rootTaskId: string | undefined;
    let submitted = false;
    let submitRejected = false;
    let cancelRequested = false;
    let cancelSent = false;
    let terminalSeen = false;
    let overflow = false;
    let lastSeq = 0;
    let settled = false;
    let peerInstanceId: string | undefined;
    let submittedInstanceId: string | undefined;
    let acceptedDisplayed = false;
    let observedConnection: typeof socket | undefined;
    let originController: AbortController | undefined;

    function stopObservation(): void {
      originController?.abort();
      originController = undefined;
    }
    function observe(): void {
      if (
        options.onObservation === undefined ||
        settled ||
        cancelRequested ||
        terminalSeen ||
        peerClosed ||
        socket.destroyed ||
        !observing ||
        !acceptedDisplayed ||
        taskId === undefined ||
        rootTaskId === undefined ||
        submittedInstanceId === undefined ||
        peerInstanceId !== submittedInstanceId ||
        observedConnection === socket ||
        overflow ||
        early.length > 0 ||
        frames.length > 0 ||
        lastSeq < replayThrough
      )
        return;
      const controller = new AbortController();
      observedConnection = socket;
      originController = controller;
      try {
        const result = options.onObservation({
          instanceId: submittedInstanceId,
          taskId,
          rootTaskId,
          signal: controller.signal,
        });
        void Promise.resolve(result).catch(() => {
          if (originController === controller) stopObservation();
        });
      } catch {
        if (originController === controller) stopObservation();
      }
    }

    function finish(outcome: HuntOutcome | Error): void {
      if (settled) return;
      settled = true;
      stopObservation();
      observation.abort();
      clearApprovals();
      clearTimeout(timer);
      clearTimeout(retryTimer);
      options.abort?.removeEventListener("abort", onAbort);
      detach();
      early.length = 0;
      frames.length = 0;
      pending.clear();
      socket.destroy();
      if (outcome instanceof Error) {
        const detail =
          taskId !== undefined
            ? `; inspect with codant task show ${taskId}`
            : submitted && !submitRejected
              ? "; submission outcome unknown; inspect with codant task list"
              : "";
        reject(new Error(outcome.message + detail, { cause: outcome }));
      } else resolve(outcome);
    }
    function fail(error: unknown): void {
      finish(error instanceof Error ? error : new Error("Invalid daemon response"));
    }
    function send(id: string, method: string, params: unknown): void {
      if (settled) return;
      pending.set(id, method);
      try {
        const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
        if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES)
          throw new Error("Hunt request exceeds frame budget");
        socket.write(frame);
      } catch (error) {
        fail(error);
      }
    }
    function cancel(): void {
      if (
        taskId === undefined ||
        settled ||
        terminalSeen ||
        cancelSent ||
        !cancelRequested ||
        !observing ||
        overflow ||
        socket.destroyed ||
        early.length > 0 ||
        frames.length > 0 ||
        lastSeq < replayThrough
      )
        return;
      cancelSent = true;
      send("cancel", "task/cancel", { taskId, reason: "client interrupt" });
    }
    function onAbort(): void {
      cancelRequested = true;
      stopObservation();
      clearApprovals();
      if (!submitted) finish(new Error("Hunt interrupted before submission"));
      else cancel();
    }
    function onConnect(): void {
      approvalClosedSubscribed = false;
      peerInstanceId = undefined;
      send("init", "daemon/initialize", { protocolVersion: HUNT_PROTOCOL_VERSION });
    }
    function onError(error: Error): void {
      stopObservation();
      if (taskId === undefined)
        fail(new Error(`Cannot connect to daemon; run codant serve first. ${error.message}`));
      else socket.destroy();
    }
    function onClose(): void {
      stopObservation();
      clearApprovals();
      peerClosed = true;
      observing = false;
      pump();
    }
    function reconnect(): void {
      pending.clear();
      if (taskId === undefined) finish(new Error("Daemon disconnected before the hunt finished"));
      else
        retryTimer = setTimeout(() => {
          try {
            peerClosed = false;
            socket = createConnection(endpoint);
            decoder = new JsonLineDecoder();
            install(socket);
          } catch (error) {
            fail(error);
          }
        }, 250);
    }
    function install(connection: typeof socket): void {
      const current = (): boolean => socket === connection && !settled;
      const connected = (): void => {
        if (current()) onConnect();
      };
      const data = (chunk: Buffer): void => {
        if (current()) onData(chunk);
      };
      const error = (cause: Error): void => {
        if (current()) onError(cause);
      };
      const remove = (): void => {
        connection.off("connect", connected);
        connection.off("data", data);
      };
      detach = remove;
      connection.once("error", error);
      connection.once("close", () => {
        remove();
        connection.off("error", error);
        if (current()) onClose();
      });
      connection.once("connect", connected);
      connection.on("data", data);
    }
    function subscribe(): void {
      if (lastSeq >= Number.MAX_SAFE_INTEGER) throw new Error("Event cursor exhausted");
      send("sub", "bus/subscribe", taskId === undefined ? {} : { fromSeq: lastSeq + 1 });
    }
    function clearApprovals(): void {
      const entries = [...approvals.values()];
      approvals.clear();
      for (const entry of entries) {
        clearTimeout(entry.timer);
        entry.controller.abort();
      }
    }
    function approve(value: unknown, receivedAt: number): void {
      if (settled || peerClosed || socket.destroyed) return;
      const request = approvalRequestSchema.parse(value);
      if (!submitted || approvals.has(request.approvalId))
        throw new Error("Unexpected approval request");
      const connection = socket;
      const id = `approval-${++approvalSequence}`;
      const respond = (decision: unknown): void => {
        const params = approvalRespondParamsSchema.parse({
          approvalId: request.approvalId,
          decision,
        });
        send(id, "approval/respond", params);
      };
      const remaining = 120_000 - (performance.now() - receivedAt);
      if (cancelRequested || remaining <= 0 || approvals.size === 32) {
        respond(cancelRequested || remaining <= 0 ? "abort" : "denied");
        return;
      }
      const controller = new AbortController();
      const active = (): boolean =>
        !settled &&
        socket === connection &&
        !connection.destroyed &&
        approvals.get(request.approvalId)?.controller === controller;
      const complete = (decision: unknown): void => {
        if (!active()) return;
        const params = approvalRespondParamsSchema.parse({
          approvalId: request.approvalId,
          decision,
        });
        approvals.delete(request.approvalId);
        clearTimeout(timer);
        controller.abort();
        send(id, "approval/respond", params);
      };
      const timer = setTimeout(() => complete("abort"), remaining);
      approvals.set(request.approvalId, { controller, timer });
      void Promise.resolve(options.onApproval?.(request, controller.signal) ?? "denied")
        .then(complete)
        .catch((error: unknown) => {
          if (active()) fail(error);
        });
    }
    function consume(event: BusEventWire): void | Promise<void> {
      if (settled || (event.taskId !== taskId && event.rootTaskId !== rootTaskId)) return;
      terminalSeen =
        event.taskId === taskId &&
        ((event.kind === "task/statusChanged" && TERMINAL_STATUSES.has(event.status ?? "")) ||
          event.kind === "task/cancelled");
      if (terminalSeen) stopObservation();
      return display(formatHuntEvent(event), () => {
        if (terminalSeen && taskId !== undefined)
          finish({
            taskId,
            status: event.kind === "task/cancelled" ? "cancelled" : (event.status as HuntStatus),
          });
      });
    }
    function display(line: string, after: () => void): void | Promise<void> {
      const result = options.onEvent?.(line, observation.signal);
      if (result instanceof Promise)
        return result.then(() => {
          if (!settled) after();
        });
      after();
    }
    function waitFor(result: void | Promise<void>): boolean {
      if (!(result instanceof Promise)) return false;
      waiting = true;
      socket.pause();
      void result.then(() => {
        waiting = false;
        pump();
      }, fail);
      return true;
    }
    function onData(chunk: Buffer): void {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled || socket.destroyed) break;
          frames.push({ text: frame, receivedAt: performance.now() });
          pump();
          if (waiting && frames.length > 256)
            throw new Error("Hunt output backlog exceeded 256 frames");
        }
      } catch (error) {
        fail(error);
      }
    }
    function pump(): void {
      if (settled || waiting || pumping) return;
      pumping = true;
      try {
        while (!settled && (frames.length > 0 || (taskId !== undefined && early.length > 0))) {
          if (taskId !== undefined && early.length > 0) {
            const event = early.shift();
            if (event && waitFor(consume(event))) return;
            continue;
          }
          const frame = frames.shift();
          if (frame === undefined) break;
          const value: unknown = JSON.parse(frame.text);
          const notification = requestSchema.safeParse(value);
          if (notification.success) {
            if (notification.data.id !== undefined) throw new Error("Unexpected daemon request");
            if (notification.data.method === "approval/request") {
              approve(notification.data.params, frame.receivedAt);
              continue;
            }
            if (notification.data.method === "approval/closed") {
              if (!approvalClosedSubscribed) continue;
              const notice = approvalClosedNotificationSchema.parse(notification.data.params);
              const owner = approvals.get(notice.approvalId);
              if (owner !== undefined) {
                approvals.delete(notice.approvalId);
                clearTimeout(owner.timer);
                owner.controller.abort();
              }
              continue;
            }
            if (notification.data.method === "bus/dropped") {
              busSubscribeResponseSchema.parse(notification.data.params);
              stopObservation();
              frames.length = 0;
              socket.destroy();
              break;
            }
            if (notification.data.method !== "bus/event") continue;
            const event = busEventNotificationSchema.parse(notification.data.params);
            if (event.seq <= lastSeq) continue;
            lastSeq = event.seq;
            if (taskId !== undefined) {
              if (waitFor(consume(event))) return;
            } else if (!overflow) {
              if (early.length === 256) {
                overflow = true;
                early.length = 0;
              } else early.push(event);
            }
            cancel();
            continue;
          }
          const message = responseSchema.parse(value);
          const method = message.id === null ? undefined : pending.get(message.id);
          if (method === undefined) throw new Error("Unexpected daemon response id");
          pending.delete(message.id as string);
          if ("error" in message) {
            if (message.id === "approval-sub") {
              if (message.error.code === -32601) {
                if (overflow) send("state", "bus/state", { taskId });
                else subscribe();
                continue;
              }
              throw new Error(APPROVAL_SUBSCRIPTION_ERROR);
            }
            if (message.id === "sub" && message.error.code === -32013 && taskId !== undefined) {
              send("state", "bus/state", { taskId });
              continue;
            }
            if (
              message.id === "init" &&
              (message.error.code === -32001 || message.error.code === -32601)
            )
              throw new Error(
                `Daemon initialization requires protocol 0.12; upgrade daemon/client and reconnect. This connection did not submit a task (${message.error.code}): ${message.error.message}`,
              );
            if (message.id === "submit") submitRejected = true;
            throw new Error(`${method} rejected (${message.error.code}): ${message.error.message}`);
          }
          if (message.id === "init") {
            const initialization = initializeV12ResponseSchema.safeParse(message.result);
            if (!initialization.success)
              throw new Error(
                "Daemon initialize receipt is not valid protocol 0.12; upgrade daemon/client and reconnect. This connection did not submit a task.",
                { cause: initialization.error },
              );
            const peer = initialization.data;
            if (
              peer.huntPlan === undefined ||
              ![
                HUNT_PLAN_CAPABILITY,
                "task/submit",
                "task/cancel",
                "bus/subscribe",
                "bus/state",
              ].every((capability) => (peer.capabilities as readonly string[]).includes(capability))
            )
              throw new Error(
                "Daemon lacks the complete 0.12 Hunt plan; upgrade before submitting.",
              );
            peerInstanceId = peer.instanceId;
            send("approval-sub", "approval/subscribe", {});
          } else if (message.id === "approval-sub") {
            if (!approvalSubscribeResponseSchema.safeParse(message.result).success)
              throw new Error(APPROVAL_SUBSCRIPTION_ERROR);
            approvalClosedSubscribed = true;
            if (overflow) send("state", "bus/state", { taskId });
            else subscribe();
          } else if (message.id === "sub") {
            const subscribed = busSubscribeResponseSchema.parse(message.result);
            replayThrough = taskId === undefined ? lastSeq : subscribed.lastSeq;
            observing = true;
            if (!submitted) {
              submitted = true;
              submittedInstanceId = peerInstanceId;
              send("submit", "task/submit", input);
            } else cancel();
          } else if (message.id === "submit") {
            const result = taskSubmitResponseSchema.parse(message.result);
            taskId = result.taskId;
            rootTaskId = result.rootTaskId;
            const accepted = options.onAccepted?.(result, observation.signal);
            if (
              accepted instanceof Promise &&
              waitFor(
                accepted.then(() => {
                  if (settled) return;
                  acceptedDisplayed = true;
                  if (overflow) {
                    frames.length = 0;
                    socket.destroy();
                  } else cancel();
                }),
              )
            )
              return;
            acceptedDisplayed = true;
            if (overflow) socket.destroy();
            else cancel();
          } else if (message.id === "state") {
            const state = busStateResponseSchema.parse(message.result);
            const task = state.tasks.find((card) => card.id === taskId);
            const root = state.tasks.find((card) => card.id === rootTaskId);
            if (
              task === undefined ||
              root === undefined ||
              root.parentTaskId !== undefined ||
              state.tasks.some((card) => card.rootTaskId !== rootTaskId) ||
              state.lastSeq < 0
            )
              throw new Error("Invalid task snapshot");
            lastSeq = state.lastSeq;
            overflow = false;
            terminalSeen = TERMINAL_STATUSES.has(task.status);
            if (terminalSeen) stopObservation();
            let detail = task.failure ? `: ${task.failure}` : "";
            if (task.status === "cancelled" && !task.failure)
              detail = `；查询任务记录：codant task evidence ${task.id}`;
            if (
              waitFor(
                display(`snapshot ${task.id} ${task.status}${detail}`, () => {
                  if (terminalSeen) finish({ taskId: task.id, status: task.status as HuntStatus });
                  else if (!peerClosed) subscribe();
                }),
              )
            )
              return;
          } else if (message.id === "cancel") {
            taskCancelResponseSchema.parse(message.result);
          } else if (method === "approval/respond") {
            approvalRespondResponseSchema.parse(message.result);
          }
        }
        if (!settled) {
          cancel();
          if (peerClosed) reconnect();
          else {
            observe();
            socket.resume();
          }
        }
      } catch (error) {
        fail(error);
      } finally {
        pumping = false;
      }
    }
    const timer = setTimeout(
      () => finish(new Error(`hunt timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    install(socket);
    options.abort?.addEventListener("abort", onAbort, { once: true });
  });
}
