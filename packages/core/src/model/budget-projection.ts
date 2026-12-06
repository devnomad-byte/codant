import { ConfigError } from "./types.js";
import { usageTotals } from "./budget-usage.js";
import { MODEL_BUDGET_SOURCE, OPAQUE_RESERVATION, budgetFactSchema } from "./budget-facts.js";
import type {
  BudgetFact as Fact,
  BudgetReservation as Reservation,
  BudgetSettlement as Settlement,
  BudgetPool as Pool,
  ModelBudgetSnapshot,
} from "./budget-facts.js";

function sum(...values: number[]): number {
  const total = values.reduce((left, right) => left + right, 0);
  if (!Number.isSafeInteger(total) || total < 0)
    throw new ConfigError("预算金额超出安全整数范围，未发送请求");
  return total;
}
function held(record: Reservation): number {
  return sum(record.reservedInput, record.reservedOutput, record.opaqueReserved);
}

function snapshotBudgetPool(pool: Pool, admissionClosed = false): ModelBudgetSnapshot {
  let confirmedTokens = 0,
    activeReserved = 0,
    unknownReserved = 0;
  for (const ticket of pool.tickets.values()) {
    if (ticket.outcome?.kind === "settle")
      confirmedTokens = sum(
        confirmedTokens,
        ticket.outcome.inputTokens,
        ticket.outcome.outputTokens,
      );
    else if (ticket.outcome?.kind === "unknown")
      unknownReserved = sum(unknownReserved, held(ticket.reservation));
    else activeReserved = sum(activeReserved, held(ticket.reservation));
  }
  return Object.freeze({
    rootId: pool.init.rootId,
    limit: pool.init.limit,
    coverage: pool.init.coverage,
    effectiveAt: pool.init.effectiveAt,
    confirmedTokens,
    activeReserved,
    unknownReserved,
    availableTokens: pool.init.limit - sum(confirmedTokens, activeReserved, unknownReserved),
    admissionClosed: admissionClosed || pool.overrun,
  });
}

function applyBudgetFact(pool: Pool, record: Exclude<Fact, { kind: "init" }>): void {
  const original = pool.tickets.get(record.ticketId);
  if (record.kind === "reserve") {
    if (original !== undefined) throw new ConfigError("预算reserve票据重复");
    const model = record.request === "model";
    if (
      model
        ? record.policy !== "local-2x-plus-1024" ||
          record.reservedOutput < 1 ||
          record.reservedInput !== sum(record.inputEstimate, record.inputEstimate, 1024) ||
          ![0, OPAQUE_RESERVATION].includes(record.opaqueReserved)
        : record.policy !== "kimi-opaque-16384" ||
          record.purpose !== "kimi" ||
          record.inputEstimate !== 0 ||
          record.reservedInput !== 0 ||
          record.reservedOutput !== 0 ||
          record.opaqueReserved !== OPAQUE_RESERVATION
    )
      throw new ConfigError("预算预约金额或依据无效");
    held(record);
    const snapshot = snapshotBudgetPool(pool);
    if (pool.overrun || held(record) > snapshot.availableTokens)
      throw new ConfigError("预算原reserve超额或发生在已封准入之后，未发送请求");
    pool.tickets.set(record.ticketId, { reservation: record });
    return;
  }
  if (
    original === undefined ||
    original.outcome !== undefined ||
    original.reservation.taskId !== record.taskId
  )
    throw new ConfigError("预算结算缺原票据、重复或身份不一致");
  if (record.kind === "settle") {
    if (original.reservation.request !== "model")
      throw new ConfigError("搜索无token实报，不能伪报结算");
    checkBudgetSettlement(pool, original.reservation, record);
    if (sum(record.inputTokens, record.outputTokens) > held(original.reservation))
      pool.overrun = true;
  }
  original.outcome = record;
}

function checkBudgetSettlement(pool: Pool, original: Reservation, outcome: Settlement): void {
  const totals = usageTotals(original.wire, outcome.rawUsage);
  if (
    totals === undefined ||
    totals.inputTokens !== outcome.inputTokens ||
    totals.outputTokens !== outcome.outputTokens
  )
    throw new ConfigError("预算结算缺完整wire用量或金额与原usage不符");
  const snapshot = snapshotBudgetPool(pool);
  sum(
    snapshot.confirmedTokens,
    snapshot.unknownReserved,
    snapshot.activeReserved - held(original),
    outcome.inputTokens,
    outcome.outputTokens,
  );
}

export {
  sum as sumBudgetAmounts,
  held as heldBudgetReservation,
  snapshotBudgetPool,
  applyBudgetFact,
  checkBudgetSettlement,
};

export type HistoricalModelBudget =
  | {
      readonly state: "uninitialized";
      readonly rootId: string;
      readonly source: "root-token-budget";
      readonly version: 1;
    }
  | (Omit<ModelBudgetSnapshot, "activeReserved"> & {
      readonly state: "historical";
      readonly source: "root-token-budget";
      readonly version: 1;
      readonly historicalUnsettledReserved: number;
    });

/** A historical reader never initializes, installs tickets, or marks unsettled requests as live. */
export class ModelBudgetProjection {
  #pool: Pool | undefined;

  constructor(
    private readonly rootId: string,
    private readonly rootForTask: (taskId: string) => string | undefined,
  ) {}

  appendEvidence(entry: {
    readonly text: string;
    readonly complete: boolean;
    readonly version: number;
    readonly source: string;
  }): void {
    let value: unknown;
    try {
      value = JSON.parse(entry.text) as unknown;
    } catch {
      if (/^\s*\{\s*"source"\s*:\s*"root-token-budget"/u.test(entry.text))
        throw new ConfigError(`根 ${this.rootId} 的预算事实损坏`);
      return;
    }
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as { source?: unknown }).source !== MODEL_BUDGET_SOURCE
    )
      return;
    if (!entry.complete || entry.version !== 1 || entry.source !== "appendEvidence")
      throw new ConfigError(`根 ${this.rootId} 的预算来源不完整`);
    const record = budgetFactSchema.parse(value);
    if (record.rootId !== this.rootId || this.rootForTask(record.taskId) !== this.rootId)
      throw new ConfigError(`根 ${this.rootId} 的预算谱系不一致`);
    if (record.kind === "init") {
      if (this.#pool !== undefined || record.taskId !== this.rootId)
        throw new ConfigError("预算init重复或身份无效");
      this.#pool = { init: record, tickets: new Map(), overrun: false };
    } else {
      if (this.#pool === undefined) throw new ConfigError("预算票据缺少原init");
      applyBudgetFact(this.#pool, record);
    }
  }

  snapshot(): HistoricalModelBudget {
    if (this.#pool === undefined)
      return Object.freeze({
        state: "uninitialized",
        rootId: this.rootId,
        source: MODEL_BUDGET_SOURCE,
        version: 1,
      });
    const { activeReserved, ...snapshot } = snapshotBudgetPool(this.#pool);
    return Object.freeze({
      ...snapshot,
      state: "historical",
      source: MODEL_BUDGET_SOURCE,
      version: 1,
      historicalUnsettledReserved: activeReserved,
    });
  }
}
