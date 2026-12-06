import { budgetFactSchema, MODEL_BUDGET_SOURCE } from "./budget-facts.js";
import type { BudgetFact, BudgetReservation } from "./budget-facts.js";
import { ModelBudgetProjection } from "./budget-projection.js";
import type { HistoricalModelBudget } from "./budget-projection.js";
import { ConfigError } from "./types.js";
import { projectUsageTokens } from "./usage-tokens.js";
import type { UsageTokens } from "./usage-tokens.js";

interface Evidence {
  readonly taskId: string;
  readonly text: string;
  readonly complete: boolean;
  readonly version: number;
  readonly source: string;
}
export interface UsageOrder {
  readonly journalSeq: number;
  readonly factIndex: number;
  readonly recordedAt: number;
}
interface Ticket {
  readonly reserve: BudgetReservation;
  readonly start: UsageOrder;
  outcome?: Exclude<BudgetFact, { kind: "init" | "reserve" }>;
}
export interface UsageRequest {
  readonly ticketId: string;
  readonly rootTaskId: string;
  readonly taskId: string;
  readonly purpose: BudgetReservation["purpose"];
  readonly provider: string;
  readonly model: string;
  readonly wire: BudgetReservation["wire"];
  readonly request: BudgetReservation["request"];
  readonly start: UsageOrder;
  readonly state: "settled" | "unknown" | "unconfirmed";
  readonly reason: string | null;
  readonly inputEstimate: number;
  readonly reservedInput: number;
  readonly reservedOutput: number;
  readonly opaqueReserved: number;
  readonly tokens: UsageTokens;
}
export interface UsageSubtotal {
  readonly known: number;
  readonly unknownRequests: number;
}
export interface UsageTotals {
  readonly requests: number;
  readonly settledRequests: number;
  readonly unknownRequests: number;
  readonly unconfirmedRequests: number;
  readonly input: UsageSubtotal;
  readonly output: UsageSubtotal;
  readonly cacheRead: UsageSubtotal;
  readonly cacheWrite: UsageSubtotal;
  readonly reasoning: UsageSubtotal;
}
function validOrder(value: UsageOrder): boolean {
  return (
    Number.isSafeInteger(value.journalSeq) &&
    value.journalSeq > 0 &&
    Number.isSafeInteger(value.factIndex) &&
    value.factIndex >= 0 &&
    Number.isSafeInteger(value.recordedAt) &&
    value.recordedAt >= 0
  );
}
function after(left: UsageOrder, right: UsageOrder): boolean {
  return (
    left.journalSeq > right.journalSeq ||
    (left.journalSeq === right.journalSeq && left.factIndex > right.factIndex)
  );
}
function plus(left: number, right: number): number {
  const total = left + right;
  if (!Number.isSafeInteger(total)) throw new ConfigError("实际用量小计超安全整数，不能猜测总量。");
  return total;
}
function project(ticket: Ticket): UsageRequest {
  const reserve = ticket.reserve,
    outcome = ticket.outcome;
  const raw = outcome === undefined ? undefined : outcome.rawUsage;
  return Object.freeze({
    ticketId: reserve.ticketId,
    rootTaskId: reserve.rootId,
    taskId: reserve.taskId,
    purpose: reserve.purpose,
    provider: reserve.provider,
    model: reserve.model,
    wire: reserve.wire,
    request: reserve.request,
    start: ticket.start,
    state:
      outcome?.kind === "settle"
        ? "settled"
        : outcome?.kind === "unknown"
          ? "unknown"
          : "unconfirmed",
    reason:
      outcome?.kind === "unknown"
        ? outcome.reason
        : outcome === undefined
          ? "original-reservation-unconfirmed"
          : null,
    inputEstimate: reserve.inputEstimate,
    reservedInput: reserve.reservedInput,
    reservedOutput: reserve.reservedOutput,
    opaqueReserved: reserve.opaqueReserved,
    tokens: projectUsageTokens(reserve.wire, raw),
  });
}
function totals(requests: readonly UsageRequest[]): UsageTotals {
  const subtotal = (
    field: keyof Pick<
      UsageTokens,
      "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens"
    >,
  ): UsageSubtotal => {
    let known = 0,
      unknownRequests = 0;
    for (const request of requests) {
      const value = request.tokens[field];
      if (value === null) unknownRequests++;
      else known = plus(known, value);
    }
    return Object.freeze({ known, unknownRequests });
  };
  return Object.freeze({
    requests: requests.length,
    settledRequests: requests.filter((request) => request.state === "settled").length,
    unknownRequests: requests.filter((request) => request.state === "unknown").length,
    unconfirmedRequests: requests.filter((request) => request.state === "unconfirmed").length,
    input: subtotal("inputTokens"),
    output: subtotal("outputTokens"),
    cacheRead: subtotal("cacheReadTokens"),
    cacheWrite: subtotal("cacheWriteTokens"),
    reasoning: subtotal("reasoningTokens"),
  });
}

