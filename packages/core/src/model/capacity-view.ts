import type { CapacityClock, ModelCapacityContext } from "./capacity-owner.js";
import type { ResolvedCapacityGroup } from "./capacity-config.js";
import type { CapacityStoredGroup } from "./capacity-state.js";
import type { CapacityEntry } from "./capacity-request-state.js";
import type { CapacityRegistry } from "./capacity-registry.js";

export interface CapacityAdaptiveView {
  readonly effectiveConcurrency: number;
  readonly blockedReason: NonNullable<CapacityStoredGroup["blockedReason"]> | null;
  readonly blockRevision: string | null;
  readonly cooldown: {
    readonly reason: NonNullable<CapacityStoredGroup["cooldown"]>["reason"];
    readonly phase: "cooling" | "half-open";
    readonly notBeforeMonoMs: number | null;
    readonly probeActive: boolean;
  } | null;
}
export interface CapacityGroupView extends CapacityAdaptiveView {
  readonly id: string;
  readonly scope: ResolvedCapacityGroup["scope"];
  readonly metadata: "current" | "retired" | "restored";
  readonly configuration: {
    readonly maxConcurrency: number;
    readonly rpm: number | null;
    readonly tpm: number | null;
    readonly inputTpm: number | null;
    readonly outputTpm: number | null;
    readonly sourceKind: ResolvedCapacityGroup["sourceKind"];
    readonly source: string | null;
    readonly observedAt: string | null;
  } | null;
  /** Closing is a subset of sent: its original physical owner still holds capacity. */
  readonly counts: {
    readonly held: number;
    readonly sent: number;
    readonly queued: number;
    readonly closing: number;
  };
  readonly window: {
    readonly rpmUsed: string;
    readonly inputTokens: string;
    readonly outputTokens: string;
    readonly unknownRequests: string;
    readonly nextChangeMonoMs: number | null;
  };
}
export interface CapacityRequestView {
  readonly requestId: string;
  readonly context: ModelCapacityContext;
  readonly groupIds: readonly string[];
  readonly phase: "queued" | "held" | "sent" | "closing";
  readonly deadlineMonoMs: number;
  readonly demand: "tokens" | "unknown" | "token-free";
}
export interface ModelCapacitySnapshot {
  readonly seq: string;
  readonly configRevision: number;
  readonly observedMonoMs: number;
  readonly startupUntilMonoMs: number | null;
  readonly status:
    "unconfigured" | "restoring" | "saving" | "ready" | "sealed" | "closing" | "closed";
  readonly groups: readonly CapacityGroupView[];
  readonly requests: readonly CapacityRequestView[];
  readonly bodies: { readonly count: number; readonly bytes: number };
}

/** Projection of original entries; observing never mutates admission or request ownership. */
export function capacityRequests(
  entries: readonly {
    readonly request: {
      readonly id: string;
      readonly context: ModelCapacityContext;
      readonly deadline: number;
      readonly demand: { readonly kind: CapacityRequestView["demand"] };
    };
    readonly groups: readonly { readonly id: string }[];
    readonly phase: "waiting" | "held" | "sent" | "done";
    readonly closing: boolean;
    readonly controller: AbortController;
  }[],
): {
  counts: ReadonlyMap<string, { queued: number; closing: number }>;
  requests: readonly CapacityRequestView[];
} {
  const counts = new Map<string, { queued: number; closing: number }>();
  const requests = entries.map((entry): CapacityRequestView => {
    const closing = entry.phase === "sent" && (entry.closing || entry.controller.signal.aborted);
    for (const group of entry.groups) {
      const count = counts.get(group.id) ?? { queued: 0, closing: 0 };
      if (entry.phase === "waiting") count.queued += 1;
      if (closing) count.closing += 1;
      counts.set(group.id, count);
    }
    return Object.freeze({
      requestId: entry.request.id,
      context: entry.request.context,
      groupIds: Object.freeze(entry.groups.map((group) => group.id)),
      phase: closing
        ? "closing"
        : entry.phase === "waiting"
          ? "queued"
          : (entry.phase as "held" | "sent"),
      deadlineMonoMs: entry.request.deadline,
      demand: entry.request.demand.kind,
    });
  });
  return { counts, requests };
}

