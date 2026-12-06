import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { PheromoneBus } from "../bus/bus.js";
import type { EvidenceCursor } from "../bus/evidence-commands.js";
import { ConfigError } from "./types.js";
import type { BoundModel } from "./types.js";
import {
  sumBudgetAmounts as sum,
  heldBudgetReservation as held,
  snapshotBudgetPool,
  applyBudgetFact,
  checkBudgetSettlement,
} from "./budget-projection.js";
import {
  MODEL_BUDGET_SOURCE as source,
  OPAQUE_RESERVATION,
  budgetAmountSchema as amount,
  budgetPurposeSchema as purpose,
  budgetInitSchema as init,
  budgetReservationSchema as reservation,
  budgetSettlementSchema as settled,
  budgetUnknownSchema as unknown,
  budgetFactSchema as factSchema,
} from "./budget-facts.js";
import type {
  BudgetPurpose,
  BudgetUnknownReason as UnknownReason,
  BudgetFact as Fact,
  BudgetReservation as Reservation,
  BudgetSettlement as Settlement,
  BudgetPool as Pool,
  ModelBudgetSnapshot,
} from "./budget-facts.js";

export const DEFAULT_SHARED_TOKEN_BUDGET = 1_000_000;
export interface ModelBudgetTicket {
  readonly id: string;
  settle(inputTokens: number, outputTokens: number, rawUsage: Record<string, unknown>): void;
  unknown(reason: UnknownReason, rawUsage?: Record<string, unknown>): void;
}
export class ModelBudgetError extends ConfigError {
  readonly evidenceSource = source;
  constructor(
    readonly snapshot: ModelBudgetSnapshot,
    readonly requiredTokens: number,
  ) {
    super(
      `根 ${snapshot.rootId} 共享预算不足或已封新准入：限额 ${snapshot.limit}；已确认 ${snapshot.confirmedTokens}；活动预约 ${snapshot.activeReserved}；未知占用 ${snapshot.unknownReserved}；可用 ${snapshot.availableTokens}；本次需 ${requiredTokens}。${snapshot.coverage === "legacy-unmeasured" ? "此前用量未知，额度只控制生效起点后的新票据。" : ""}预算原记录保留在此根的 ${source} 完整事实中，当前任务卡仅有预览；不会隐式追加额度。`,
    );
  }
}
export interface ModelBudgetScope {
  readonly rootId: string;
  readonly taskId: string;
  readonly purpose: BudgetPurpose;
  reserve(
    bound: Pick<BoundModel, "provider" | "model" | "wire">,
    request: {
      readonly inputEstimate: number;
      readonly outputLimit: number;
      readonly hosted: boolean;
    },
  ): ModelBudgetTicket;
  reserveSearch(bound: Pick<BoundModel, "provider" | "model" | "wire">): ModelBudgetTicket;
}

/** One host-owned instance is shared by the original runtime, sessions and reviewers. */
export class ModelBudgetOwner {
  readonly #pools = new Map<string, Pool>();
  readonly #listeners = new Set<() => void>();
  #closed = false;
  #failure: unknown;

  constructor(
    private readonly bus: PheromoneBus,
    private readonly limit = DEFAULT_SHARED_TOKEN_BUDGET,
  ) {
    init.shape.limit.parse(limit);
  }

