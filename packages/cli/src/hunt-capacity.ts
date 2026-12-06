import type { Writable } from "node:stream";

import type { HuntProgressSink } from "@codant/api/chat";
import type { HuntObservationOrigin } from "@codant/api/hunt";
import { connectMcpClient } from "@codant/api/mcp-ipc";
import type { ModelCapacityState } from "@codant/api/model-capacity-client";
import type { ModelCapacityActivity } from "@codant/api/model-capacity-protocol";

import { capacityActivityText } from "./capacity-display.js";

type HuntOrigin = Pick<HuntObservationOrigin, "instanceId" | "taskId" | "rootTaskId">;
type CapacityActivity = Pick<ModelCapacityActivity, "phase" | "reason" | "untilAt" | "taskId">;
type CapacityConnection = Awaited<ReturnType<typeof connectMcpClient>>;

/** A root can observe its descendants; a non-root can only observe itself. */
export function huntCapacityActivity(
  state: ModelCapacityState,
  origin: HuntOrigin,
  now = Date.now(),
): CapacityActivity | undefined {
  if (state.instanceId !== origin.instanceId) return undefined;
  const groups = new Map(
    state.data.filter((row) => row.kind === "group").map((group) => [group.id, group]),
  );
  const requests = state.data.filter((row) => row.kind === "request");
  if (
    groups.size !== state.totals.groups ||
    requests.length !== state.totals.requests ||
    new Set(requests.map((request) => request.requestId)).size !== requests.length ||
    state.data.length !== groups.size + requests.length
  )
    return undefined;
  const waiting = state.data.filter(
    (row) =>
      row.kind === "request" &&
      row.phase === "queued" &&
      row.context.purpose === "subtask" &&
      row.context.rootTaskId === origin.rootTaskId &&
      row.context.taskId !== undefined &&
      (origin.taskId === origin.rootTaskId || row.context.taskId === origin.taskId),
  );
  if (waiting.length === 0) return undefined;
  const entries = waiting.map((request) => ({
    request,
    groups: request.kind === "request" ? request.groupIds.map((id) => groups.get(id)) : [],
  }));
  if (entries.some((entry) => entry.groups.some((group) => group === undefined))) return undefined;
  for (const { request, groups: selected } of entries) {
    const blocked = selected.find((group) => group?.blockedReason !== null);
    if (
      blocked?.blockedReason != null &&
      request.kind === "request" &&
      request.context.taskId !== undefined
    )
      return {
        taskId: request.context.taskId,
        phase: "blocked",
        reason: blocked.blockedReason,
        untilAt: null,
      };
  }
  const cutoff = Math.max(state.observedAt, now / 1000);
  const startup = Math.max(cutoff, state.startupUntilAt ?? cutoff);
  let earliest: { taskId: string; bound: number; reason: CapacityActivity["reason"] } | undefined;
  // All gates apply to each request, but parallel requests can become eligible separately.
  for (const { request, groups: selected } of entries) {
    if (request.kind !== "request" || request.context.taskId === undefined) continue;
    let bound = startup;
    let reason: CapacityActivity["reason"];
    for (const group of selected) {
      const cooldown = group?.cooldown;
      if (cooldown?.phase !== "cooling") continue;
      const notBefore = cooldown.notBeforeAt ?? Infinity;
      if (notBefore > bound) {
        bound = notBefore;
        reason = cooldown.reason;
      }
    }
    if (earliest === undefined || bound < earliest.bound)
      earliest = { taskId: request.context.taskId, bound, reason };
  }
  if (earliest === undefined) return undefined;
  return {
    taskId: earliest.taskId,
    ...(earliest.reason === undefined
      ? { phase: "queued" }
      : { phase: "cooling", reason: earliest.reason }),
    untilAt: earliest.bound > cutoff && Number.isFinite(earliest.bound) ? earliest.bound : null,
  };
}