/** Read-only fixed-prefix projection. Root/task lineage is supplied by verified original creation facts. */
export class SessionUsageProjection {
  readonly #tickets = new Map<string, Ticket>();
  readonly #budgets = new Map<string, ModelBudgetProjection>();
  #last: UsageOrder | undefined;
  constructor(
    private readonly rootForTask: (taskId: string) => string | undefined,
    private readonly ownsRoot: (rootId: string) => boolean,
  ) {}
  appendEvidence(entry: Evidence, order: UsageOrder): boolean {
    if (!validOrder(order) || (this.#last !== undefined && !after(order, this.#last)))
      throw new ConfigError("原用量事实顺序重复、倒退或无效。");
    this.#last = Object.freeze({ ...order });
    if (!this.ownsRoot(entry.taskId)) return false;
    let value: unknown;
    try {
      value = JSON.parse(entry.text) as unknown;
    } catch (cause) {
      if (/^\s*\{\s*"source"\s*:\s*"root-token-budget"/u.test(entry.text))
        throw new ConfigError("原用量票据 JSON 损坏。", { cause });
      return false;
    }
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as { source?: unknown }).source !== MODEL_BUDGET_SOURCE
    )
      return false;
    const fact = budgetFactSchema.parse(value);
    if (!this.ownsRoot(fact.rootId)) return false;
    if (entry.taskId !== fact.rootId || this.rootForTask(fact.taskId) !== fact.rootId)
      throw new ConfigError("原 Session 用量事实与 root/task 来源不一致。");
    let budget = this.#budgets.get(fact.rootId);
    if (budget === undefined) {
      budget = new ModelBudgetProjection(fact.rootId, this.rootForTask);
      this.#budgets.set(fact.rootId, budget);
    }
    budget.appendEvidence(entry);
    if (fact.kind === "init") return true;
    const key = fact.rootId + ":" + fact.ticketId;
    if (fact.kind === "reserve") {
      if (this.#tickets.has(key)) throw new ConfigError("原用量票据被重复采用。");
      this.#tickets.set(key, { reserve: fact, start: Object.freeze({ ...order }) });
    } else {
      const ticket = this.#tickets.get(key);
      if (ticket === undefined || ticket.outcome !== undefined)
        throw new ConfigError("原用量结算缺原 reserve 或重复。");
      ticket.outcome = fact;
    }
    return true;
  }
  hasTicket(rootTaskId: string, taskId: string, ticketId: string): boolean {
    const ticket = this.#tickets.get(rootTaskId + ":" + ticketId);
    return ticket !== undefined && ticket.reserve.taskId === taskId;
  }
  summary(observedAfterSeq = 0): {
    readonly latest: UsageRequest | null;
    readonly session: UsageTotals;
    readonly observed: UsageTotals;
    readonly coverage: "from-init" | "legacy-unmeasured" | "unmeasured";
    readonly budgets: readonly HistoricalModelBudget[];
  } {
    if (!Number.isSafeInteger(observedAfterSeq) || observedAfterSeq < 0)
      throw new ConfigError("原用量观察起点无效。");
    const requests = [...this.#tickets.values()].map(project);
    let latest: UsageRequest | null = null;
    for (const request of requests)
      if (latest === null || after(request.start, latest.start)) latest = request;
    const budgets = [...this.#budgets.values()].map((budget) => budget.snapshot());
    return Object.freeze({
      latest,
      session: totals(requests),
      observed: totals(requests.filter((request) => request.start.journalSeq > observedAfterSeq)),
      coverage:
        budgets.length === 0
          ? "unmeasured"
          : budgets.some(
                (budget) =>
                  budget.state === "historical" && budget.coverage === "legacy-unmeasured",
              )
            ? "legacy-unmeasured"
            : "from-init",
      budgets: Object.freeze(budgets),
    });
  }
  page(
    offset: number,
    limit: number,
  ): { readonly data: readonly UsageRequest[]; readonly total: number } {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 64
    )
      throw new ConfigError("原用量票据页范围无效。");
    return {
      data: Object.freeze([...this.#tickets.values()].slice(offset, offset + limit).map(project)),
      total: this.#tickets.size,
    };
  }
}
