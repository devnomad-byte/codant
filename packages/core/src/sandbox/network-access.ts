/** One trusted daemon network owner; environment values never grant access. */
import { createHash, randomUUID } from "node:crypto";
import { createNetworkPolicy } from "./network-policy.js";
import type { NetworkPolicyInput, NormalizedNetworkPolicy } from "./network-policy.js";
import { HttpConnectProxy } from "./network-proxy.js";
import type { ProxyEvent } from "./network-proxy.js";
import { SandboxNetworkBinding } from "./sandbox-network.js";
import { NetworkDns } from "./network-dns.js";
import { NetworkGet } from "./network-get.js";
import type { NetworkGetOptions, NetworkGetResponse } from "./network-get.js";

export type NetworkAccessState =
  "pending" | "ready" | "failed" | "closing" | "close_failed" | "closed";
export interface NetworkAccessSnapshot {
  readonly ownerId: string;
  readonly policyId: string;
  readonly state: NetworkAccessState;
  readonly port: number;
  readonly clients: number;
  readonly upstreams: number;
  readonly pendingDns: number;
  readonly unconfirmedResources: boolean;
}
export interface NetworkCommandCapability {
  readonly platform: "linux" | "darwin" | "win32" | "other";
  readonly availability: "runtime_dependent" | "unavailable";
  readonly reason:
    | "linux_native_required"
    | "seatbelt_required"
    | "windows_native_required"
    | "platform_unavailable";
}

/** Created by the trusted runtime assembler and shared unchanged by its consumers. */
export class NetworkAccess {
  readonly source: string;
  readonly ownerId: string;
  readonly policyId: string;
  readonly binding: SandboxNetworkBinding;
  /** The original listen promise, including its original rejection. */
  readonly ready: Promise<number>;
  readonly #policy: NormalizedNetworkPolicy;
  readonly #proxy: HttpConnectProxy | undefined;
  readonly #dns: NetworkDns;
  readonly #get: NetworkGet;
  #state: NetworkAccessState;
  #failure: unknown;
  #closeFailure: unknown;
  #draining: Promise<void> | undefined;

