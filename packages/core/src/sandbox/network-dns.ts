/** Policy-bound DNS owner. Logical deadlines never release an unsettled system lookup. */
import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP } from "node:net";
import {
  decideNetworkAddress,
  decideNetworkTarget,
  normalizeNetworkHost,
  type NormalizedNetworkPolicy,
} from "./network-policy.js";

export interface NetworkDestination {
  readonly host: string;
  readonly port: number;
  readonly address: string;
  readonly family: 4 | 6;
}
export class NetworkDnsFailure extends Error {
  constructor(
    readonly reason: string,
    cause?: unknown,
  ) {
    super(`网络目的地不可用（${reason}）`, { cause });
    this.name = "NetworkDnsFailure";
  }
}
export class NetworkDns {
  readonly #policy: NormalizedNetworkPolicy;
  readonly #pending = new Set<Promise<LookupAddress[]>>();
  #closing = false;
  #draining: Promise<void> | undefined;
  #failure: unknown;

  constructor(policy: NormalizedNetworkPolicy) {
    this.#policy = policy;
  }
  get policy(): NormalizedNetworkPolicy {
    return this.#policy;
  }
  get pending(): number {
    return this.#pending.size;
  }
  get failure(): unknown {
    return this.#failure;
  }
  close(): void {
    this.#closing = true;
  }

  async resolve(
    value: string,
    port: number,
    proxyPort: number,
    onPending?: (original: Promise<LookupAddress[]>) => void,
    beforeDispatch?: () => void,
  ): Promise<NetworkDestination> {
    if (this.#closing) throw new NetworkDnsFailure("closing");
    const target = decideNetworkTarget(this.#policy, value, port, proxyPort);
    if (target.decision === "deny") throw new NetworkDnsFailure(target.reason);
    const host = normalizeNetworkHost(value);
    const family = isIP(host);
    if (family === 4 || family === 6) {
      const decision = decideNetworkAddress(this.#policy, host, port, host, proxyPort);
      if (decision.decision === "deny") throw new NetworkDnsFailure(decision.reason);
      return Object.freeze({ host, port, address: host, family });
    }
    if (this.#pending.size >= 8) throw new NetworkDnsFailure("dns_capacity");
    const original = Promise.resolve().then(() => {
      if (this.#closing) throw new NetworkDnsFailure("closing");
      beforeDispatch?.();
      return lookup(host, { all: true, verbatim: true });
    });
    this.#pending.add(original);
    void original.then(
      () => {
        this.#pending.delete(original);
      },
      () => {
        this.#pending.delete(original);
      },
    );
    onPending?.(original);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new NetworkDnsFailure("dns_timeout")), 5000);
      timer.unref();
    });
    try {
      const candidates = await Promise.race([original, deadline]);
      if (this.#closing) throw new NetworkDnsFailure("closing");
      if (candidates.length === 0 || candidates.length > 16)
        throw new NetworkDnsFailure("dns_candidates");
      for (const candidate of candidates) {
        if (
          (candidate.family !== 4 && candidate.family !== 6) ||
          isIP(candidate.address) !== candidate.family
        )
          throw new NetworkDnsFailure("invalid_address");
        const decision = decideNetworkAddress(
          this.#policy,
          host,
          port,
          candidate.address,
          proxyPort,
        );
        if (decision.decision === "deny") throw new NetworkDnsFailure(decision.reason);
      }
      const candidate = candidates[0];
      if (!candidate || (candidate.family !== 4 && candidate.family !== 6))
        throw new NetworkDnsFailure("dns_candidates");
      return Object.freeze({
        host,
        port,
        address: candidate.address,
        family: candidate.family,
      });
    } catch (error) {
      this.#failure ??= error;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  drain(): Promise<void> {
    this.close();
    if (this.#draining) return this.#draining;
    const operation = this.#confirm();
    this.#draining = operation;
    void operation.then(
      () => {
        if (this.#draining === operation) this.#draining = undefined;
      },
      () => {
        if (this.#draining === operation) this.#draining = undefined;
      },
    );
    return operation;
  }
  async #confirm(): Promise<void> {
    if (this.#pending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const failure = new NetworkDnsFailure("dns_close_unconfirmed", this.#failure);
        this.#failure ??= failure;
        reject(failure);
      }, 2000);
      timer.unref();
    });
    try {
      await Promise.race([
        Promise.all(
          [...this.#pending].map((promise) =>
            promise.then(
              () => undefined,
              () => undefined,
            ),
          ),
        ),
        deadline,
      ]);
      if (this.#pending.size !== 0)
        throw new NetworkDnsFailure("dns_close_unconfirmed", this.#failure);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
