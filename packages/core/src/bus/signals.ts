/** 五类信息素与实验参数（DDD 04 §4.2/§4.4；L1 校准前可覆盖，改默认值须回写 DDD 并走 AGENTS §5）。 */
export const PHEROMONE_TYPES = ["alarm", "intent", "doubt", "trail", "success"] as const;

export type PheromoneType = (typeof PHEROMONE_TYPES)[number];

export interface ResolvedMarker {
  readonly by: string;
  readonly at: number;
}

export interface Signal {
  readonly id: string;
  readonly type: PheromoneType;
  readonly taskId: string;
  readonly depositor: string;
  readonly amount: number;
  readonly depositedAt: number;
  readonly expiresAt: number;
  readonly note?: string;
  resolved?: ResolvedMarker;
}

/** 默认 TTL（秒）：alarm 300 / intent 120 / doubt 1800 / trail 3600 / success 1800。 */
export const DEFAULT_TTL_SECONDS: Readonly<Record<PheromoneType, number>> = {
  alarm: 300,
  intent: 120,
  doubt: 1800,
  trail: 3600,
  success: 1800,
};

/** 仲裁顺序 alarm>intent>doubt>trail>success（母档 8.4#5）。 */
export const ARBITRATION_WEIGHT: Readonly<Record<PheromoneType, number>> = {
  alarm: 5,
  intent: 4,
  doubt: 3,
  trail: 2,
  success: 1,
};

export interface BusLimits {
  /** 单次沉积上限（写入强度∝价值的刹车一）。 */
  readonly perWriteAmount: number;
  /** 同 (task,type) 有效浓度上限（刹车二，MMAS τmax 工程版）。 */
  readonly effectiveCapPerType: number;
  /** 单任务存储信号数上限（含过期，封内存）。 */
  readonly storedSignalsPerTask: number;
  /** 事件环形缓冲容量。 */
  readonly eventLogCapacity: number;
  /** 租约时长（秒）。 */
  readonly leaseTtlSeconds: number;
  /** 终态任务保留窗口（秒），过后回收信号存储。 */
  readonly terminalRetentionSeconds: number;
  /** sniff Top-K。 */
  readonly sniffTopK: number;
}

export const DEFAULT_BUS_LIMITS: BusLimits = {
  perWriteAmount: 10,
  effectiveCapPerType: 100,
  storedSignalsPerTask: 512,
  eventLogCapacity: 65_536,
  leaseTtlSeconds: 120,
  terminalRetentionSeconds: 600,
  sniffTopK: 8,
};

/** 业务错误码：api 层映射到 JSON-RPC -32010~-32014（DDD 04 §7.1）。 */
export const BUS_ERROR_CODES = [
  "staleLease",
  "depositLimit",
  "invalidTaskState",
  "dependencyNotMet",
  "cursorTooOld",
  "unknownScenario",
] as const;

export type BusErrorCode = (typeof BUS_ERROR_CODES)[number];

export class BusError extends Error {
  readonly code: BusErrorCode;

  constructor(code: BusErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function validateSignalCapacity(
  taskId: string,
  amount: number,
  stored: readonly Signal[],
  limits: BusLimits,
  effectiveConcentration: () => number,
  reject: (message: string) => never = (message) => {
    throw new BusError("depositLimit", message);
  },
): void {
  if (!Number.isInteger(amount) || amount < 1 || amount > limits.perWriteAmount) {
    reject(`Deposit amount ${amount} exceeds per-write limit ${limits.perWriteAmount}`);
  }
  if (stored.length >= limits.storedSignalsPerTask) {
    reject(`Task '${taskId}' has reached its stored-signal limit`);
  }
  // Effective evaluation is lazy so amount/storage failures retain their precedence.
  const effective = effectiveConcentration();
  if (effective + amount > limits.effectiveCapPerType) {
    reject(
      `Effective concentration ${effective}+${amount} exceeds cap ${limits.effectiveCapPerType}`,
    );
  }
}
