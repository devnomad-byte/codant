import type { NetworkLogRecord } from "./log-protocol.js";
/** Bounded decision audit on the daemon's original stderr; no payload or task guess. */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { normalizeNetworkHost } from "@codant/core/sandbox";
import type { NetworkAccess, ProxyEvent } from "@codant/core/sandbox";
import { redactEventText } from "./event-redaction.js";

const reasons = new Set([
  "off",
  "full",
  "allowed",
  "not_allowed",
  "denied_rule",
  "invalid_target",
  "invalid_port",
  "self_proxy",
  "forbidden_address",
  "private_address",
  "denied_address",
  "invalid_address",
  "closing",
  "dns_capacity",
  "dns_timeout",
  "dns_candidates",
  "header_count",
  "host_header",
  "connect_authority",
  "http_target",
  "host_conflict",
  "tunnel_bytes",
  "upstream_unavailable",
]);
interface PendingWrite {
  readonly confirmation: Promise<void>;
  readonly confirm: () => void;
  readonly summaryDrops: number;
  returned: boolean;
  callbackDone: boolean;
  blocked: boolean;
  drained: boolean;
  failed: boolean;
  errorExpected: boolean;
  errorObserved: boolean;
}
export interface NetworkDecisionLogSnapshot {
  readonly state: "ready" | "pending" | "failed" | "closing" | "close_failed" | "closed";
  /** Successful original callbacks, including drop summaries, confirmed through backpressure. */
  readonly confirmed: number;
  readonly dropped: number;
  readonly pending: boolean;
  readonly reason: "none" | "write_failed" | "write_unconfirmed";
}

