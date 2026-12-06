import type { CapacityAvailability } from "./capacity-window.js";
import type { ModelFailure } from "./types.js";
import type { CapacityStoredGroup } from "./capacity-state.js";
import type { CapacityAdaptiveView } from "./capacity-view.js";

export type CapacityAdmission =
  CapacityAvailability | { readonly status: "reject"; readonly reason: "AUTH" | "QUOTA" };
const ticketBrand: unique symbol = Symbol("capacity-feedback");
export interface CapacityFeedbackTicket {
  readonly [ticketBrand]: true;
}
interface Entry {
  readonly epoch: object;
  readonly reduction: object;
  failure: "none" | "ordinary" | "congestion" | "hard";
  failedAt: number | undefined;
  blockEpoch: object | undefined;
  readonly authorization: object | undefined;
}

/** Shared feedback follows the original group, including retired configuration generations. */
export class CapacityAdaptive {
  readonly #active = new Map<CapacityFeedbackTicket, Entry>();
  #limit: number;
  #effective: number;
  #epoch = {};
  #reduction = {};
  #notBefore = 0;
  #healthySince = 0;
  #failures = 0;
  #cooling = false;
  #probe: CapacityFeedbackTicket | undefined;
  #blocked: "AUTH" | "QUOTA" | undefined;
  #blockEpoch = {};
  #blockRevision = 0n;
  #manualProbe:
    { authorization: object; epoch: object; block: object; healthy: boolean } | undefined;
  #blockedReason: CapacityStoredGroup["blockedReason"];
  #cooldownReason: NonNullable<CapacityStoredGroup["cooldown"]>["reason"] = "transient-failures";

  constructor(limit: number, initial = limit) {
    this.#limit = limit;
    this.#effective = Math.min(limit, initial);
  }

  updateLimit(limit: number): void {
    this.#limit = limit;
    this.#effective = Math.min(this.#effective, limit);
  }

  get hasDebt(): boolean {
    return this.#active.size > 0 || this.#cooling || this.#blocked !== undefined;
  }

