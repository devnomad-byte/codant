import { BusError } from "./signals.js";
import type { BusErrorCode } from "./signals.js";
import type { PheromoneType } from "./signals.js";
import type { TaskStatus } from "./task.js";

/** 总线事件契约（DDD 04 §4.8）：单调 seq 游标 + 扁平信封，重放与追播共用一个形状。 */
export const BUS_EVENT_KINDS = [
  "task/created",
  "task/accepted",
  "task/statusChanged",
  "task/cancelled",
  "lease/claimed",
  "lease/renewed",
  "lease/released",
  "lease/expired",
  "signal/deposited",
  "signal/rejected",
  "signal/resolved",
  "agent/registered",
  "agent/statusChanged",
] as const;

export type BusEventKind = (typeof BUS_EVENT_KINDS)[number];

export interface BusEvent {
  readonly seq: number;
  readonly kind: BusEventKind;
  readonly emittedAt: number;
  readonly taskId?: string;
  readonly rootTaskId?: string;
  readonly agentId?: string;
  readonly status?: TaskStatus;
  readonly generation?: number;
  readonly signalId?: string;
  readonly signalType?: PheromoneType;
  readonly amount?: number;
  readonly note?: string;
  readonly reason?: BusErrorCode;
  readonly message?: string;
}

export type BusEventListener = (event: BusEvent) => void;

export interface Subscription {
  replay: BusEvent[];
  lastSeq: number;
  unsubscribe(): void;
}

export interface EventLogSeed {
  readonly lastSeq: number;
  readonly events: readonly BusEvent[];
}

/** 内存环形缓冲：daemon 常驻防无界增长（F2）；溢出丢最旧，游标过旧由 PheromoneBus 报 cursorTooOld。 */
export class EventLog {
  readonly capacity: number;
  #events: BusEvent[] = [];
  #lastSeq = 0;

  constructor(capacity: number, seed?: EventLogSeed) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error("Event log capacity must be a positive safe integer");
    }
    this.capacity = capacity;
    if (seed !== undefined) {
      if (
        !Number.isSafeInteger(seed.lastSeq) ||
        seed.lastSeq < 0 ||
        seed.events.length !== Math.min(capacity, seed.lastSeq)
      ) {
        throw new Error(
          "Event log seed must contain the complete bounded tail of a safe watermark",
        );
      }
      const firstSeq = seed.lastSeq - seed.events.length + 1;
      this.#events = Array.from(seed.events, (event, index) => {
        const copy = Object.freeze({ ...event });
        if (!Number.isSafeInteger(copy.seq) || copy.seq !== firstSeq + index) {
          throw new Error(
            `Non-contiguous seed event seq ${copy.seq}; expected ${firstSeq + index}`,
          );
        }
        return copy;
      });
      this.#lastSeq = seed.lastSeq;
    }
  }

  push(event: Omit<BusEvent, "seq">): BusEvent {
    const stored: BusEvent = Object.freeze({ ...event, seq: this.#lastSeq + 1 });
    this.appendBatch([stored]);
    return stored;
  }

  /** 已提交批次须连续；验证和复制全部成功后才能移动内存水位。 */
  appendBatch(events: readonly BusEvent[]): BusEvent[] {
    const stored = Array.from(events, (event, index) => {
      const copy = Object.freeze({ ...event });
      const expected = this.#lastSeq + index + 1;
      if (!Number.isSafeInteger(copy.seq) || copy.seq !== expected) {
        throw new Error(`Non-contiguous event seq ${copy.seq}; expected ${expected}`);
      }
      return copy;
    });
    this.#events = this.#events.concat(stored).slice(-this.capacity);
    this.#lastSeq += stored.length;
    return stored;
  }

  lastSeq(): number {
    return this.#lastSeq;
  }

  firstSeq(): number {
    return this.#events.length > 0 ? (this.#events[0]?.seq ?? 1) : this.#lastSeq + 1;
  }

  /** 返回 seq >= fromSeq 的历史；fromSeq 早于窗口起点返回 undefined（调用方抛 cursorTooOld）。 */
  replayFrom(fromSeq: number): BusEvent[] | undefined {
    if (fromSeq < this.firstSeq()) return undefined;
    return this.#events.filter((event) => event.seq >= fromSeq);
  }
}

/** 总线内部事件维护：日志与同步监听归属，公开入口仍由 PheromoneBus 承担。 */
export class BusEvents {
  #log: EventLog;
  #listeners = new Map<BusEventListener, number>();
  #pending: BusEvent[][] = [];
  #publishing = false;

  constructor(capacity: number, seed?: EventLogSeed) {
    this.#log = new EventLog(capacity, seed);
  }

  emit(envelope: Omit<BusEvent, "seq">): void {
    this.emitBatch([envelope]);
  }

  emitBatch(envelopes: readonly Omit<BusEvent, "seq">[]): void {
    const firstSeq = this.#log.lastSeq() + 1;
    this.publishCommitted(
      envelopes.map((envelope, index) => ({
        ...envelope,
        seq: firstSeq + index,
      })),
    );
  }

  /** 先安装整批日志，再 FIFO 发布；重入命令仍同步提交，只延后它的通知。 */
  publishCommitted(events: readonly BusEvent[]): void {
    const stored = this.#log.appendBatch(events);
    if (stored.length === 0) return;
    this.#pending.push(stored);
    if (this.#publishing) return;
    this.#publishing = true;
    try {
      for (let batch = this.#pending.shift(); batch; batch = this.#pending.shift()) {
        for (const event of batch) {
          for (const [listener, afterSeq] of [...this.#listeners]) {
            if (event.seq <= afterSeq) continue;
            try {
              listener(event);
            } catch {
              // 观察者不参与提交；异常不得改变已提交结果或阻断其他观察者。
            }
          }
        }
      }
    } finally {
      this.#publishing = false;
    }
  }

  /** 注册水位包含已安装未发布的事件；重放与后续 live 按水位去重。 */
  subscribe(fromSeq: number | undefined, listener: BusEventListener): Subscription {
    let replay: BusEvent[] = [];
    if (fromSeq !== undefined) {
      const events = this.#log.replayFrom(fromSeq);
      if (events === undefined) {
        throw new BusError(
          "cursorTooOld",
          `fromSeq ${fromSeq} is older than the event window (first ${this.#log.firstSeq()}); use bus/state`,
        );
      }
      replay = events;
    }
    const lastSeq = this.#log.lastSeq();
    this.#listeners.set(listener, lastSeq);
    return {
      replay,
      lastSeq,
      unsubscribe: () => this.#listeners.delete(listener),
    };
  }

  lastSeq(): number {
    return this.#log.lastSeq();
  }
}
