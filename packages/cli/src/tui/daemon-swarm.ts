import { useCallback, useRef, useState, type RefObject } from "react";

import {
  TuiRpcError,
  type SwarmEventWire,
  type SwarmSnapshotWire,
  type TuiDaemonClient,
} from "./connection.js";
import type { SwarmPanelState, TuiDaemonEvent } from "./daemon-types.js";

interface Owner {
  client: TuiDaemonClient;
  seq: number;
  cursor: number | undefined;
  subscribed: boolean;
  syncing: boolean;
  dirty: boolean;
  overflow: boolean;
  warned: boolean;
  failed: boolean;
  buffer: Map<number, SwarmEventWire>;
  flight?: Promise<void> | undefined;
}

const EMPTY: SwarmPanelState = {
  ants: [],
  tasks: [],
  pheromones: [],
  seq: 0,
  loaded: false,
  phase: "disconnected",
};
const CAPACITY = 1024;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const optionalText = (value: unknown): boolean => value === undefined || typeof value === "string";

function validSnapshot(value: unknown): value is SwarmSnapshotWire {
  return (
    record(value) &&
    integer(value.seq) &&
    Array.isArray(value.ants) &&
    value.ants.every(
      (ant) =>
        record(ant) &&
        typeof ant.id === "string" &&
        typeof ant.caste === "string" &&
        typeof ant.status === "string" &&
        typeof ant.agentPath === "string" &&
        integer(ant.depth) &&
        finite(ant.spawnedAt) &&
        finite(ant.lastActiveAt) &&
        optionalText(ant.detail),
    ) &&
    Array.isArray(value.tasks) &&
    value.tasks.every(
      (task) =>
        record(task) &&
        typeof task.id === "string" &&
        typeof task.title === "string" &&
        typeof task.status === "string" &&
        optionalText(task.claimedBy),
    ) &&
    Array.isArray(value.pheromones) &&
    value.pheromones.every(
      (signal) =>
        record(signal) &&
        typeof signal.taskId === "string" &&
        typeof signal.type === "string" &&
        finite(signal.effective) &&
        integer(signal.count),
    )
  );
}

function validEvent(value: unknown): value is SwarmEventWire {
  if (!record(value) || !integer(value.seq)) return false;
  switch (value.type) {
    case "ant/spawned":
      return (
        typeof value.antId === "string" &&
        typeof value.caste === "string" &&
        integer(value.depth) &&
        typeof value.agentPath === "string"
      );
    case "ant/status":
      return (
        typeof value.antId === "string" &&
        typeof value.status === "string" &&
        optionalText(value.detail)
      );
    case "ant/removed":
      return typeof value.antId === "string" && optionalText(value.reason);
    case "task/status":
      return (
        typeof value.taskId === "string" &&
        typeof value.status === "string" &&
        optionalText(value.claimedBy)
      );
    case "pheromone/deposit":
      return (
        typeof value.taskId === "string" &&
        typeof value.pheromoneType === "string" &&
        finite(value.amount) &&
        finite(value.effective) &&
        optionalText(value.antId)
      );
    default:
      return false;
  }
}