  snapshot(now: number): CapacityAdaptiveView {
    return Object.freeze({
      effectiveConcurrency: this.#effective,
      blockedReason: this.#blockedReason ?? null,
      blockRevision: this.#blocked === undefined ? null : this.#blockRevision.toString(),
      cooldown: this.#cooling
        ? Object.freeze({
            reason: this.#cooldownReason,
            phase: now < this.#notBefore ? ("cooling" as const) : ("half-open" as const),
            notBeforeMonoMs: Number.isFinite(this.#notBefore) ? this.#notBefore : null,
            probeActive: this.#probe !== undefined,
          })
        : null,
    });
  }

  persistent(): Pick<CapacityStoredGroup, "blockedReason" | "cooldown"> {
    return {
      ...(this.#blockedReason === undefined ? {} : { blockedReason: this.#blockedReason }),
      ...(this.#cooling
        ? {
            cooldown: {
              reason: this.#cooldownReason,
              notBefore: Number.isFinite(this.#notBefore) ? this.#notBefore : null,
            },
          }
        : {}),
    };
  }

  restore(state: CapacityStoredGroup, now: number): void {
    this.#blockedReason = state.blockedReason;
    this.#blocked =
      state.blockedReason === undefined
        ? undefined
        : state.blockedReason === "authentication"
          ? "AUTH"
          : "QUOTA";
    this.#cooling = state.cooldown !== undefined;
    this.#notBefore = state.cooldown?.notBefore ?? (this.#cooling ? Infinity : 0);
    this.#cooldownReason = state.cooldown?.reason ?? "transient-failures";
    this.#healthySince = now;
    if (this.#blocked !== undefined) this.#blockRevision += 1n;
  }

  beginProbe(revision: string): object {
    if (
      this.#blocked === undefined ||
      revision !== this.#blockRevision.toString() ||
      this.#manualProbe !== undefined
    )
      throw new RangeError("原阻断版本已改变或已有恢复探测");
    const authorization = Object.freeze({});
    this.#manualProbe = {
      authorization,
      epoch: this.#epoch,
      block: this.#blockEpoch,
      healthy: false,
    };
    return authorization;
  }

  validProbe(authorization: object): boolean {
    return (
      this.#manualProbe?.authorization === authorization &&
      this.#manualProbe.block === this.#blockEpoch
    );
  }

  completeProbe(authorization: object, success: boolean, now: number): boolean {
    const probe = this.#manualProbe;
    if (probe?.authorization !== authorization) return false;
    this.#manualProbe = undefined;
    if (
      !success ||
      !probe.healthy ||
      probe.epoch !== this.#epoch ||
      probe.block !== this.#blockEpoch
    )
      return false;
    this.#blocked = this.#blockedReason = undefined;
    this.#effective = 1;
    this.#cooling = false;
    this.#failures = 0;
    this.#healthySince = now;
    this.#epoch = {};
    this.#reduction = {};
    return true;
  }

  query(now: number, held?: CapacityFeedbackTicket, authorization?: object): CapacityAdmission {
    const permit =
      authorization ?? (held === undefined ? undefined : this.#active.get(held)?.authorization);
    if (this.#blocked !== undefined && (permit === undefined || !this.validProbe(permit)))
      return { status: "reject", reason: this.#blocked };
    if (this.#cooling) {
      if (now < this.#notBefore) return { status: "wait", retryAt: this.#notBefore };
      if (this.#probe !== undefined && this.#probe !== held)
        return { status: "wait", retryAt: Infinity };
      if (held !== undefined && this.#probe !== held) return { status: "wait", retryAt: now };
    }
    if (held === undefined && this.#active.size >= this.#effective)
      return { status: "wait", retryAt: Infinity };
    return { status: "ready" };
  }

  hold(now: number, authorization?: object): CapacityFeedbackTicket {
    if (this.query(now, undefined, authorization).status !== "ready")
      throw new RangeError("共享容量尚不能授予请求");
    const ticket = Object.freeze({ [ticketBrand]: true as const });
    this.#active.set(ticket, {
      epoch: this.#epoch,
      reduction: this.#reduction,
      failure: "none",
      failedAt: undefined,
      blockEpoch: undefined,
      authorization,
    });
    if (this.#cooling) this.#probe = ticket;
    return ticket;
  }

  failure(
    ticket: CapacityFeedbackTicket,
    failure: ModelFailure,
    delayMs: number,
    now: number,
  ): void {
    const entry = this.#active.get(ticket);
    if (entry === undefined) return;
    if (failure.code === "AUTH" || failure.code === "QUOTA") {
      const reason =
        failure.code === "AUTH"
          ? "authentication"
          : failure.reason === "balance" || failure.reason === "expired"
            ? failure.reason
            : "quota";
      if (entry.failure === "hard") {
        if (entry.blockEpoch === this.#blockEpoch) {
          this.#blocked = failure.code;
          this.#blockedReason = reason;
        }
        return;
      }
      entry.failure = "hard";
      entry.blockEpoch = this.#blockEpoch = {};
      this.#blockRevision += 1n;
      this.#blocked = failure.code;
      this.#blockedReason = reason;
      this.#epoch = {};
      return;
    }
    if (entry.failure === "hard") return;
    const congestion = failure.code === "RATE_LIMIT" || failure.reason === "overloaded";
    const ordinary = ["SERVER", "TIMEOUT", "TRANSPORT"].includes(failure.code);
    if (!congestion && !ordinary) return;
    entry.failedAt ??= now;
    if (congestion || this.#cooling) {
      const wait = failure.retryAfterUnbounded ? Infinity : (failure.retryAfterMs ?? delayMs);
      this.#notBefore = Math.max(this.#notBefore, entry.failedAt + wait);
    }
    if (entry.failure === "congestion" || (!congestion && entry.failure === "ordinary")) return;
    this.#healthySince = now;
    if (congestion) {
      this.#cooldownReason = failure.code === "RATE_LIMIT" ? "rate-limit" : "overloaded";
      if (entry.reduction === this.#reduction) {
        this.#effective = Math.max(1, Math.floor(this.#effective / 2));
        this.#reduction = {};
      }
      entry.failure = "congestion";
    } else {
      entry.failure = "ordinary";
      this.#failures = Math.min(3, this.#failures + 1);
      if (this.#failures < 3) return;
      if (!this.#cooling) this.#cooldownReason = "transient-failures";
      const wait = failure.retryAfterUnbounded ? Infinity : (failure.retryAfterMs ?? delayMs);
      this.#notBefore = Math.max(this.#notBefore, entry.failedAt + wait);
    }
    this.#cooling = true;
    this.#epoch = {};
  }

  finish(ticket: CapacityFeedbackTicket, now: number, success: boolean): void {
    const entry = this.#active.get(ticket);
    if (entry === undefined) return;
    this.#active.delete(ticket);
    const probe = this.#probe === ticket;
    if (probe) this.#probe = undefined;
    if (
      entry.authorization !== undefined &&
      this.#manualProbe?.authorization === entry.authorization
    )
      this.#manualProbe.healthy =
        success && entry.failure === "none" && entry.epoch === this.#epoch;
    if (!success || entry.failure !== "none" || entry.epoch !== this.#epoch || this.#blocked)
      return;
    this.#failures = 0;
    if (this.#cooling) {
      if (!probe || now < this.#notBefore) return;
      this.#cooling = false;
    }
    if (now - this.#healthySince >= 30_000) {
      this.#effective = Math.min(this.#limit, this.#effective + 1);
      this.#healthySince = now;
    }
  }
}
