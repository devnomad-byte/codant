import type { CapacityAdmission } from "./capacity-adaptive.js";
import type { CapacityBinding, CapacityGroupLease, CapacityRegistry } from "./capacity-registry.js";
import type { CapacityEntry, RequestState } from "./capacity-request-state.js";
import type { CapacityProbes } from "./capacity-probe.js";
import { ModelFailure } from "./types.js";

export interface CapacityForegroundTicket {
  attach(taskId: string): void;
  release(): void;
}

interface Interest {
  taskId?: string;
  unknown: boolean;
  readonly groups: Set<string>;
  readonly leases: CapacityGroupLease[];
}

/** Host task interest is an admission hint, not a model ticket or authority. */
export class CapacityForeground {
  readonly #interests = new Set<Interest>();
  readonly #tasks = new Map<string, Set<Interest>>();
  readonly #groups = new Map<string, number>();
  #unknown = 0;
  #overflow = 0;

  constructor(
    private readonly registry: CapacityRegistry,
    private readonly wake: () => void,
  ) {}

  begin(): CapacityForegroundTicket {
    const tracked = this.#interests.size < 1088;
    if (!tracked) {
      // All interests fall back to FIFO while one cannot be associated safely.
      this.#overflow += 1;
      this.wake();
      let released = false;
      return Object.freeze({
        attach: (taskId: string): void => {
          if (typeof taskId !== "string" || taskId.length === 0 || taskId.length > 512)
            throw new ModelFailure("INVALID", "前台兴趣缺少有效原任务身份");
        },
        release: (): void => {
          if (released) return;
          released = true;
          this.#overflow -= 1;
          this.wake();
        },
      });
    }
    const interest: Interest = { unknown: true, groups: new Set(), leases: [] };
    this.#interests.add(interest);
    this.#unknown += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#interests.delete(interest);
      if (interest.taskId !== undefined) {
        const tasks = this.#tasks.get(interest.taskId);
        tasks?.delete(interest);
        if (tasks?.size === 0) this.#tasks.delete(interest.taskId);
      }
      if (interest.unknown) this.#unknown -= 1;
      for (const group of interest.groups) {
        const count = this.#groups.get(group);
        if (count === 1) this.#groups.delete(group);
        else if (count !== undefined) this.#groups.set(group, count - 1);
      }
      for (const lease of interest.leases) this.registry.release(lease);
      this.wake();
    };
    try {
      this.wake();
    } catch (error) {
      release();
      throw error;
    }
    return Object.freeze({
      attach: (taskId: string): void => {
        if (released || typeof taskId !== "string" || taskId.length === 0 || taskId.length > 512)
          throw new ModelFailure("INVALID", "前台兴趣缺少有效原任务身份");
        if (interest.taskId !== undefined) {
          if (interest.taskId !== taskId) throw new ModelFailure("INVALID", "前台兴趣不能更换任务");
          return;
        }
        interest.taskId = taskId;
        if (tracked) {
          const tasks = this.#tasks.get(taskId) ?? new Set<Interest>();
          tasks.add(interest);
          this.#tasks.set(taskId, tasks);
        }
      },
      release,
    });
  }

  noteBinding(taskId: string | undefined, binding: CapacityBinding): void {
    if (taskId === undefined) return;
    const interests = this.#tasks.get(taskId);
    if (interests === undefined) return;
    let changed = false;
    for (const interest of interests) {
      let lease: CapacityGroupLease;
      try {
        lease = this.registry.pin(binding);
      } catch {
        // A stale binding is not proof of a group; keep the unknown interest until owner closes.
        continue;
      }
      const groups = this.registry.groups(lease).map((group) => group.id);
      const additions = groups.filter((group) => !interest.groups.has(group));
      if (additions.length === 0) this.registry.release(lease);
      else {
        interest.leases.push(lease);
        for (const group of additions) {
          interest.groups.add(group);
          this.#groups.set(group, (this.#groups.get(group) ?? 0) + 1);
        }
      }
      if (interest.unknown) {
        interest.unknown = false;
        this.#unknown -= 1;
      }
      changed = true;
    }
    if (changed) this.wake();
  }

  transition(taskId: string | undefined): CapacityForegroundTicket | undefined {
    if (taskId === undefined || !this.#tasks.has(taskId)) return undefined;
    // Keep each asynchronous bind's unknown period separate from the task's pinned groups.
    return this.begin();
  }

  conflicts(entry: CapacityEntry): boolean {
    return (
      entry.request.context.purpose === "memory" &&
      (this.#unknown > 0 || entry.groups.some((group) => this.#groups.has(group.id)))
    );
  }

  protected(entry: CapacityEntry): boolean {
    return (
      this.#overflow === 0 &&
      entry.request.priorityRemaining > 0 &&
      entry.request.priorityBypasses > 0 &&
      this.conflicts(entry)
    );
  }

  canPass(older: CapacityEntry, candidate: CapacityEntry): boolean {
    const shared = candidate.groups.filter((group) =>
      older.groups.some((item) => item.id === group.id),
    );
    if (shared.length === 0) return true;
    if (!this.protected(older)) return false;
    if (candidate.request.context.purpose === "memory") return false;
    const taskId = candidate.request.context.taskId;
    const interests = taskId === undefined ? undefined : this.#tasks.get(taskId);
    return (
      interests !== undefined &&
      shared.every((group) =>
        [...interests].some((interest) => interest.unknown || interest.groups.has(group.id)),
      )
    );
  }

  passed(older: CapacityEntry, candidate: CapacityEntry, now: number): void {
    if (!candidate.groups.some((group) => older.groups.some((item) => item.id === group.id)))
      return;
    this.account(older.request, now);
    if (older.request.priorityBypasses > 0) older.request.priorityBypasses -= 1;
  }

  /** Only time spent actually yielding extends the local budget, never an explicit caller deadline. */
  account(request: RequestState, now: number): void {
    if (request.prioritySince === undefined) return;
    const elapsed = Math.min(request.priorityRemaining, Math.max(0, now - request.prioritySince));
    request.priorityRemaining -= elapsed;
    request.deadline = Math.min(request.hardDeadline, request.deadline + elapsed);
    request.prioritySince = undefined;
  }

  yieldUntil(entry: CapacityEntry, now: number, otherwiseReady: boolean): number | undefined {
    const request = entry.request;
    if (!otherwiseReady || !this.protected(entry)) return undefined;
    request.prioritySince = now;
    return now + request.priorityRemaining;
  }
}

export function capacityRejection(
  result: Extract<CapacityAdmission, { status: "reject" }>,
): ModelFailure {
  if (result.reason === "AUTH" || result.reason === "QUOTA")
    return new ModelFailure(
      result.reason,
      "原模型容量组已阻断，请检查账号、套餐或配置并显式探测恢复",
    );
  return new ModelFailure(
    "INVALID",
    result.reason === "unknown-tokens"
      ? "关联容量组要求token计量，但此请求用量未知，未发送请求"
      : "单次模型请求超过配置的分钟容量，未发送请求",
  );
}

export function capacityAvailability(
  entry: CapacityEntry,
  now: number,
  startupUntil: number,
  saving: boolean,
  probes: CapacityProbes,
): CapacityAdmission {
  let retryAt = saving ? Infinity : Math.max(now, startupUntil);
  for (const group of entry.groups) {
    const gate = group.adaptive.query(
      now,
      undefined,
      probes.authorization(entry.request.probe, group.id),
    );
    if (gate.status === "reject") return gate;
    if (gate.status === "wait") retryAt = Math.max(retryAt, gate.retryAt);
    const result = group.window.query(entry.request.demand, now);
    if (result.status === "reject") return result;
    if (result.status === "wait") retryAt = Math.max(retryAt, result.retryAt);
  }
  return retryAt <= now ? { status: "ready" } : { status: "wait", retryAt };
}

export function capacityFailure(
  request: RequestState,
  now: number,
  storageFailure: ModelFailure | undefined,
  registry: CapacityRegistry,
  probes: CapacityProbes,
): ModelFailure | undefined {
  if (storageFailure !== undefined) return storageFailure;
  if (request.signal?.aborted) return new ModelFailure("TIMEOUT", "模型请求已中止，未发送请求");
  if (now >= request.deadline) return new ModelFailure("TIMEOUT", "模型容量准入等待已到期限");
  if (request.probe !== undefined && !probes.valid(request.probe))
    return new ModelFailure("INVALID", "原恢复探测版本已失效，请刷新状态");
  if (!registry.isCurrent(request.binding))
    return new ModelFailure("INVALID", "原容量绑定已失效，请重新绑定当前配置");
  return undefined;
}