  constructor(
    input: NetworkPolicyInput,
    source: string,
    authorize: () => void,
    onEvent?: (event: ProxyEvent) => void,
  ) {
    if (typeof source !== "string" || source.length === 0 || typeof authorize !== "function")
      throw new Error("网络出口缺少可信配置来源或原授权主体");
    this.#policy = createNetworkPolicy({ ...input, mode: input.mode ?? "off" });
    const ownedInput = Object.freeze({
      mode: this.#policy.mode,
      allowedDomains: Object.freeze([...(input.allowedDomains ?? [])]),
      deniedDomains: Object.freeze([...(input.deniedDomains ?? [])]),
    });
    this.source = source;
    this.ownerId = randomUUID();
    this.policyId = createHash("sha256")
      .update(
        JSON.stringify([
          "codant-network-policy-v1",
          this.#policy.mode,
          this.#policy.allowed,
          this.#policy.denied,
        ]),
      )
      .digest("hex");
    this.#state = this.#policy.mode === "proxy" ? "pending" : "ready";
    this.#dns = new NetworkDns(this.#policy);
    this.#proxy =
      this.#policy.mode === "proxy"
        ? new HttpConnectProxy({
            policy: ownedInput,
            dns: this.#dns,
            ...(onEvent === undefined ? {} : { onEvent }),
          })
        : undefined;
    this.#get = new NetworkGet(
      this.#policy,
      this.#dns,
      () => this.assertCurrent(),
      () => this.#proxy?.port ?? 0,
      onEvent,
    );
    this.binding = new SandboxNetworkBinding(
      ownedInput,
      () => {
        this.#assertAdmission();
        authorize();
      },
      this.#proxy,
    );
    if (JSON.stringify(this.binding.policy) !== JSON.stringify(this.#policy))
      throw new Error("网络出口配置在捕获期间改变");
    this.ready = this.#proxy?.listen() ?? Promise.resolve(0);
    void this.ready.then(
      () => {
        if (this.#state === "pending") this.#state = "ready";
      },
      (cause: unknown) => {
        this.#failure ??= cause;
        if (this.#state === "pending") this.#state = "failed";
      },
    );
    Object.freeze(this);
  }

  get policy(): NormalizedNetworkPolicy {
    return this.#policy;
  }
  /** Reports platform prerequisites without probing or claiming an installed sandbox. */
  get commandCapability(): NetworkCommandCapability {
    const platform =
      process.platform === "linux" || process.platform === "darwin" || process.platform === "win32"
        ? process.platform
        : "other";
    const supported =
      (platform === "linux" || platform === "darwin" || platform === "win32") &&
      (process.arch === "x64" || process.arch === "arm64");
    return Object.freeze({
      platform,
      availability: supported ? "runtime_dependent" : "unavailable",
      reason: !supported
        ? "platform_unavailable"
        : platform === "win32"
          ? "windows_native_required"
          : platform === "linux"
            ? "linux_native_required"
            : "seatbelt_required",
    });
  }
  /** Legacy callers receive the exact owned proxy, never a replacement. */
  get proxy(): HttpConnectProxy | undefined {
    return this.#proxy;
  }
  get state(): NetworkAccessState {
    if (this.#state !== "ready") return this.#state;
    return this.binding.unconfirmedResources ||
      this.#get.unconfirmedResources ||
      (this.#proxy !== undefined && this.#proxy.snapshot.state !== "ready")
      ? "failed"
      : "ready";
  }
  /** Host-only causes; status projections must not expose their raw text. */
  get failure(): unknown {
    const causes = [
      ...new Set([
        this.#failure,
        this.#closeFailure,
        this.binding.failure,
        this.#proxy?.failure,
        this.#dns.failure,
        this.#get.failure,
      ]),
    ].filter((cause) => cause !== undefined);
    return causes.length > 1 ? new AggregateError(causes, "原网络出口保留失败原因") : causes[0];
  }
  get snapshot(): NetworkAccessSnapshot {
    const proxy = this.#proxy?.snapshot;
    return Object.freeze({
      ownerId: this.ownerId,
      policyId: this.policyId,
      state: this.state,
      port: proxy?.port ?? 0,
      clients: proxy?.clients ?? 0,
      upstreams: (proxy?.upstreams ?? 0) + this.#get.active,
      pendingDns: this.#dns.pending,
      unconfirmedResources: this.binding.unconfirmedResources || this.#get.unconfirmedResources,
    });
  }
  #assertAdmission(): void {
    if (this.state !== "ready") throw new Error("原网络出口未就绪、已撤准入或存在未确认资源");
  }
  assertCurrent(): void {
    this.binding.assertCurrent();
  }

  /** The same trusted owner authorizes tools independently of OS command prerequisites. */
  get(url: string, options: NetworkGetOptions): Promise<NetworkGetResponse> {
    this.assertCurrent();
    return this.#get.open(url, options);
  }

  /** Revoke synchronously before stopping any business or awaiting physical close. */
  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closing";
    const failures: unknown[] = [];
    for (const stop of [
      () => this.#get.close(),
      () => this.#dns.close(),
      () => this.#proxy?.close(),
    ]) {
      try {
        stop();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length > 0) {
      const cause =
        failures.length === 1 ? failures[0] : new AggregateError(failures, "原网络撤准入失败");
      this.#failure ??= cause;
      this.#closeFailure = cause;
      this.#state = "close_failed";
      throw cause;
    }
  }
  /** Only the original binding, FD capabilities, proxy and DNS are reconfirmed. */
  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    let closeFailure: unknown;
    try {
      this.close();
    } catch (cause) {
      closeFailure = cause;
    }
    const original = Promise.allSettled([
      this.binding.drain(),
      this.#get.drain(),
      this.#dns.drain(),
    ]).then((results) => {
      const failures = results
        .filter((r) => r.status === "rejected")
        .map((r) => r.reason as unknown);
      if (closeFailure !== undefined) failures.unshift(closeFailure);
      if (failures.length === 0) {
        this.#state = "closed";
        return;
      }
      const failure = new AggregateError(failures, "原网络出口关闭未确认");
      this.#failure ??= failure;
      this.#closeFailure = failure;
      this.#state = "close_failed";
      throw failure;
    });
    this.#draining = original;
    const settled = (): void => {
      if (this.#draining === original) this.#draining = undefined;
    };
    void original.then(settled, settled);
    return original;
  }
}