  /** Call only at the real host's fresh submit; older roots use scope's explicit unknown coverage. */
  initialize(rootId: string): void {
    if (this.#root(rootId) !== rootId) throw new ConfigError("新预算必须绑定原根任务");
    this.#pool(rootId, "from-init");
  }

  scope(taskId: string, requestedPurpose: BudgetPurpose): ModelBudgetScope {
    this.#ready();
    const rootId = this.#root(taskId);
    purpose.parse(requestedPurpose);
    this.#pool(rootId);
    return Object.freeze({
      rootId,
      taskId,
      purpose: requestedPurpose,
      reserve: (
        bound: Pick<BoundModel, "provider" | "model" | "wire">,
        request: {
          readonly inputEstimate: number;
          readonly outputLimit: number;
          readonly hosted: boolean;
        },
      ) => {
        amount.parse(request.inputEstimate);
        amount.min(1).parse(request.outputLimit);
        const reservedInput = sum(request.inputEstimate, request.inputEstimate, 1024);
        return this.#reserve(rootId, taskId, requestedPurpose, bound, {
          request: "model",
          inputEstimate: request.inputEstimate,
          reservedInput,
          reservedOutput: request.outputLimit,
          opaqueReserved: request.hosted ? OPAQUE_RESERVATION : 0,
          policy: "local-2x-plus-1024",
        });
      },
      reserveSearch: (bound: Pick<BoundModel, "provider" | "model" | "wire">) =>
        this.#reserve(rootId, taskId, "kimi", bound, {
          request: "kimi-search",
          inputEstimate: 0,
          reservedInput: 0,
          reservedOutput: 0,
          opaqueReserved: OPAQUE_RESERVATION,
          policy: "kimi-opaque-16384",
        }),
    });
  }

  snapshot(taskId: string): ModelBudgetSnapshot {
    const pool = this.#pool(this.#root(taskId));
    return this.#snapshot(pool);
  }

  /** Observe only an already loaded host pool; this cannot append init or recover tickets. */
  peek(rootId: string): ModelBudgetSnapshot | undefined {
    const pool = this.#pools.get(rootId);
    return pool === undefined ? undefined : this.#snapshot(pool);
  }

  #snapshot(pool: Pool): ModelBudgetSnapshot {
    return snapshotBudgetPool(pool, this.#closed || this.#failure !== undefined);
  }

  observe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  close(): void {
    this.#closed = true;
    this.#notify();
  }
  /** Physical owners call this only after their requests settle; persisted unknown amounts remain. */
  unload(rootId: string): void {
    const pool = this.#pools.get(rootId);
    if (
      pool !== undefined &&
      [...pool.tickets.values()].every((ticket) => ticket.outcome !== undefined)
    )
      this.#pools.delete(rootId);
  }

  #ready(): void {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#closed) throw new ConfigError("共享模型预算已关闭，未发送新请求");
  }
  #root(taskId: string): string {
    return this.bus.taskGet(taskId).task.rootTaskId;
  }
  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  #pool(rootId: string, coverage: "from-init" | "legacy-unmeasured" = "legacy-unmeasured"): Pool {
    if (this.#failure !== undefined) throw this.#failure;
    const cached = this.#pools.get(rootId);
    if (cached !== undefined) return cached;
    if (this.#root(rootId) !== rootId) throw new ConfigError("预算原根身份不一致，未发送请求");
    let pool: Pool | undefined;
    let cursor: EvidenceCursor | undefined;
    do {
      const page = this.bus.evidence(rootId, cursor, 100);
      for (const entry of page.data) {
        let value: unknown;
        try {
          value = JSON.parse(entry.text) as unknown;
        } catch {
          if (/^\s*\{\s*"source"\s*:\s*"root-token-budget"/u.test(entry.text))
            throw new ConfigError(`根 ${rootId} 的预算事实损坏，未发送请求`);
          continue; // Ordinary evidence is not a budget envelope.
        }
        if (
          value === null ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          (value as { source?: unknown }).source !== source
        )
          continue;
        if (!entry.complete || entry.version !== 1 || entry.source !== "appendEvidence")
          throw new ConfigError(`根 ${rootId} 的预算来源不完整，未发送请求`);
        const record = factSchema.parse(value);
        if (record.rootId !== rootId || this.#root(record.taskId) !== rootId)
          throw new ConfigError(`根 ${rootId} 的预算谱系不一致，未发送请求`);
        if (record.kind === "init") {
          if (pool !== undefined || record.taskId !== rootId)
            throw new ConfigError("预算init重复或身份无效");
          pool = { init: record, tickets: new Map(), overrun: false };
        } else {
          if (pool === undefined) throw new ConfigError("预算票据缺少原init，未发送请求");
          applyBudgetFact(pool, record);
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    if (pool === undefined) {
      this.#ready();
      const record = init.parse({
        source,
        version: 1,
        rootId,
        taskId: rootId,
        kind: "init",
        limit: this.limit,
        coverage,
        effectiveAt: Date.now(),
      });
      this.#append(rootId, record);
      pool = { init: record, tickets: new Map(), overrun: false };
    }
    for (const ticket of pool.tickets.values()) {
      if (ticket.outcome === undefined)
        ticket.outcome = unknown.parse({
          ...baseIdentity(ticket.reservation),
          kind: "unknown",
          ticketId: ticket.reservation.ticketId,
          reason: "recovered-unconfirmed",
        });
    }
    this.#pools.set(rootId, pool);
    return pool;
  }

  #append(rootId: string, record: Fact): void {
    try {
      this.bus.appendEvidence(rootId, JSON.stringify(record));
    } catch (error) {
      this.#failure = error;
      throw error;
    }
  }
  #reserve(
    rootId: string,
    taskId: string,
    requestedPurpose: BudgetPurpose,
    bound: Pick<BoundModel, "provider" | "model" | "wire">,
    amounts: Pick<
      Reservation,
      "request" | "inputEstimate" | "reservedInput" | "reservedOutput" | "opaqueReserved" | "policy"
    >,
  ): ModelBudgetTicket {
    this.#ready();
    if (this.#root(taskId) !== rootId)
      throw new ConfigError("模型预算scope不属于原root，未发送请求");
    const pool = this.#pool(rootId);
    const record = reservation.parse({
      source,
      version: 1,
      rootId,
      taskId,
      kind: "reserve",
      ticketId: randomUUID(),
      purpose: requestedPurpose,
      provider: bound.provider,
      model: bound.model,
      wire: bound.wire,
      ...amounts,
    });
    const snapshot = this.snapshot(rootId);
    if (snapshot.admissionClosed || held(record) > snapshot.availableTokens)
      throw new ModelBudgetError(snapshot, held(record));
    this.#append(rootId, record);
    applyBudgetFact(pool, record);
    const finish = (outcome: Settlement | z.infer<typeof unknown>): void => {
      if (pool.tickets.get(record.ticketId)?.outcome !== undefined) return;
      if (outcome.kind === "settle") {
        if (record.request !== "model") throw new ConfigError("搜索无token实报，不能伪报结算");
        checkBudgetSettlement(pool, record, outcome);
      }
      this.#append(rootId, outcome);
      applyBudgetFact(pool, outcome);
      this.#notify();
    };
    return Object.freeze({
      id: record.ticketId,
      settle: (inputTokens: number, outputTokens: number, rawUsage: Record<string, unknown>) =>
        finish(
          settled.parse({
            ...baseIdentity(record),
            kind: "settle",
            ticketId: record.ticketId,
            inputTokens,
            outputTokens,
            rawUsage: structuredClone(rawUsage),
          }),
        ),
      unknown: (reason: UnknownReason, rawUsage?: Record<string, unknown>) =>
        finish(
          unknown.parse({
            ...baseIdentity(record),
            kind: "unknown",
            ticketId: record.ticketId,
            reason,
            ...(rawUsage === undefined ? {} : { rawUsage: structuredClone(rawUsage) }),
          }),
        ),
    });
  }
}

function baseIdentity(record: Reservation) {
  return { source, version: 1 as const, rootId: record.rootId, taskId: record.taskId };
}