/** One original write at a time. While it is pending, events are counted and never queued. */
export class NetworkDecisionLog {
  readonly #identity: {
    readonly ownerId: string;
    readonly policyId: string;
    readonly source: string;
  };
  #state: "open" | "closing" | "close_failed" | "closed" = "open";
  #pending: PendingWrite | undefined;
  #draining: Promise<void> | undefined;
  #failure: unknown;
  #closeFailure: unknown;
  #confirmed = 0;
  #dropped = 0;
  #unreported = 0;
  #windowAt = performance.now();
  #issued = 0;
  #summaryAt = this.#windowAt - 1000;

  constructor(
    owner: Pick<NetworkAccess, "ownerId" | "policyId" | "source">,
    private readonly sink?: (
      record: Omit<NetworkLogRecord, "version" | "runtimeId" | "source">,
    ) => void,
  ) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        owner.ownerId,
      ) ||
      !/^[0-9a-f]{64}$/.test(owner.policyId) ||
      typeof owner.source !== "string" ||
      owner.source.length === 0 ||
      Buffer.byteLength(owner.source) > 32768
    )
      throw new Error("网络日志缺少原网络身份或可信配置来源");
    this.#identity = Object.freeze({
      ownerId: owner.ownerId,
      policyId: owner.policyId,
      source: "user-config:" + createHash("sha256").update(owner.source).digest("hex"),
    });
    process.stderr.on("error", this.#onError);
    process.stderr.on("drain", this.#onDrain);
    Object.freeze(this);
  }

  get ownerId(): string {
    return this.#identity.ownerId;
  }
  get policyId(): string {
    return this.#identity.policyId;
  }

  get snapshot(): NetworkDecisionLogSnapshot {
    return Object.freeze({
      state:
        this.#state !== "open"
          ? this.#state
          : this.#failure !== undefined
            ? "failed"
            : this.#pending
              ? "pending"
              : "ready",
      confirmed: this.#confirmed,
      dropped: this.#dropped,
      pending: this.#pending !== undefined,
      reason:
        this.#state === "close_failed" ||
        (this.#pending !== undefined && this.#closeFailure !== undefined)
          ? "write_unconfirmed"
          : this.#failure !== undefined
            ? "write_failed"
            : "none",
    });
  }
  /** Original host-only causes; wire diagnostics use only snapshot.reason. */
  get failure(): unknown {
    return this.#failure !== undefined &&
      this.#closeFailure !== undefined &&
      this.#failure !== this.#closeFailure
      ? new AggregateError([this.#failure, this.#closeFailure], "原网络日志写入及确认失败")
      : (this.#failure ?? this.#closeFailure);
  }
  #drop(): void {
    this.#dropped = Math.min(Number.MAX_SAFE_INTEGER, this.#dropped + 1);
    this.#unreported = Math.min(Number.MAX_SAFE_INTEGER, this.#unreported + 1);
  }

  record(event: ProxyEvent): void {
    if (this.#state !== "open" || this.#failure !== undefined || this.#pending !== undefined) {
      this.#drop();
      return;
    }
    try {
      if (
        typeof event.host !== "string" ||
        event.host.length > 1024 ||
        !Number.isInteger(event.port) ||
        event.port < 1 ||
        event.port > 65535 ||
        (event.decision !== "allow" && event.decision !== "deny") ||
        typeof event.reason !== "string" ||
        event.reason.length > 64 ||
        !reasons.has(event.reason)
      ) {
        this.#drop();
        return;
      }
      let normalized: string;
      try {
        normalized = normalizeNetworkHost(event.host);
      } catch {
        this.#drop();
        return;
      }
      if (normalized !== event.host) {
        this.#drop();
        return;
      }
      const now = performance.now();
      if (now - this.#windowAt >= 1000) {
        this.#windowAt = now;
        this.#issued = 0;
      }
      if (this.#unreported > 0 && now - this.#summaryAt >= 1000) {
        const dropped = this.#unreported;
        this.#summaryAt = now;
        this.#write({ kind: "network_decision_dropped", at: Date.now(), dropped }, dropped);
        this.#drop();
        return;
      }
      if (this.#issued >= 64) {
        this.#drop();
        return;
      }
      const host = redactEventText(normalized);
      const line = this.#line({
        kind: "network_decision",
        at: Date.now(),
        host,
        port: event.port,
        decision: event.decision,
        reason: event.reason,
      });
      if (Buffer.byteLength(line) > 2048) {
        this.#drop();
        return;
      }
      this.#issued++;
      this.#writeLine(line, 0);
    } catch (cause) {
      this.#failure ??= cause;
      this.#drop();
    }
  }
  #line(facts: Record<string, unknown>): string {
    return (
      JSON.stringify({
        ...this.#identity,
        taskId: "unknown",
        agentId: "unknown",
        generation: "unknown",
        ...facts,
      }) + "\n"
    );
  }
  #write(facts: Record<string, unknown>, summaryDrops: number): void {
    const line = this.#line(facts);
    if (Buffer.byteLength(line) > 2048) throw new Error("网络日志事件超过2KiB预算");
    this.#writeLine(line, summaryDrops);
  }
  #writeLine(line: string, summaryDrops: number): void {
    if (this.sink) {
      try {
        const value = JSON.parse(line) as {
          ownerId: string;
          policyId: string;
          source: string;
          at: number;
          kind: NetworkLogRecord["kind"];
          host?: string;
          port?: number;
          decision?: "allow" | "deny";
          reason?: string;
          dropped?: number;
        };
        this.sink({
          ownerId: value.ownerId,
          policyId: value.policyId,
          configSource: value.source,
          atMs: value.at,
          kind: value.kind,
          taskId: "unknown",
          agentId: "unknown",
          generation: "unknown",
          ...(value.host === undefined ? {} : { host: value.host }),
          ...(value.port === undefined ? {} : { port: value.port }),
          ...(value.decision === undefined ? {} : { decision: value.decision }),
          ...(value.reason === undefined ? {} : { reason: value.reason }),
          ...(value.dropped === undefined ? {} : { dropped: value.dropped }),
        });
      } catch {
        /* The file sink reports its own state; stderr retains its original confirmation. */
      }
    }
    const capability: { confirm?: () => void } = {};
    const confirmation = new Promise<void>((resolve) => {
      capability.confirm = resolve;
    });
    const confirm = capability.confirm;
    if (confirm === undefined) throw new Error("原日志写入缺少确认能力");
    const original: PendingWrite = {
      confirmation,
      confirm,
      summaryDrops,
      returned: false,
      callbackDone: false,
      blocked: false,
      drained: false,
      failed: false,
      errorExpected: false,
      errorObserved: false,
    };
    this.#pending = original;
    try {
      const writable = process.stderr.write(line, "utf8", (error) => {
        if (this.#pending !== original) return;
        original.callbackDone = true;
        if (error) {
          this.#failure ??= error;
          original.failed = true;
          // Node invokes this callback before emitting its error. Keep our handler.
          original.errorExpected = true;
        }
        this.#settle(original);
      });
      original.returned = true;
      original.blocked = !writable;
      this.#settle(original);
    } catch (cause) {
      this.#failure ??= cause;
      original.failed = true;
      original.returned = true;
      original.callbackDone = true;
      this.#settle(original);
    }
  }
  readonly #onError = (cause: unknown): void => {
    this.#failure ??= cause;
    const original = this.#pending;
    if (original === undefined) return;
    original.failed = true;
    original.errorObserved = true;
    this.#settle(original);
  };
  readonly #onDrain = (): void => {
    const original = this.#pending;
    if (original === undefined) return;
    original.drained = true;
    this.#settle(original);
  };
  #settle(original: PendingWrite): void {
    if (
      this.#pending !== original ||
      !original.returned ||
      !original.callbackDone ||
      (original.errorExpected && !original.errorObserved) ||
      (!original.failed && original.blocked && !original.drained)
    )
      return;
    if (!original.failed) {
      this.#confirmed = Math.min(Number.MAX_SAFE_INTEGER, this.#confirmed + 1);
      this.#unreported = Math.max(0, this.#unreported - original.summaryDrops);
    }
    this.#pending = undefined;
    original.confirm();
  }

  close(): void {
    if (this.#state !== "closed") this.#state = "closing";
  }
  /** Resource confirmation never claims that a failed audit write succeeded. */
  drain(): Promise<void> {
    this.close();
    if (this.#draining !== undefined) return this.#draining;
    const original = this.#confirm();
    this.#draining = original;
    const settled = (): void => {
      if (this.#draining === original) this.#draining = undefined;
    };
    void original.then(settled, settled);
    return original;
  }
  async #confirm(): Promise<void> {
    const pending = this.#pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (pending !== undefined) {
        await Promise.race([
          pending.confirmation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("原网络日志写入未确认", { cause: this.#failure })),
              2000,
            );
            timer.unref();
          }),
        ]);
      }
      if (this.#pending !== undefined) throw new Error("原网络日志仍持有未确认写入");
      process.stderr.removeListener("error", this.#onError);
      process.stderr.removeListener("drain", this.#onDrain);
      this.#state = "closed";
    } catch (cause) {
      this.#closeFailure = cause;
      this.#state = "close_failed";
      throw cause;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
