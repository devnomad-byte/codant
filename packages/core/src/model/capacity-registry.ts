import { createHash } from "node:crypto";

import type { ResolvedCapacityGroup, ResolvedModelCapacity } from "./capacity-config.js";
import { CapacityWindow } from "./capacity-window.js";
import { CapacityAdaptive } from "./capacity-adaptive.js";
import type { CapacityStoredGroup } from "./capacity-state.js";
import type { CapacityGroupView } from "./capacity-view.js";

const bindingBrand: unique symbol = Symbol("capacity-binding");
const leaseBrand: unique symbol = Symbol("capacity-group-lease");

export interface CapacityBinding {
  readonly [bindingBrand]: true;
}
export interface CapacityGroupLease {
  readonly [leaseBrand]: true;
}
export interface CapacityGroupReference {
  readonly id: string;
  readonly generation: number;
  readonly window: CapacityWindow;
  readonly adaptive: CapacityAdaptive;
}
type BindingReference = Pick<CapacityGroupReference, "id" | "generation">;

interface GroupState {
  readonly id: string;
  readonly window: CapacityWindow;
  readonly adaptive: CapacityAdaptive;
  identity: CapacityStoredGroup["identity"];
  generation: number;
  current: boolean;
  pins: number;
  configuration: ResolvedCapacityGroup | undefined;
}
interface LeaseState {
  readonly states: readonly GroupState[];
  readonly references: readonly CapacityGroupReference[];
}

/** Stable group ledgers shared by all bindings in one capacity owner. No IO or timers. */
export class CapacityRegistry {
  #groups = new Map<string, GroupState>();
  readonly #bindings = new WeakMap<CapacityBinding, readonly BindingReference[]>();
  readonly #leases = new WeakMap<CapacityGroupLease, LeaseState>();
  #config: ResolvedModelCapacity | undefined;
  #revision = 0;
  #generation = 0;
  #now = 0;
  #persistent = false;

