import { connectMcpClient } from "@codant/api/mcp-ipc";
import type { ExecResult } from "@codant/api/exec";
import type { ModelCapacityState } from "@codant/api/model-capacity-client";
import type { ModelCapacityActivity } from "@codant/api/model-capacity-protocol";

type Receipt = ExecResult["receipt"];
type CapacityConnection = Awaited<ReturnType<typeof connectMcpClient>>;

/** Attribute only queued requests that carry the exact accepted task and session identity. */
export function execCapacityActivity(
  state: ModelCapacityState,
  receipt: Receipt,
  now = Date.now(),
): ModelCapacityActivity | undefined {
  const waiting = state.data.filter(
    (row) =>
      row.kind === "request" &&
      row.context.sessionId === receipt.sessionId &&
      row.context.taskId === receipt.taskId &&
      (row.context.rootTaskId === undefined || row.context.rootTaskId === receipt.rootTaskId) &&
      row.phase === "queued",
  );
  if (waiting.length === 0) return undefined;
  const ids = new Set(waiting.flatMap((row) => (row.kind === "request" ? row.groupIds : [])));
  const groups = state.data.filter((row) => row.kind === "group" && ids.has(row.id));
  if (groups.length !== ids.size) return undefined;
  const base = { sessionId: receipt.sessionId, taskId: receipt.taskId, untilAt: null };
  const blocked = groups.find((group) => group.kind === "group" && group.blockedReason !== null);
  if (blocked?.kind === "group" && blocked.blockedReason !== null)
    return { ...base, phase: "blocked", reason: blocked.blockedReason };
  const cooling = groups.find(
    (group) => group.kind === "group" && group.cooldown?.phase === "cooling",
  );
  if (cooling?.kind === "group" && cooling.cooldown !== null)
    return {
      ...base,
      phase: "cooling",
      reason: cooling.cooldown.reason,
      untilAt: cooling.cooldown.notBeforeAt,
    };
  if (
    waiting.some((row) => row.kind === "request" && row.phase === "queued") &&
    state.startupUntilAt !== null &&
    state.startupUntilAt > state.observedAt &&
    state.startupUntilAt * 1000 > now
  )
    return { ...base, phase: "queued", untilAt: state.startupUntilAt };
  return { ...base, phase: "queued" };
}

/** A separate optional connection never cancels or replays the accepted exec operation. */
export function observeExecCapacity(
  instanceId: string,
  receipt: Receipt,
  onActivity: (activity: ModelCapacityActivity | undefined, observedAt: number) => void,
): () => void {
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
    if (timer !== undefined) clearTimeout(timer);
    abort.abort();
    connection?.close();
  };
  const schedule = (): void => {
    if (closed || connection === undefined || reading || !pending || timer !== undefined) return;
    const delay = Math.max(0, 1000 - (performance.now() - lastRead));
    timer = setTimeout(() => {
      timer = undefined;
      void read();
    }, delay);
  };
  const read = async (): Promise<void> => {
    if (closed || connection === undefined || reading || !pending) return;
    reading = true;
    pending = false;
    lastRead = performance.now();
    try {
      const state = await connection.capacity.read();
      if (closed) return;
      if (state.instanceId !== instanceId) {
        close();
        return;
      }
      if (BigInt(state.seq) < newestSequence) {
        pending = true;
        return;
      }
      onActivity(execCapacityActivity(state, receipt), state.observedAt);
    } catch {
      // This observer is optional; no error may cancel or replay the accepted work.
      close();
    } finally {
      reading = false;
      schedule();
    }
  };
  void connectMcpClient(undefined, {
    signal: abort.signal,
    capacityOnly: true,
    onCapacityChanged: (notification) => {
      if (closed || connection === undefined) return;
      const seq = connection.capacity.changed(notification);
      if (seq === undefined) return;
      const value = BigInt(seq);
      if (value <= newestSequence) return;
      newestSequence = value;
      pending = true;
      schedule();
    },
  }).then(
    (value) => {
      if (closed || value.instanceId !== instanceId) {
        value.close();
        return;
      }
      connection = value;
      pending = true;
      schedule();
    },
    () => {
      // Older daemons and unavailable observers fall back to neutral progress text.
    },
  );
  return close;
}
