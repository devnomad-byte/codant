/** Trusted kernel binding; model/env values alone cannot issue an OS capability. */
import {
  createNetworkPolicy,
  type NetworkPolicyInput,
  type NormalizedNetworkPolicy,
} from "./network-policy.js";
import { HttpConnectProxy } from "./network-proxy.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";

export class SandboxNetworkBinding {
  readonly #policy: NormalizedNetworkPolicy;
  readonly #proxy: HttpConnectProxy | undefined;
  readonly #authorize: () => void;
  readonly #unconfirmed = new Set<LinuxNativeCloseError>();
  #closing = false;
  #firstFailure: unknown;

  /** Called only by the trusted configuration/runtime assembler. */
  constructor(input: NetworkPolicyInput, authorize: () => void, proxy?: HttpConnectProxy) {
    this.#policy = createNetworkPolicy({ ...input, mode: input.mode ?? "off" });
    this.#authorize = authorize;
    this.#proxy = proxy;
    if (typeof authorize !== "function") throw new Error("网络绑定缺少原运行时授权主体");
    if (this.#policy.mode === "proxy") {
      if (
        !(proxy instanceof HttpConnectProxy) ||
        JSON.stringify(proxy.policy) !== JSON.stringify(this.#policy)
      )
        throw new Error("网络绑定与原代理政策不一致");
    } else if (proxy !== undefined) throw new Error("off/full网络模式不能消费代理owner");
    Object.freeze(this);
  }
  get policy(): NormalizedNetworkPolicy {
    return this.#policy;
  }
  get failure(): unknown {
    return this.#firstFailure;
  }
  get unconfirmedResources(): boolean {
    return this.#unconfirmed.size > 0;
  }
  assertCurrent(): void {
    if (this.#closing || this.#unconfirmed.size !== 0)
      throw new Error("原网络owner已关闭或有未确认资源");
    this.#authorize();
    if (this.#proxy) {
      const snapshot = this.#proxy.snapshot;
      if (snapshot.state !== "ready" || snapshot.port < 1 || snapshot.port > 65535)
        throw new Error("原网络代理未就绪，命令未授权派发");
    }
  }
  get proxyPort(): number {
    this.assertCurrent();
    return this.#proxy?.port ?? 0;
  }
  get environment(): Readonly<Record<string, string>> {
    this.assertCurrent();
    return this.#proxy ? Object.freeze(this.#proxy.envOverrides()) : Object.freeze({});
  }
  retainNativeFailure(cause: unknown): void {
    const pending: unknown[] = [cause];
    for (let examined = 0; pending.length > 0 && examined < 32; examined++) {
      const next = pending.pop();
      if (next instanceof LinuxNativeCloseError) {
        this.#unconfirmed.add(next);
        this.#firstFailure ??= cause;
      } else if (next instanceof AggregateError) {
        const errors: readonly unknown[] = next.errors;
        pending.push(...errors.slice(0, 16));
      }
    }
  }
  /** Revokes first; retries only original FD capabilities and original proxy. */
  async drain(): Promise<void> {
    this.#closing = true;
    const failures: unknown[] = [];
    for (const original of this.#unconfirmed) {
      try {
        original.confirmClose();
        this.#unconfirmed.delete(original);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (this.#proxy) {
      try {
        await this.#proxy.drain();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length > 0) {
      this.#firstFailure ??= failures[0];
      throw new AggregateError(failures, "原网络owner关闭未确认");
    }
  }
}
