/**
 * SwarmHub（DDD17 §5.1）：蚁群事件的 daemon 出口。
 * bus 监听转发（task/status、pheromone/deposit 带 effective）+
 * registry.onChange 转发（ant/spawned|status|removed）+ 快照 + 订阅。
 * 节流红线：(taskId,type) 50ms 合并 + ant detail 静默（setDetail 不通知）。
 */
import type { AntRegistry, RegistryChange } from "@codant/core/ant";
import type { AntStatus } from "@codant/core/ant";
import { BusStorageError } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";
import type { BusEvent } from "@codant/core/bus";
import type { PheromoneType, TaskStatus } from "@codant/core/bus";

/** swarm/event 通知的 wire 形状（daemon 级单调 seq）。 */
export type SwarmEvent =
  | {
      seq: number;
      type: "ant/spawned";
      antId: string;
      caste: string;
      depth: number;
      agentPath: string;
    }
  | { seq: number; type: "ant/status"; antId: string; status: AntStatus; detail?: string }
  | { seq: number; type: "ant/removed"; antId: string; reason?: string }
  | { seq: number; type: "task/status"; taskId: string; status: TaskStatus; claimedBy?: string }
  | {
      seq: number;
      type: "pheromone/deposit";
      taskId: string;
      antId?: string;
      pheromoneType: PheromoneType;
      amount: number;
      effective: number;
    };

/** 快照（打开面板/重连时对齐）。 */
export interface SwarmSnapshot {
  readonly seq: number;
  readonly ants: ReadonlyArray<{
    id: string;
    caste: string;
    status: AntStatus;
    depth: number;
    agentPath: string;
    spawnedAt: number;
    lastActiveAt: number;
    detail?: string;
  }>;
  readonly tasks: ReadonlyArray<{
    id: string;
    title: string;
    status: TaskStatus;
    claimedBy?: string;
  }>;
  readonly pheromones: ReadonlyArray<{
    taskId: string;
    type: PheromoneType;
    effective: number;
    count: number;
  }>;
}

/** 通知写入器（connection 层注入——与 SessionEventWriter 同构）。 */
export interface SwarmEventWriter {
  readonly alive: boolean;
  writeNotification(params: SwarmEvent): void;
}

const PHEROMONE_MERGE_MS = 50;
/** 重放缓存容量（断线重连 fromSeq 续订；环形截断，过旧则客户端整快照重置）。 */
const REPLAY_CAPACITY = 1024;

/** 分布式 Omit（联合类型逐成员去 seq——emit 的输入形状）。 */
type WithoutSeq<T> = T extends infer U ? Omit<U, "seq"> : never;
type SwarmEventInput = WithoutSeq<SwarmEvent>;

export class SwarmHub {
  readonly #bus: PheromoneBus;
  readonly #registry: AntRegistry;
  readonly #writers = new Set<SwarmEventWriter>();
  /** 重放缓存（环形：超过容量丢最旧）。 */
  readonly #replay: SwarmEvent[] = [];
  #seq = 0;
  /** (taskId,type) 待冲刷的最新沉积（50ms 合并窗口）。 */
  readonly #pendingDeposits = new Map<
    string,
    { taskId: string; antId?: string; pheromoneType: PheromoneType; amount: number }
  >();
  #flushTimer: NodeJS.Timeout | undefined;
  #closed = false;
  readonly #unsubscribeBus: () => void;
  readonly #unsubscribeRegistry: () => void;
  readonly #onFatal: ((error: BusStorageError) => void) | undefined;