/** Take a read-only view of the original owner without changing admission. */
export function capacitySnapshot(input: {
  clock: CapacityClock;
  lastNow: number;
  registry: CapacityRegistry;
  seq: string;
  startupUntil: number;
  closed: boolean;
  active: boolean;
  failed: boolean;
  restoring: boolean;
  configured: boolean;
  saving: boolean;
  entries: readonly CapacityEntry[];
  bodyCount: number;
  bodyBytes: number;
}): ModelCapacitySnapshot {
  const observed = input.clock.now();
  if (!Number.isFinite(observed) || observed < 0 || observed > Number.MAX_SAFE_INTEGER - 3_600_000)
    throw new RangeError("容量观察时钟须为有限非负的单调毫秒数");
  const now = Math.max(observed, input.lastNow);
  const { counts, requests } = capacityRequests(input.entries);
  return Object.freeze({
    seq: input.seq,
    configRevision: input.registry.revision,
    observedMonoMs: now,
    startupUntilMonoMs: input.startupUntil > now ? input.startupUntil : null,
    status: input.closed
      ? input.active
        ? "closing"
        : "closed"
      : input.failed
        ? "sealed"
        : input.restoring
          ? "restoring"
          : !input.configured
            ? "unconfigured"
            : input.saving
              ? "saving"
              : "ready",
    groups: Object.freeze(
      input.registry.snapshot(now).map((group) =>
        Object.freeze({
          ...group,
          counts: Object.freeze({ ...group.counts, ...counts.get(group.id) }),
        }),
      ),
    ),
    requests: Object.freeze(requests),
    bodies: Object.freeze({ count: input.bodyCount, bytes: input.bodyBytes }),
  });
}

/** Invalidations only: one queued microtask and one real deadline, never an event history. */
export class CapacityChanges {
  readonly #listeners = new Set<(seq: string) => void>();
  #seq = 0n;
  #pending = false;
  #closed = false;
  #cancel: (() => void) | undefined;
  constructor(
    private readonly clock: CapacityClock,
    private readonly next: (now: number) => number | undefined,
  ) {}
  get seq(): string {
    return this.#seq.toString();
  }
  subscribe(listener: (seq: string) => void): () => void {
    if (typeof listener !== "function" || this.#listeners.size >= 64)
      throw new RangeError("容量观察者须为函数且不超过64个");
    const observer = (seq: string): void => listener(seq);
    this.#listeners.add(observer);
    this.#arm();
    return () => {
      this.#listeners.delete(observer);
      this.#arm();
    };
  }
  changed(): void {
    this.#seq += 1n;
    if (!this.#pending && this.#listeners.size > 0) {
      this.#pending = true;
      queueMicrotask(() => {
        this.#pending = false;
        const seq = this.seq;
        for (const listener of [...this.#listeners]) {
          if (!this.#listeners.has(listener)) continue;
          try {
            listener(seq);
          } catch {
            this.#listeners.delete(listener);
          }
        }
        this.#arm();
      });
    }
    this.#arm();
  }
  #arm(): void {
    this.#cancel?.();
    this.#cancel = undefined;
    if (this.#closed || this.#listeners.size === 0) return;
    const now = this.clock.now(),
      next = this.next(now);
    if (next === undefined || !Number.isFinite(next) || next <= now) return;
    this.#cancel = this.clock.schedule(
      () => {
        this.#cancel = undefined;
        if (this.clock.now() >= next) this.changed();
        else this.#arm(); // A long real deadline is segmented only at the native timer bound.
      },
      Math.min(2_147_483_647, Math.max(1, next - now)),
    );
  }
  close(): void {
    this.#closed = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }
}
