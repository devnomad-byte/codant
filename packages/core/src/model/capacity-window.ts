import type { ResolvedCapacityGroup } from "./capacity-config.js";

export type CapacityWindowLimits = Pick<
  ResolvedCapacityGroup,
  "maxConcurrency" | "rpm" | "tpm" | "inputTpm" | "outputTpm"
>;
export interface CapacityTokens {
  readonly input: number;
  readonly output: number;
}
export type CapacityDemand =
  | ({ readonly kind: "tokens" } & CapacityTokens)
  | { readonly kind: "unknown" }
  | { readonly kind: "token-free" };
export type CapacityAvailability =
  | { readonly status: "ready" }
  | { readonly status: "wait"; readonly retryAt: number }
  | { readonly status: "reject"; readonly reason: "unknown-tokens" | "request-too-large" };

const ticketBrand: unique symbol = Symbol("capacity-window-ticket");
export interface CapacityWindowTicket {
  readonly [ticketBrand]: true;
}
interface Totals {
  rpm: bigint;
  input: bigint;
  output: bigint;
  unknown: bigint;
  unmetered: bigint;
}
interface Entry extends Totals {
  sent: boolean;
  readonly tokenFree: boolean;
}
interface Bucket extends Totals {
  readonly expiresAt: number;
}

function empty(): Totals {
  return { rpm: 0n, input: 0n, output: 0n, unknown: 0n, unmetered: 0n };
}
function add(target: Totals, value: Totals, sign = 1n): void {
  target.rpm += sign * value.rpm;
  target.input += sign * value.input;
  target.output += sign * value.output;
  target.unknown += sign * value.unknown;
  target.unmetered += sign * value.unmetered;
}
function tokens(value: CapacityTokens): Pick<Totals, "input" | "output"> {
  if (
    !Number.isSafeInteger(value.input) ||
    value.input < 0 ||
    !Number.isSafeInteger(value.output) ||
    value.output < 0
  )
    throw new RangeError("容量token用量须为非负安全整数");
  return { input: BigInt(value.input), output: BigInt(value.output) };
}
function demandTotals(demand: CapacityDemand): Totals {
  if (demand.kind === "tokens") return { ...empty(), ...tokens(demand) };
  if (demand.kind === "token-free") return empty();
  if (demand.kind === "unknown") return { ...empty(), unknown: 1n, unmetered: 1n };
  throw new RangeError("容量请求计量种类无效");
}

/** One group's bounded ledger. The owner coordinates atomic multi-group admission. */
export class CapacityWindow {
  #limits: CapacityWindowLimits;
  readonly #buckets = new Map<number, Bucket>();
  readonly #active = new Map<CapacityWindowTicket, Entry>();
  #now = 0;
  #nextSendAt = 0;

  constructor(limits: CapacityWindowLimits) {
    this.#limits = this.#validatedLimits(limits);
  }

  /** Read-only preflight used after a reentrant host permission check. */
  get monotonicTime(): number {
    return this.#now;
  }