/** One optional, same-instance reader; notifications only invalidate its snapshot. */
function observeCapacity(
  origin: HuntObservationOrigin,
  connect: typeof connectMcpClient,
  onActivity: (activity: CapacityActivity | undefined, observedAt: number) => void,
): { refresh(): void; close(): void } {
  const abort = new AbortController();
  let connection: CapacityConnection | undefined;
  let closed = false;
  let reading = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastRead = -Infinity;
  let newestSequence = -1n;

  const close = (): void => {
    if (closed) return;
    closed = true;
    origin.signal.removeEventListener("abort", close);
    if (timer !== undefined) clearTimeout(timer);
    abort.abort();
    connection?.close();
  };
  const schedule = (): void => {
    if (closed || connection === undefined || reading || !pending || timer !== undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void read();
      },
      Math.max(0, 1000 - (performance.now() - lastRead)),
    );
    timer.unref();
  };
  const refresh = (): void => {
    if (closed) return;
    pending = true;
    schedule();
  };
  const read = async (): Promise<void> => {
    if (closed || connection === undefined || reading || !pending) return;
    reading = true;
    pending = false;
    lastRead = performance.now();
    try {
      const state = await connection.capacity.read();
      if (closed) return;
      if (state.instanceId !== origin.instanceId) {
        onActivity(undefined, Math.floor(Date.now() / 1000));
        close();
        return;
      }
      const sequence = BigInt(state.seq);
      if (sequence < newestSequence) {
        pending = true;
        return;
      }
      newestSequence = sequence;
      onActivity(huntCapacityActivity(state, origin), state.observedAt);
    } catch {
      // Optional observation must never affect the accepted hunt.
      if (!closed) onActivity(undefined, Math.floor(Date.now() / 1000));
      close();
    } finally {
      reading = false;
      schedule();
    }
  };

  origin.signal.addEventListener("abort", close, { once: true });
  if (origin.signal.aborted) close();
  if (!closed) {
    let opening: Promise<CapacityConnection>;
    try {
      opening = connect(undefined, {
        signal: abort.signal,
        capacityOnly: true,
        onCapacityChanged: (notification) => {
          if (closed || connection === undefined) return;
          const sequence = connection.capacity.changed(notification);
          if (sequence === undefined || BigInt(sequence) <= newestSequence) return;
          newestSequence = BigInt(sequence);
          onActivity(undefined, Math.floor(Date.now() / 1000));
          refresh();
        },
      });
    } catch {
      onActivity(undefined, Math.floor(Date.now() / 1000));
      close();
      return { refresh, close };
    }
    void opening.then(
      (value) => {
        if (closed || value.instanceId !== origin.instanceId) {
          value.close();
          if (!closed) onActivity(undefined, Math.floor(Date.now() / 1000));
          close();
          return;
        }
        connection = value;
        refresh();
      },
      () => {
        if (!closed) onActivity(undefined, Math.floor(Date.now() / 1000));
        close();
      },
    );
  }
  return { refresh, close };
}

type Hint = { readonly kind: "capacity" | "waiting"; readonly key: string; readonly text: string };
type Flight = { readonly done: Promise<boolean>; finish(success: boolean): void };