  restore(groups: readonly CapacityStoredGroup[], now: number): void {
    if (this.#config !== undefined || this.#groups.size > 0)
      throw new RangeError("容量恢复只允许原空owner启动时进行");
    this.#advance(now);
    this.#persistent = true;
    for (const group of groups) {
      const adaptive = new CapacityAdaptive(1);
      adaptive.restore(group, now);
      this.#groups.set(group.id, {
        id: group.id,
        identity: group.identity,
        window: new CapacityWindow({ maxConcurrency: 1 }),
        adaptive,
        generation: ++this.#generation,
        current: false,
        pins: 0,
        configuration: undefined,
      });
    }
  }

  persistent(): Omit<CapacityStoredGroup, "recordedAt">[] {
    return [...this.#groups.values()].flatMap((group) => {
      const state = group.adaptive.persistent();
      return state.blockedReason === undefined && state.cooldown === undefined
        ? []
        : [{ id: group.id, identity: group.identity, ...state }];
    });
  }

  get revision(): number {
    return this.#revision;
  }

  /** Includes retired groups retained by actual leases, active requests or rate debt. */
  get size(): number {
    return this.#groups.size;
  }

  snapshot(now: number): readonly CapacityGroupView[] {
    return Object.freeze(
      [...this.#groups.values()].map((group) => {
        const config = group.configuration,
          window = group.window.view(now);
        return Object.freeze({
          id: group.id,
          scope: group.identity.scope,
          metadata: group.current
            ? ("current" as const)
            : config === undefined
              ? ("restored" as const)
              : ("retired" as const),
          configuration:
            config === undefined
              ? null
              : Object.freeze({
                  maxConcurrency: config.maxConcurrency,
                  rpm: config.rpm ?? null,
                  tpm: config.tpm ?? null,
                  inputTpm: config.inputTpm ?? null,
                  outputTpm: config.outputTpm ?? null,
                  sourceKind: config.sourceKind,
                  source: config.source ?? null,
                  observedAt: config.observedAt ?? null,
                }),
          ...group.adaptive.snapshot(now),
          counts: Object.freeze({ held: window.held, sent: window.sent, queued: 0, closing: 0 }),
          window: Object.freeze({
            rpmUsed: window.rpmUsed.toString(),
            inputTokens: window.inputTokens.toString(),
            outputTokens: window.outputTokens.toString(),
            unknownRequests: window.unknownRequests.toString(),
            nextChangeMonoMs: window.nextChangeMonoMs,
          }),
        });
      }),
    );
  }

  #advance(now: number): void {
    if (!Number.isFinite(now) || now < this.#now || now > Number.MAX_SAFE_INTEGER - 61_000)
      throw new RangeError("容量时钟须为有限非倒退的单调毫秒数");
    this.#now = now;
  }

  /** Apply resolved trusted config synchronously, before any asynchronous credential lookup. */
  apply(revision: number, config: ResolvedModelCapacity, now: number): boolean {
    if (!Number.isSafeInteger(revision) || revision <= 0)
      throw new RangeError("容量配置版本须为正安全整数");
    if (revision <= this.#revision) return false;
    this.#advance(now);

    // Validate every new limit before modifying any existing ledger or binding generation.
    const prepared = new Map<
      string,
      {
        config: ResolvedCapacityGroup;
        window: CapacityWindow;
        identity: CapacityStoredGroup["identity"];
      }
    >();
    for (const [id, group] of Object.entries(config.groups)) {
      if (group.id !== id) throw new RangeError("容量组身份与配置键不一致");
      prepared.set(id, {
        config: group,
        window: new CapacityWindow(group),
        identity: {
          scope: group.scope,
          fingerprint: createHash("sha256").update(JSON.stringify(group)).digest("hex"),
        },
      });
      if (prepared.size > 128) throw new RangeError("当前与保留的容量组总数不能超过128个");
    }

    // Removing a group invalidates its bindings, but never destroys its outstanding facts.
    const retained = new Map<string, GroupState>();
    for (const [id, state] of this.#groups) {
      if (prepared.has(id) || state.pins > 0 || state.window.hasDebt(now) || state.adaptive.hasDebt)
        retained.set(id, state);
    }
    let size = retained.size;
    let generations = 0;
    for (const [id, next] of prepared) {
      const state = retained.get(id);
      if (state === undefined) size += 1;
      if (state === undefined || !state.current || state.identity.scope !== next.config.scope)
        generations += 1;
    }
    if (size > 128) throw new RangeError("当前与保留的容量组总数不能超过128个");
    if (this.#generation > Number.MAX_SAFE_INTEGER - generations)
      throw new RangeError("容量组世代已耗尽");

    // All throwing validation is complete. Only current config references are replaced.
    for (const [id, state] of retained) if (!prepared.has(id)) state.current = false;
    for (const [id, next] of prepared) {
      let state = retained.get(id);
      if (state === undefined) {
        state = {
          id,
          window: next.window,
          adaptive: new CapacityAdaptive(
            next.config.maxConcurrency,
            this.#persistent ? 1 : next.config.maxConcurrency,
          ),
          identity: next.identity,
          generation: ++this.#generation,
          current: true,
          pins: 0,
          configuration: next.config,
        };
        retained.set(id, state);
      } else {
        if (!state.current || state.identity.scope !== next.config.scope)
          state.generation = ++this.#generation;
        state.window.updateLimits(next.config);
        state.adaptive.updateLimit(next.config.maxConcurrency);
        state.identity = next.identity;
        state.current = true;
        state.configuration = next.config;
      }
    }
    this.#groups = retained;
    this.#config = config;
    this.#revision = revision;
    return true;
  }

  /** Capture original groups; a later alias mapping never silently changes this binding. */
  bind(target: {
    readonly kind: "model" | "provider" | "mcp";
    readonly name: string;
  }): CapacityBinding {
    const mappings =
      target.kind === "model"
        ? this.#config?.modelGroups
        : target.kind === "provider"
          ? this.#config?.providerGroups
          : this.#config?.mcpGroups;
    const ids =
      mappings !== undefined && Object.hasOwn(mappings, target.name)
        ? mappings[target.name]
        : undefined;
    if (
      ids === undefined ||
      ids.length === 0 ||
      ids.length > 16 ||
      new Set(ids).size !== ids.length
    )
      throw new RangeError("容量绑定缺少有效的原始组映射");
    const references = ids.map((id) => {
      const state = this.#groups.get(id);
      if (state === undefined || !state.current) throw new RangeError("容量绑定引用了无效组");
      return Object.freeze({ id, generation: state.generation });
    });
    const binding = Object.freeze({ [bindingBrand]: true as const });
    this.#bindings.set(binding, Object.freeze(references));
    return binding;
  }

  isCurrent(binding: CapacityBinding): boolean {
    const references = this.#bindings.get(binding);
    return (
      references !== undefined &&
      references.every((reference) => {
        const state = this.#groups.get(reference.id);
        return state?.current === true && state.generation === reference.generation;
      })
    );
  }

  /** One lease follows a request from queue through physical completion; grant does not re-pin. */
  pin(binding: CapacityBinding): CapacityGroupLease {
    const references = this.#bindings.get(binding);
    if (references === undefined || !this.isCurrent(binding))
      throw new RangeError("原容量绑定已失效，请重新绑定当前配置");
    return this.#pin(references);
  }

  /** Retain an existing current or retired group for an owner's cooldown/block state. */
  pinGroup(id: string): CapacityGroupLease {
    const state = this.#groups.get(id);
    if (state === undefined) throw new RangeError("无法保留不存在的容量组");
    return this.#pin([Object.freeze({ id, generation: state.generation })]);
  }

  #pin(bindings: readonly BindingReference[]): CapacityGroupLease {
    const states = bindings.map((reference) => {
      const state = this.#groups.get(reference.id);
      if (state === undefined || state.pins >= Number.MAX_SAFE_INTEGER)
        throw new RangeError("容量组保留计数不可用");
      return state;
    });
    const references = Object.freeze(
      states.map((state) =>
        Object.freeze({
          id: state.id,
          generation: state.generation,
          window: state.window,
          adaptive: state.adaptive,
        }),
      ),
    );
    const lease = Object.freeze({ [leaseBrand]: true as const });
    for (const state of states) state.pins += 1;
    this.#leases.set(lease, { states, references });
    return lease;
  }

  /** Old granted leases remain usable even after config removal or a scope generation change. */
  groups(lease: CapacityGroupLease): readonly CapacityGroupReference[] {
    const state = this.#leases.get(lease);
    if (state === undefined) throw new RangeError("容量组租约无效或已释放");
    return state.references;
  }

  release(lease: CapacityGroupLease): boolean {
    const state = this.#leases.get(lease);
    if (state === undefined) return false;
    for (const group of state.states) group.pins -= 1;
    this.#leases.delete(lease);
    return true;
  }

  collect(now: number): void {
    this.#advance(now);
    const removable: string[] = [];
    for (const [id, state] of this.#groups) {
      if (
        !state.current &&
        state.pins === 0 &&
        !state.window.hasDebt(now) &&
        !state.adaptive.hasDebt
      )
        removable.push(id);
    }
    for (const id of removable) this.#groups.delete(id);
  }
}
