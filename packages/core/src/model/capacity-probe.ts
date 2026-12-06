import type {
  CapacityBinding,
  CapacityGroupLease,
  CapacityGroupReference,
} from "./capacity-registry.js";
import type { CapacityRegistry } from "./capacity-registry.js";
import { ModelFailure } from "./types.js";
import type { BoundModel, FailureCode } from "./types.js";

export interface CapacityProbeInput {
  readonly alias: string;
  readonly groupId: string;
  readonly configRevision: number;
  readonly blockRevision: string;
  readonly signal?: AbortSignal;
  readonly assertAuthorized?: () => void;
}
export interface CapacityProbeResult {
  readonly status: "recovered" | "failed" | "unknown" | "stale";
  readonly failureCode?: FailureCode;
}
export interface CapacityProbeOperation {
  readonly result: Promise<CapacityProbeResult>;
  readonly settled: Promise<void>;
}
const brand: unique symbol = Symbol("capacity-probe");
export interface CapacityProbePermit {
  readonly [brand]: true;
}
interface Probe {
  readonly binding: CapacityBinding;
  readonly bound: BoundModel;
  readonly revision: number;
  readonly lease: CapacityGroupLease;
  readonly target: CapacityGroupReference;
  readonly authorization: object;
  readonly settled: Promise<void>;
  readonly resolve: () => void;
  readonly assertAuthorized: (() => void) | undefined;
  claimed: boolean;
  sent: boolean;
  physical: boolean;
  logical: boolean | undefined;
  status: CapacityProbeResult["status"] | undefined;
}

export class CapacityProbeStale extends ModelFailure {
  constructor() {
    super("INVALID", "原容量配置或阻断版本已改变，请刷新状态");
  }
}

/** An original bound model, logical request and physical attempt share one opaque permit. */
export class CapacityProbes {
  readonly #probes = new WeakMap<CapacityProbePermit, Probe>();
  constructor(private readonly registry: CapacityRegistry) {}

  prepare(
    binding: CapacityBinding,
    bound: BoundModel,
    input: CapacityProbeInput,
  ): CapacityProbePermit {
    if (this.registry.revision !== input.configRevision || !this.registry.isCurrent(binding))
      throw new CapacityProbeStale();
    const lease = this.registry.pin(binding);
    try {
      const target = this.registry.groups(lease).find((group) => group.id === input.groupId);
      if (target === undefined) throw new RangeError("探测模型不属于目标容量组");
      if (target.adaptive.snapshot(0).blockRevision !== input.blockRevision)
        throw new CapacityProbeStale();
      const authorization = target.adaptive.beginProbe(input.blockRevision);
      let resolve!: () => void;
      const settled = new Promise<void>((done) => {
        resolve = done;
      });
      const permit = Object.freeze({ [brand]: true as const });
      this.#probes.set(permit, {
        binding,
        bound,
        revision: input.configRevision,
        lease,
        target,
        authorization,
        settled,
        resolve,
        assertAuthorized: input.assertAuthorized,
        claimed: false,
        sent: false,
        physical: false,
        logical: undefined,
        status: undefined,
      });
      return permit;
    } catch (error) {
      this.registry.release(lease);
      throw error;
    }
  }

  valid(permit: CapacityProbePermit): boolean {
    const probe = this.#probes.get(permit);
    return (
      probe !== undefined &&
      probe.status === undefined &&
      this.registry.revision === probe.revision &&
      this.registry.isCurrent(probe.binding) &&
      probe.target.adaptive.validProbe(probe.authorization)
    );
  }

  claim(permit: CapacityProbePermit, binding: CapacityBinding, bound: BoundModel): void {
    const probe = this.#probes.get(permit);
    if (
      probe === undefined ||
      probe.claimed ||
      probe.bound !== bound ||
      probe.binding !== binding ||
      !this.valid(permit)
    )
      throw new ModelFailure("INVALID", "恢复探测许可不属于原模型请求或已使用");
    probe.claimed = true;
  }

  authorization(permit: CapacityProbePermit | undefined, groupId: string): object | undefined {
    const probe = permit === undefined ? undefined : this.#probes.get(permit);
    return probe?.target.id === groupId ? probe.authorization : undefined;
  }

  #sendable(permit: CapacityProbePermit): Probe {
    const probe = this.#probes.get(permit);
    if (probe === undefined || !probe.claimed || probe.sent || !this.valid(permit))
      throw new ModelFailure("INVALID", "恢复探测许可已失效，未发送请求");
    return probe;
  }

  assertSendAuthorized(permit: CapacityProbePermit | undefined): void {
    if (permit === undefined) return;
    const probe = this.#sendable(permit);
    probe.assertAuthorized?.();
    if (!this.valid(permit)) throw new CapacityProbeStale();
  }

  sent(permit: CapacityProbePermit | undefined): void {
    if (permit !== undefined) this.#sendable(permit).sent = true;
  }

  physical(permit: CapacityProbePermit | undefined, now: number): void {
    if (permit === undefined) return;
    const probe = this.#probes.get(permit);
    if (probe === undefined) return;
    probe.physical = true;
    if (probe.logical !== undefined) this.complete(permit, probe.logical, now);
  }

  complete(
    permit: CapacityProbePermit,
    success: boolean,
    now: number,
  ): CapacityProbeResult["status"] {
    const probe = this.#probes.get(permit);
    if (probe === undefined) return "stale";
    if (probe.status !== undefined) return probe.status;
    probe.logical = success;
    if (probe.sent && !probe.physical) {
      probe.logical = false; // An unknown operation never recovers later without a new explicit probe.
      return "unknown";
    }
    const valid = this.valid(permit);
    const recovered = probe.target.adaptive.completeProbe(
      probe.authorization,
      success && valid,
      now,
    );
    probe.status = recovered ? "recovered" : valid ? "failed" : "stale";
    this.registry.release(probe.lease);
    probe.resolve();
    return probe.status;
  }

  settled(permit: CapacityProbePermit): Promise<void> {
    const probe = this.#probes.get(permit);
    if (probe === undefined) throw new ModelFailure("INVALID", "恢复探测许可无效");
    return probe.settled;
  }
}