/** Stderr-only advisory output; never owns or retries the accepted task. */
export function createHuntProgress(
  options: { output?: Writable; connect?: typeof connectMcpClient } = {},
): HuntProgressSink {
  const output = options.output ?? process.stderr;
  const connect = options.connect ?? connectMcpClient;
  let origin: HuntObservationOrigin | undefined;
  let observer: ReturnType<typeof observeCapacity> | undefined;
  let originAbort: (() => void) | undefined;
  let closed = false;
  let disabled = false;
  let errorExpected = false;
  let pauses = 0;
  let pending: Hint | undefined;
  let flight: Flight | undefined;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSent = -Infinity;
  let lastKey = "";

  const clearTimers = (): void => {
    if (sendTimer !== undefined) clearTimeout(sendTimer);
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    sendTimer = undefined;
    quietTimer = undefined;
  };
  const stopObservation = (): void => {
    if (origin !== undefined && originAbort !== undefined)
      origin.signal.removeEventListener("abort", originAbort);
    originAbort = undefined;
    origin = undefined;
    observer?.close();
    observer = undefined;
    pending = undefined;
    clearTimers();
  };
  const disable = (): void => {
    disabled = true;
    stopObservation();
  };
  const releaseListeners = (): void => {
    if (!closed || flight !== undefined || errorExpected) return;
    output.off("error", outputError);
    output.off("close", outputClose);
  };
  const outputError = (): void => {
    errorExpected = false;
    disable();
    flight?.finish(false);
    releaseListeners();
  };
  const outputClose = (): void => {
    disable();
    flight?.finish(false);
    releaseListeners();
  };
  output.on("error", outputError);
  output.on("close", outputClose);

  const schedule = (): void => {
    if (closed || disabled || pauses > 0 || origin === undefined || flight || !pending || sendTimer)
      return;
    sendTimer = setTimeout(
      () => {
        sendTimer = undefined;
        if (closed || disabled || pauses > 0 || origin === undefined || flight || !pending) return;
        const hint = pending;
        pending = undefined;
        write(hint);
      },
      Math.max(0, 1000 - (performance.now() - lastSent)),
    );
    sendTimer.unref();
  };
  const write = (hint: Hint): void => {
    let resolve!: (success: boolean) => void;
    const done = new Promise<boolean>((value) => {
      resolve = value;
    });
    let returned = false;
    let callbackDone = false;
    let drained = false;
    let settled = false;
    const onDrain = (): void => {
      drained = true;
      check();
    };
    const item: Flight = {
      done,
      finish(success) {
        if (settled) return;
        settled = true;
        output.off("drain", onDrain);
        if (flight === item) flight = undefined;
        resolve(success);
        releaseListeners();
        schedule();
      },
    };
    const check = (): void => {
      if (returned && callbackDone && drained) item.finish(true);
    };
    flight = item;
    lastSent = performance.now();
    lastKey = hint.key;
    output.once("drain", onDrain);
    try {
      const accepted = output.write(hint.text + "\n", (error) => {
        if (settled) return;
        if (error) {
          // Node delivers the write callback before the corresponding error event.
          errorExpected = true;
          disable();
          item.finish(false);
          return;
        }
        callbackDone = true;
        check();
      });
      drained ||= accepted;
      returned = true;
      check();
    } catch {
      disable();
      item.finish(false);
    }
  };
  const enqueue = (hint: Hint): boolean => {
    if (closed || disabled || pauses > 0 || origin === undefined) return false;
    if (hint.kind === "capacity" && hint.key === lastKey && performance.now() - lastSent < 15_000)
      return false;
    pending = hint;
    schedule();
    return true;
  };
  const armQuiet = (): void => {
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = undefined;
    if (closed || disabled || pauses > 0 || origin === undefined) return;
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      if (closed || disabled || pauses > 0 || origin === undefined) return;
      const now = Date.now();
      enqueue({
        kind: "waiting",
        key: "waiting",
        text: `已受理，等待任务更新；原因未确认，请勿重复提交。（观察于 ${new Date(now).toISOString()}，状态可能已变化）`,
      });
      armQuiet();
    }, 15_000);
    quietTimer.unref();
  };

  return {
    observe(next) {
      if (closed || disabled) return;
      stopObservation();
      if (next.signal.aborted) return;
      origin = next;
      originAbort = () => {
        if (origin === next) stopObservation();
      };
      next.signal.addEventListener("abort", originAbort, { once: true });
      observer = observeCapacity(next, connect, (activity, observedAt) => {
        if (closed || disabled || origin !== next || pauses > 0) return;
        if (activity === undefined) {
          if (pending?.kind === "capacity") pending = undefined;
          return;
        }
        const text = capacityActivityText(activity);
        if (text === undefined) return;
        const observed = new Date(observedAt * 1000);
        const at = Number.isFinite(observed.getTime()) ? observed.toISOString() : "未知";
        if (
          enqueue({
            kind: "capacity",
            key: JSON.stringify(activity),
            text: `${text}（观察于 ${at}，状态可能已变化；预计时间不保证准入）`,
          })
        )
          armQuiet();
      });
      if (next.signal.aborted) stopObservation();
      else armQuiet();
    },
    event() {
      // A lease renewal is not evidence that a queued request has progressed.
      if (pending?.kind === "capacity") {
        pending = undefined;
        if (!closed && !disabled && pauses === 0 && origin !== undefined) observer?.refresh();
      }
    },
    async pause(signal) {
      pauses++;
      pending = undefined;
      clearTimers();
      const current = flight;
      if (signal.aborted) {
        disable();
        return false;
      }
      if (
        closed ||
        disabled ||
        errorExpected ||
        output.destroyed ||
        output.writableEnded ||
        output.closed
      )
        return false;
      if (current === undefined) return true;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (success: boolean): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", aborted);
          resolve(success);
        };
        const aborted = (): void => {
          disable();
          finish(false);
        };
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
        void current.done.then((success) =>
          finish(
            success &&
              !signal.aborted &&
              !closed &&
              !disabled &&
              !errorExpected &&
              !output.destroyed &&
              !output.writableEnded &&
              !output.closed,
          ),
        );
      });
    },
    resume() {
      if (pauses > 0) pauses--;
      if (pauses === 0 && !closed && !disabled && origin !== undefined) {
        observer?.refresh();
        armQuiet();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      stopObservation();
      releaseListeners();
    },
  };
}