/** DDD17：完整快照负责事实，通知只触发合并读取和去重活动行。 */
export function useDaemonSwarm(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>,
  ascii = false,
): {
  swarm: SwarmPanelState;
  refreshSwarm: () => Promise<void>;
  startSwarm: (client: TuiDaemonClient, sameInstance?: boolean) => void;
  resetSwarm: () => void;
  receiveSwarm: (client: TuiDaemonClient, event: SwarmEventWire) => void;
  receiveSwarmBus: (client: TuiDaemonClient, kind: string) => void;
} {
  const [swarm, setSwarm] = useState<SwarmPanelState>(EMPTY);
  const ownerRef = useRef<Owner | undefined>(undefined);
  const resumeRef = useRef<Owner | undefined>(undefined);
  const current = useCallback(
    (owner: Owner): boolean =>
      ownerRef.current === owner && clientRef.current === owner.client && owner.client.connected,
    [clientRef],
  );
  const warn = useCallback(
    (owner: Owner): void => {
      if (!current(owner) || owner.warned) return;
      owner.warned = true;
      onEventRef.current({
        kind: "system",
        text: "部分蚁群活动未补回；面板将读取当前快照，可按 r 刷新。",
        asciiText:
          "Some swarm activity could not be recovered. The panel reads the current snapshot. Press r to refresh.",
      });
    },
    [current, onEventRef],
  );
  const activity = useCallback(
    (owner: Owner, event: SwarmEventWire): void => {
      if (!current(owner) || (owner.cursor !== undefined && event.seq <= owner.cursor)) return;
      if (owner.cursor !== undefined && event.seq > owner.cursor + 1) warn(owner);
      owner.cursor = event.seq;
      if (event.type === "ant/spawned" && event.depth >= 1)
        onEventRef.current({
          kind: "system",
          text: `已登记 ${event.antId}（${event.caste} · 深度${event.depth}；任务派发状态见 /ants）`,
          asciiText: `Registered ${event.antId} (${event.caste}, depth ${event.depth}). See /ants for dispatch status.`,
        });
      if (event.type === "ant/status" && event.status === "interrupted")
        onEventRef.current({
          kind: "system",
          text: `已中断 ${event.antId}`,
          asciiText: `Agent interrupted: ${event.antId}`,
        });
      if (
        event.type === "task/status" &&
        ["completed", "failed", "cancelled"].includes(event.status)
      ) {
        const label =
          event.status === "completed"
            ? "执行已结束"
            : event.status === "failed"
              ? "任务失败"
              : "任务取消";
        onEventRef.current({
          kind: "system",
          text: `▸ ${label}：${event.taskId}\n查看：/ants ${event.taskId}`,
          asciiText: `${event.status === "completed" ? "Execution finished" : event.status === "failed" ? "Task failed" : "Task cancelled"}: ${event.taskId}\nView: /ants ${event.taskId}`,
        });
      }
    },
    [current, onEventRef, warn],
  );

  const read = useCallback(
    async (owner: Owner): Promise<void> => {
      const snapshot = await owner.client.swarmSnapshot();
      if (!current(owner)) return;
      if (!validSnapshot(snapshot))
        throw new Error(ascii ? "Invalid swarm snapshot" : "蚁群快照格式无效");
      if (snapshot.seq < owner.seq || snapshot.seq < (owner.cursor ?? 0)) {
        if (!owner.dirty)
          throw new Error(ascii ? "Swarm snapshot is stale. Retry." : "蚁群快照已过期，请重试");
        return;
      }
      owner.seq = snapshot.seq;
      setSwarm((prev) =>
        current(owner)
          ? { ...snapshot, loaded: true, ...(owner.syncing ? { phase: "loading" as const } : {}) }
          : prev,
      );
    },
    [ascii, current],
  );

  const sync = useCallback(
    (owner: Owner): Promise<void> => {
      if (!current(owner)) return Promise.resolve();
      if (owner.flight !== undefined) return owner.flight;
      setSwarm((prev) => (current(owner) ? { ...prev, phase: "loading", error: undefined } : prev));
      // Schedule after assigning flight, including a synchronously thrown RPC failure.
      owner.flight = Promise.resolve().then(async () => {
        try {
          if (!current(owner)) return;
          if (!owner.subscribed) {
            owner.syncing = true;
            owner.dirty = false;
            await read(owner);
            if (!current(owner)) return;
            owner.cursor ??= owner.seq;
            const reply = await owner.client.swarmSubscribe(owner.cursor);
            if (!current(owner)) return;
            if (
              !record(reply) ||
              reply.subscribed !== true ||
              reply.fromSeq !== owner.cursor ||
              (reply.replay !== null &&
                (!Array.isArray(reply.replay) ||
                  reply.replay.length > CAPACITY ||
                  !reply.replay.every(validEvent)))
            )
              throw new Error(
                ascii ? "Invalid swarm subscription receipt" : "蚁群订阅回执格式无效",
              );
            const replay = reply.replay ?? [];
            const events = new Map(
              [...replay, ...owner.buffer.values()].map((event) => [event.seq, event]),
            );
            if (reply.replay === null || owner.overflow) {
              warn(owner);
              owner.dirty = true;
            }
            for (const event of [...events.values()].sort((a, b) => a.seq - b.seq))
              activity(owner, event);
            owner.buffer.clear();
            owner.overflow = false;
            owner.subscribed = true;
            owner.syncing = false;
            if (events.size > 0) owner.dirty = true;
          }
          while (current(owner) && owner.dirty) {
            owner.dirty = false;
            await read(owner);
          }
          if (current(owner))
            setSwarm((prev) =>
              current(owner) ? { ...prev, phase: undefined, error: undefined } : prev,
            );
        } catch (error) {
          owner.dirty = false;
          owner.failed = true;
          if (current(owner))
            setSwarm((prev) =>
              current(owner)
                ? {
                    ...prev,
                    phase:
                      error instanceof TuiRpcError && error.code === -32601
                        ? "unsupported"
                        : "failed",
                    error:
                      error instanceof Error ? error.message : ascii ? "Unknown error" : "未知错误",
                  }
                : prev,
            );
        } finally {
          owner.flight = undefined;
        }
      });
      return owner.flight;
    },
    [activity, ascii, current, read, warn],
  );

  const startSwarm = useCallback(
    (client: TuiDaemonClient, sameInstance = false): void => {
      if (clientRef.current !== client || !client.connected) return;
      const previous = ownerRef.current ?? resumeRef.current;
      const owner: Owner = {
        client,
        seq: -1,
        cursor: sameInstance && previous?.client === client ? previous.cursor : undefined,
        subscribed: false,
        syncing: true,
        dirty: false,
        overflow: false,
        warned: false,
        failed: false,
        buffer: new Map<number, SwarmEventWire>(),
      };
      ownerRef.current = owner;
      setSwarm({ ...EMPTY, phase: "loading" });
      void sync(owner);
    },
    [clientRef, sync],
  );
  const resetSwarm = useCallback((): void => {
    if (ownerRef.current !== undefined) resumeRef.current = ownerRef.current;
    ownerRef.current = undefined;
    setSwarm(EMPTY);
  }, []);
  const receiveSwarm = useCallback(
    (client: TuiDaemonClient, event: SwarmEventWire): void => {
      const owner = ownerRef.current;
      if (owner === undefined || owner.client !== client || !current(owner) || !validEvent(event))
        return;
      if (!owner.syncing && event.seq <= (owner.cursor ?? -1)) return;
      if (owner.syncing) {
        owner.buffer.set(event.seq, event);
        if (owner.buffer.size > CAPACITY) {
          owner.buffer.delete(Math.min(...owner.buffer.keys()));
          owner.overflow = true;
        }
      } else activity(owner, event);
      owner.dirty = true;
      if (!owner.failed) void sync(owner);
    },
    [activity, current, sync],
  );
  const receiveSwarmBus = useCallback(
    (client: TuiDaemonClient, kind: string): void => {
      const owner = ownerRef.current;
      if (
        owner === undefined ||
        owner.client !== client ||
        !current(owner) ||
        typeof kind !== "string" ||
        !(kind.startsWith("task/") || kind.startsWith("lease/") || kind === "signal/resolved")
      )
        return;
      owner.dirty = true;
      if (!owner.failed) void sync(owner);
    },
    [current, sync],
  );
  const renderedOwner = ownerRef.current;
  const refreshSwarm = useCallback(async (): Promise<void> => {
    if (renderedOwner === undefined || !current(renderedOwner)) return;
    renderedOwner.failed = false;
    renderedOwner.dirty = true;
    await sync(renderedOwner);
  }, [current, renderedOwner, sync]);
  return { swarm, refreshSwarm, startSwarm, resetSwarm, receiveSwarm, receiveSwarmBus };
}