  constructor(deps: {
    bus: PheromoneBus;
    registry: AntRegistry;
    onFatal?: (error: BusStorageError) => void;
  }) {
    this.#bus = deps.bus;
    this.#registry = deps.registry;
    this.#onFatal = deps.onFatal;
    // bus → swarm 转发（重放关闭：面板从 snapshot 起步，live 从当下开始）
    this.#unsubscribeBus = this.#bus.subscribe(undefined, (event) => {
      try {
        this.#onBusEvent(event);
      } catch (error) {
        this.#storageFailure(error);
      }
    }).unsubscribe;
    this.#unsubscribeRegistry = this.#registry.setOnChange((change) => {
      this.#onRegistryChange(change);
    });
  }

  #emit(event: SwarmEventInput): void {
    if (this.#closed) return;
    this.#seq += 1;
    const withSeq = { ...event, seq: this.#seq } as SwarmEvent;
    this.#replay.push(withSeq);
    if (this.#replay.length > REPLAY_CAPACITY) {
      this.#replay.splice(0, this.#replay.length - REPLAY_CAPACITY);
    }
    for (const writer of [...this.#writers]) {
      if (this.#closed) return;
      try {
        if (!writer.alive) {
          this.#writers.delete(writer);
          continue;
        }
        writer.writeNotification(withSeq);
      } catch {
        // A broken client is isolated from other writers and storage failure handling.
        this.#writers.delete(writer);
      }
    }
  }

  /** 从 fromSeq 之后重放（缓存内）；缓存外返回 null——客户端整快照重置。 */
  replayFrom(fromSeq: number): SwarmEvent[] | null {
    this.#assertOpen();
    if (this.#replay.length > 0 && (this.#replay[0]?.seq ?? 0) > fromSeq + 1) {
      return null; // 缺口：起点晚于请求的续订点
    }
    return this.#replay.filter((event) => event.seq > fromSeq);
  }

  #onBusEvent(event: BusEvent): void {
    if (this.#closed) return;
    if (
      event.kind === "task/statusChanged" &&
      event.taskId !== undefined &&
      event.status !== undefined
    ) {
      const lease = this.#bus.taskGet(event.taskId).lease;
      this.#emit({
        type: "task/status",
        taskId: event.taskId,
        status: event.status,
        ...(lease !== undefined ? { claimedBy: lease.agentId } : {}),
      });
      return;
    }
    if (
      event.kind === "lease/claimed" &&
      event.taskId !== undefined &&
      event.agentId !== undefined
    ) {
      const task = this.#bus.taskGet(event.taskId);
      this.#emit({
        type: "task/status",
        taskId: event.taskId,
        status: task.task.status,
        claimedBy: event.agentId,
      });
      return;
    }
    if (
      event.kind === "signal/deposited" &&
      event.taskId !== undefined &&
      event.signalType !== undefined
    ) {
      const key = `${event.taskId}\0${event.signalType}`;
      this.#pendingDeposits.set(key, {
        taskId: event.taskId,
        ...(event.agentId !== undefined ? { antId: event.agentId } : {}),
        pheromoneType: event.signalType,
        amount: (this.#pendingDeposits.get(key)?.amount ?? 0) + (event.amount ?? 0),
      });
      this.#scheduleFlush();
    }
  }

  #scheduleFlush(): void {
    if (this.#closed || this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      if (this.#closed) return;
      try {
        for (const pending of this.#pendingDeposits.values()) {
          const effective =
            this.#bus.effectiveConcentrations(pending.taskId)[pending.pheromoneType] ?? 0;
          this.#emit({
            type: "pheromone/deposit",
            taskId: pending.taskId,
            ...(pending.antId !== undefined ? { antId: pending.antId } : {}),
            pheromoneType: pending.pheromoneType,
            amount: Math.round(pending.amount * 100) / 100,
            effective: Math.round(effective * 100) / 100,
          });
        }
        this.#pendingDeposits.clear();
      } catch (error) {
        this.#storageFailure(error);
      }
    }, PHEROMONE_MERGE_MS);
    this.#flushTimer.unref?.();
  }

  #onRegistryChange(change: RegistryChange): void {
    if (this.#closed) return;
    if (change.kind === "registered") {
      this.#emit({
        type: "ant/spawned",
        antId: change.ant.id,
        caste: change.ant.caste,
        depth: change.ant.depth,
        agentPath: change.ant.agentPath,
      });
      return;
    }
    if (change.kind === "unregistered") {
      this.#emit({
        type: "ant/removed",
        antId: change.ant.id,
        ...(change.reason !== undefined ? { reason: change.reason } : {}),
      });
      return;
    }
    this.#emit({
      type: "ant/status",
      antId: change.ant.id,
      status: change.ant.status,
      ...(change.ant.detail !== undefined ? { detail: change.ant.detail } : {}),
    });
  }

  /** 当前快照（面板打开/重连对齐的基准）。 */
  snapshot(): SwarmSnapshot {
    this.#assertOpen();
    try {
      const ants = this.#registry.list().map((ant) => ({
        id: ant.id,
        caste: ant.caste,
        status: ant.status,
        depth: ant.depth,
        agentPath: ant.agentPath,
        spawnedAt: ant.spawnedAt,
        lastActiveAt: ant.lastActiveAt,
        ...(ant.detail !== undefined ? { detail: ant.detail } : {}),
      }));
      const tasks: SwarmSnapshot["tasks"][number][] = [];
      const pheromones: SwarmSnapshot["pheromones"][number][] = [];
      // 面板展示当前工作集；taskList 同时可查询已经回收的持久历史。
      const state = this.#bus.state();
      this.#assertOpen();
      const grouped = new Map<string, SwarmSnapshot["pheromones"][number][]>();
      for (const signal of state.signals) {
        const signals = grouped.get(signal.taskId) ?? [];
        signals.push({ ...signal });
        grouped.set(signal.taskId, signals);
      }
      const workingSet = state.tasks;
      workingSet.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      for (const task of workingSet) {
        const lease = this.#bus.taskGet(task.id).lease;
        tasks.push({
          id: task.id,
          title: task.title,
          status: task.status,
          ...(lease !== undefined ? { claimedBy: lease.agentId } : {}),
        });
        pheromones.push(...(grouped.get(task.id) ?? []));
      }
      return { seq: this.#seq, ants, tasks, pheromones };
    } catch (error) {
      this.#storageFailure(error);
      throw error;
    }
  }

  /** 订阅（重连时先 snapshot 再从快照 seq 续订）。 */
  subscribe(writer: SwarmEventWriter): void {
    this.#assertOpen();
    this.#writers.add(writer);
  }

  unsubscribe(writer: SwarmEventWriter): void {
    this.#writers.delete(writer);
  }

  /** daemon 关闭：解绑全部（写器由连接层负责关闭）。 */
  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#writers.clear();
    this.#pendingDeposits.clear();
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    this.#unsubscribeBus();
    this.#unsubscribeRegistry();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("SwarmHub is disposed");
  }

  #storageFailure(error: unknown): void {
    if (!(error instanceof BusStorageError)) throw error;
    if (this.#closed) return;
    this.dispose();
    let failure: unknown = error;
    try {
      if (this.#onFatal) {
        this.#onFatal(error);
        return;
      }
    } catch (ownerError) {
      failure = new AggregateError([error, ownerError], "Swarm storage failure handler failed");
    }
    process.stderr.write(`Swarm storage failed; restart the daemon: ${String(failure)}\n`);
  }
}