  canMarkSent(ticket: CapacityWindowTicket, now: number): boolean {
    const entry = this.#active.get(ticket);
    if (
      entry === undefined ||
      entry.sent ||
      !Number.isFinite(now) ||
      now < this.#now ||
      now > Number.MAX_SAFE_INTEGER - 61_000
    )
      return false;
    const id = Math.floor(now / 1_000);
    if ((this.#buckets.get(id)?.expiresAt ?? 0) > now) return true;
    let retained = 0;
    for (const bucket of this.#buckets.values()) if (bucket.expiresAt > now) retained++;
    return retained < 61;
  }

  /** Changes future admission only; granted tickets, spacing and debts remain owned. */
  updateLimits(limits: CapacityWindowLimits): void {
    this.#limits = this.#validatedLimits(limits);
  }

  /** Retired groups cannot be collected while any original request or rate fact remains. */
  hasDebt(now: number): boolean {
    this.#advance(now);
    return this.#active.size > 0 || this.#buckets.size > 0 || this.#nextSendAt > now;
  }

  #validatedLimits(limits: CapacityWindowLimits): CapacityWindowLimits {
    for (const value of [
      limits.maxConcurrency,
      limits.rpm,
      limits.tpm,
      limits.inputTpm,
      limits.outputTpm,
    ]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
        throw new RangeError("容量限额须为正安全整数");
    }
    if (!Number.isSafeInteger(limits.maxConcurrency) || limits.maxConcurrency > 64)
      throw new RangeError("容量并发须为1至64");
    return Object.freeze({ ...limits });
  }

  #advance(now: number): void {
    if (!Number.isFinite(now) || now < this.#now || now > Number.MAX_SAFE_INTEGER - 61_000)
      throw new RangeError("容量时钟须为有限非倒退的单调毫秒数");
    this.#now = now;
    for (const [id, bucket] of this.#buckets) if (bucket.expiresAt <= now) this.#buckets.delete(id);
  }

  #bucket(now: number): Bucket {
    const id = Math.floor(now / 1_000);
    let bucket = this.#buckets.get(id);
    if (bucket === undefined) {
      if (this.#buckets.size >= 61) throw new RangeError("容量窗口桶数量超过上限");
      bucket = { ...empty(), expiresAt: (id + 1) * 1_000 + 60_000 };
      this.#buckets.set(id, bucket);
    }
    return bucket;
  }

  #fits(total: Totals, tokenFree = false): boolean {
    const limits = this.#limits;
    return (
      (limits.rpm === undefined || total.rpm <= BigInt(limits.rpm)) &&
      (tokenFree ||
        ((limits.tpm === undefined || total.input + total.output <= BigInt(limits.tpm)) &&
          (limits.inputTpm === undefined || total.input <= BigInt(limits.inputTpm)) &&
          (limits.outputTpm === undefined || total.output <= BigInt(limits.outputTpm)) &&
          (total.unmetered === 0n || !this.#hasTokenLimit())))
    );
  }

  #hasTokenLimit(): boolean {
    return (
      this.#limits.tpm !== undefined ||
      this.#limits.inputTpm !== undefined ||
      this.#limits.outputTpm !== undefined
    );
  }

  query(demand: CapacityDemand, now: number): CapacityAvailability {
    this.#advance(now);
    const total = demandTotals(demand);
    const tokenFree = demand.kind === "token-free";
    if (total.unmetered > 0n && this.#hasTokenLimit())
      return { status: "reject", reason: "unknown-tokens" };
    total.rpm = 1n;
    if (!this.#fits(total, tokenFree)) return { status: "reject", reason: "request-too-large" };
    if (this.#active.size >= this.#limits.maxConcurrency || this.#active.size >= 64)
      return { status: "wait", retryAt: Infinity };
    for (const entry of this.#active.values()) {
      add(total, entry);
      // A held request reserves the next send position without recording a sent RPM.
      if (!entry.sent && this.#limits.rpm !== undefined)
        return { status: "wait", retryAt: Infinity };
    }
    if (!this.#fits(total, tokenFree)) return { status: "wait", retryAt: Infinity };
    for (const bucket of this.#buckets.values()) add(total, bucket);
    let retryAt = this.#limits.rpm === undefined ? now : Math.max(now, this.#nextSendAt);
    if (!this.#fits(total, tokenFree)) {
      for (const bucket of this.#buckets.values()) {
        add(total, bucket, -1n);
        retryAt = Math.max(retryAt, bucket.expiresAt);
        if (this.#fits(total, tokenFree)) break;
      }
    }
    return retryAt <= now ? { status: "ready" } : { status: "wait", retryAt };
  }

  /** Synchronous hold follows the owner's all-group query; failed acquisition rolls back holds. */
  hold(demand: CapacityDemand, now: number): CapacityWindowTicket | undefined {
    if (this.query(demand, now).status !== "ready") return undefined;
    const ticket = Object.freeze({ [ticketBrand]: true as const });
    this.#active.set(ticket, {
      ...demandTotals(demand),
      sent: false,
      tokenFree: demand.kind === "token-free",
    });
    return ticket;
  }

  markSent(ticket: CapacityWindowTicket, now: number): boolean {
    this.#advance(now);
    const entry = this.#active.get(ticket);
    if (entry === undefined || entry.sent) return false;
    this.#bucket(now).rpm += 1n;
    entry.sent = true;
    if (this.#limits.rpm !== undefined) {
      const start = Math.max(this.#nextSendAt, now);
      const next = start + Math.max(60_000 / this.#limits.rpm, Number.EPSILON * Math.max(start, 1));
      this.#nextSendAt = next <= Number.MAX_SAFE_INTEGER ? next : Infinity;
    }
    return true;
  }

  refundUnsent(ticket: CapacityWindowTicket): boolean {
    const entry = this.#active.get(ticket);
    if (entry === undefined || entry.sent) return false;
    return this.#active.delete(ticket);
  }

  /** Only the original physical owner may finish after read/cancel completion is confirmed. */
  finish(ticket: CapacityWindowTicket, now: number, actual?: CapacityTokens): boolean {
    this.#advance(now);
    const entry = this.#active.get(ticket);
    if (entry === undefined || !entry.sent) return false;
    const settled =
      actual === undefined
        ? { ...entry, unknown: entry.tokenFree ? 0n : 1n }
        : { ...empty(), ...tokens(actual) };
    add(this.#bucket(now), settled);
    this.#active.delete(ticket);
    return true;
  }

  /** BigInt fields are exact local reservations/debts, not provider billing or wire DTOs. */
  snapshot(now: number): {
    readonly held: number;
    readonly sent: number;
    readonly rpmUsed: bigint;
    readonly inputTokens: bigint;
    readonly outputTokens: bigint;
    readonly unknownRequests: bigint;
    readonly bucketCount: number;
    readonly nextChangeMonoMs: number | null;
  } {
    this.#advance(now);
    return this.view(now);
  }

  /** Observation filters elapsed buckets without advancing the admission ledger's clock. */
  view(now: number): ReturnType<CapacityWindow["snapshot"]> {
    const total = empty();
    const buckets = [...this.#buckets.values()].filter((bucket) => bucket.expiresAt > now);
    let held = 0;
    for (const entry of this.#active.values()) {
      add(total, entry);
      if (!entry.sent) held += 1;
    }
    for (const bucket of buckets) add(total, bucket);
    const nextChange = Math.min(
      this.#nextSendAt > now ? this.#nextSendAt : Infinity,
      ...buckets.map((bucket) => bucket.expiresAt),
    );
    return Object.freeze({
      held,
      sent: this.#active.size - held,
      rpmUsed: total.rpm,
      inputTokens: total.input,
      outputTokens: total.output,
      unknownRequests: total.unknown,
      bucketCount: buckets.length,
      nextChangeMonoMs: Number.isFinite(nextChange) ? nextChange : null,
    });
  }
}
