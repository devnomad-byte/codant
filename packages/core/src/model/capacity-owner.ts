import type { ResolvedModelCapacity } from "./capacity-config.js";
import { CapacityRegistry } from "./capacity-registry.js";
import type { CapacityBinding } from "./capacity-registry.js";
import type { CapacityDemand, CapacityTokens } from "./capacity-window.js";
import { ModelFailure } from "./types.js";
import { CapacityBodyPool } from "./capacity-body.js";
import type { CapacityBodyTicket } from "./capacity-body.js";
import type { CapacityAdmission } from "./capacity-adaptive.js";
import { CapacityStateFile } from "./capacity-state.js";
import { CapacityProbes } from "./capacity-probe.js";
import type {
  CapacityProbeInput,
  CapacityProbePermit,
  CapacityProbeResult,
} from "./capacity-probe.js";
import type { BoundModel } from "./types.js";
import type { ModelAttemptAccounting } from "./attempt-accounting.js";
import { capacitySnapshot, CapacityChanges } from "./capacity-view.js";
import type { ModelCapacitySnapshot } from "./capacity-view.js";
import { ModelRequestLog } from "./request-log-observer.js";
import type { ModelRequestLogMetadata, ModelRequestLogObserver } from "./request-log.js";
import {
  createCapacityRequestState,
  validateCapacityTokens as validateTokens,
} from "./capacity-request-state.js";
import type { CapacityEntry as Entry, RequestState } from "./capacity-request-state.js";
import {
  CapacityForeground,
  capacityAvailability,
  capacityFailure,
  capacityRejection,
} from "./capacity-admission.js";
import type { CapacityForegroundTicket } from "./capacity-admission.js";

export interface CapacityClock {
  now(): number;
  /** Schedule once and return its cancellation function. Callbacks never run synchronously. */
  schedule(callback: () => void, delayMs: number): () => void;
}
export type CapacityPurpose =
  | "conversation"
  | "subtask"
  | "review"
  | "compaction"
  | "memory"
  | "search"
  | "probe"
  | "mcp"
  | "discovery";
const requestBrand: unique symbol = Symbol("capacity-request");
const attemptBrand: unique symbol = Symbol("capacity-attempt");
export interface CapacityRequest {
  readonly [requestBrand]: true;
}
export interface CapacityAttempt {
  readonly [attemptBrand]: true;
  readonly signal: AbortSignal;
}
/** Original host facts only; never supplied by model content or serialized into a wire body. */
export interface ModelCapacityContext {
  readonly purpose: CapacityPurpose;
  readonly rootTaskId?: string;
  readonly sessionId?: string;
  readonly taskId?: string;
}
export interface CapacityRequestOptions extends ModelCapacityContext {
  readonly demand: CapacityDemand;
  readonly log?: ModelRequestLogMetadata;
  readonly deadline?: number;
  readonly signal?: AbortSignal;
  readonly accounting?: ModelAttemptAccounting;
}

/** One physical-request owner; the host shares it across every bound model and caller. */
export class ModelCapacityOwner {
  readonly requestLog: ModelRequestLog;
  readonly #deferredSent = new WeakSet<CapacityAttempt>();
  readonly #registry = new CapacityRegistry();
  readonly #foreground = new CapacityForeground(this.#registry, () => this.#foregroundChanged());
  readonly #probes = new CapacityProbes(this.#registry);
  readonly #bodies = new CapacityBodyPool();
  readonly #lifetime = new AbortController();
  readonly #requests = new WeakMap<CapacityRequest, RequestState>();
  readonly #shutdownUnsent = new WeakMap<ModelAttemptAccounting, AbortSignal>();
  readonly #queue: Entry[] = [];
  readonly #active = new Map<CapacityAttempt, Entry>();
  readonly #idle = Promise.resolve();
  #config: ResolvedModelCapacity | undefined;
  #closed = false;
  #pumping = false;
  #lastNow = 0;
  #cancelTimer: (() => void) | undefined;
  #draining: Promise<void> | undefined;
  #resolveDrain: (() => void) | undefined;
  #state: CapacityStateFile | undefined;
  #initializing: Promise<void> | undefined;
  #restoring = false;
  #storageFailure: ModelFailure | undefined;
  #anchor: { wall: number; mono: number } | undefined;
  #startupUntil = 0;
  #publishedIdentity: string | undefined;
  readonly #changes: CapacityChanges;
  #nextRequestId = 0n;

  constructor(
    private readonly clock: CapacityClock = {
      now: () => performance.now(),
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
    },
    requestLog?: ModelRequestLogObserver,
  ) {
    this.requestLog = new ModelRequestLog(requestLog);
    this.#changes = new CapacityChanges(clock, (now) => {
      let next = this.#startupUntil > now ? this.#startupUntil : Infinity;
      for (const group of this.#registry.snapshot(now)) {
        next = Math.min(next, group.window.nextChangeMonoMs ?? Infinity);
        const cooldown = group.cooldown?.notBeforeMonoMs;
        if (cooldown !== undefined && cooldown !== null && cooldown > now)
          next = Math.min(next, cooldown);
      }
      return Number.isFinite(next) ? next : undefined;
    });
  }

  observe(listener: (seq: string) => void): () => void {
    return this.#changes.subscribe(listener);
  }

  beginForeground(): CapacityForegroundTicket {
    if (this.#closed) throw new ModelFailure("INVALID", "模型容量owner已关闭");
    return this.#foreground.begin();
  }
  noteForegroundBinding(taskId: string | undefined, binding: CapacityBinding): void {
    this.#foreground.noteBinding(taskId, binding);
  }
  beginForegroundBinding(taskId: string | undefined): CapacityForegroundTicket | undefined {
    return this.#foreground.transition(taskId);
  }

  #foregroundChanged(): void {
    try {
      for (const entry of [...this.#active.values()])
        if (entry.phase === "held" && this.#foreground.protected(entry))
          this.#cancel(entry, new ModelFailure("RATE_LIMIT", "后台请求在发送前为用户任务让行"));
      this.#pump();
    } catch (error) {
      this.#storageFailure ??=
        error instanceof ModelFailure
          ? error
          : new ModelFailure("INVALID", "模型容量调度异常，新请求已停止");
      try {
        this.#cancelTimer?.();
      } catch {
        /* Preserve the sealed failure. */
      }
      this.#cancelTimer = undefined;
      for (const entry of [...this.#queue, ...this.#active.values()]) {
        if (entry.phase === "sent") continue;
        try {
          this.#cancel(entry, this.#storageFailure, true);
        } catch {
          /* An unconfirmed original remains owned. */
        } finally {
          entry.controller.abort(this.#storageFailure);
        }
      }
    }
  }

  snapshot(): ModelCapacitySnapshot {
    return capacitySnapshot({
      clock: this.clock,
      lastNow: this.#lastNow,
      registry: this.#registry,
      seq: this.#changes.seq,
      startupUntil: this.#startupUntil,
      closed: this.#closed,
      active: this.hasActiveWork,
      failed: this.#storageFailure !== undefined,
      restoring: this.#restoring,
      configured: this.#config !== undefined,
      saving: this.#state?.hasActiveWork ?? false,
      entries: [...this.#queue, ...this.#active.values()],
      bodyCount: this.#bodies.size,
      bodyBytes: this.#bodies.usedBytes,
    });
  }

  initialize(path: string): Promise<void> {
    if (this.#initializing !== undefined || this.#config !== undefined || this.#closed)
      throw new ModelFailure("INVALID", "模型容量持久恢复只能在原owner启动时初始化一次");
    const state = new CapacityStateFile(
      path,
      (error) => this.#seal(error),
      () => this.#pump(),
    );
    this.#state = state;
    this.#restoring = true;
    this.#changes.changed();
    this.#initializing = (async () => {
      try {
        const snapshot = await state.load();
        const wall = Date.now();
        const now = this.#now();
        if (
          !Number.isSafeInteger(wall) ||
          wall < 0 ||
          (snapshot !== undefined && snapshot.recordedAt > wall)
        )
          throw new ModelFailure("INVALID", "模型容量状态的系统时间异常，新请求已停止");
        this.#anchor = { wall, mono: now };
        this.#startupUntil = now + 60_000;
        this.#registry.restore(
          (snapshot?.groups ?? []).map((group) => ({
            ...group,
            ...(group.cooldown === undefined
              ? {}
              : {
                  cooldown: {
                    ...group.cooldown,
                    notBefore:
                      group.cooldown.notBefore === null
                        ? null
                        : now + Math.max(0, group.cooldown.notBefore - wall),
                  },
                }),
          })),
          now,
        );
        this.#persist(now);
        await state.drain();
      } catch (error) {
        const failure =
          error instanceof ModelFailure
            ? error
            : new ModelFailure("INVALID", "模型容量恢复失败，新请求已停止");
        this.#seal(failure);
        throw failure;
      } finally {
        this.#restoring = false;
        this.#changes.changed();
      }
    })();
    void this.#initializing.catch(() => undefined);
    return this.#initializing;
  }

  #seal(failure: ModelFailure): void {
    this.#storageFailure ??= failure;
    for (const entry of this.#active.values())
      if (entry.phase === "held") this.#cancel(entry, this.#storageFailure);
    this.#pump();
  }

  #persist(now: number): void {
    if (
      this.#state === undefined ||
      this.#anchor === undefined ||
      this.#storageFailure !== undefined
    )
      return;
    const groups = this.#registry.persistent();
    const identity = JSON.stringify(groups);
    if (identity === this.#publishedIdentity) return;
    this.#publishedIdentity = identity;
    const offset = this.#anchor.wall - this.#anchor.mono;
    const recordedAt = Math.floor(offset + now);
    this.#state.publish({
      version: 1,
      recordedAt,
      groups: groups.map((group) => ({
        ...group,
        recordedAt,
        ...(group.cooldown === undefined
          ? {}
          : {
              cooldown: {
                ...group.cooldown,
                notBefore:
                  group.cooldown.notBefore === null ||
                  !Number.isSafeInteger(Math.ceil(offset + group.cooldown.notBefore))
                    ? null
                    : Math.ceil(offset + group.cooldown.notBefore),
              },
            }),
      })),
    });
  }

  #now(): number {
    const now = this.clock.now();
    if (!Number.isFinite(now) || now < this.#lastNow || now > Number.MAX_SAFE_INTEGER - 3_600_000)
      throw new RangeError("容量时钟须为有限非倒退的单调毫秒数");
    this.#lastNow = now;
    if (this.#anchor !== undefined && this.#storageFailure === undefined) {
      const wall = Date.now();
      if (
        !Number.isSafeInteger(wall) ||
        Math.abs(wall - (this.#anchor.wall + now - this.#anchor.mono)) > 1_000
      )
        this.#seal(new ModelFailure("INVALID", "模型容量系统时钟偏移，新请求已停止"));
    }
    return now;
  }

  #ready(): ResolvedModelCapacity {
    if (this.#closed) throw new ModelFailure("INVALID", "模型容量owner已关闭，未发送请求");
    if (this.#storageFailure !== undefined) throw this.#storageFailure;
    if (this.#restoring) throw new ModelFailure("INVALID", "模型容量状态尚未恢复，未发送请求");
    if (this.#config === undefined)
      throw new ModelFailure("INVALID", "模型容量尚未配置，未发送请求");
    return this.#config;
  }

  apply(revision: number, config: ResolvedModelCapacity): boolean {
    if (this.#closed) throw new ModelFailure("INVALID", "模型容量owner已关闭");
    if (!this.#registry.apply(revision, config, this.#now())) return false;
    this.#config = config;
    this.#persist(this.#now());
    this.#pump();
    return true;
  }

  bind(target: {
    readonly kind: "model" | "provider" | "mcp";
    readonly name: string;
  }): CapacityBinding {
    this.#ready();
    return this.#registry.bind(target);
  }

  prepareProbe(
    binding: CapacityBinding,
    bound: BoundModel,
    input: CapacityProbeInput,
  ): CapacityProbePermit {
    this.#ready();
    return this.#probes.prepare(binding, bound, input);
  }
  completeProbe(permit: CapacityProbePermit, success: boolean): CapacityProbeResult["status"] {
    const now = this.#now();
    const result = this.#probes.complete(
      permit,
      success && !this.#closed && this.#storageFailure === undefined,
      now,
    );
    this.#persist(now);
    this.#pump();
    return result;
  }
  probeSettled(permit: CapacityProbePermit): Promise<void> {
    return this.#probes.settled(permit);
  }

  /** Read only: a logical return never substitutes for the original body and physical owners. */
  bindingSettled(binding: CapacityBinding): boolean {
    return (
      !this.#bodies.hasScope(binding) &&
      !this.#queue.some((entry) => entry.request.binding === binding) &&
      ![...this.#active.values()].some((entry) => entry.request.binding === binding)
    );
  }

  serializeBody(value: unknown, binding?: CapacityBinding): CapacityBodyTicket {
    this.#ready();
    const body = this.#bodies.serialize(value, binding);
    this.#changes.changed();
    return body;
  }

  /** Only the logical request's original owner releases after all physical attempts settle. */
  releaseBody(ticket: CapacityBodyTicket): boolean {
    if (!this.#bodies.release(ticket)) return false;
    this.#settleDrain();
    this.#changes.changed();
    return true;
  }

  createRequest(
    binding: CapacityBinding,
    options: CapacityRequestOptions,
    probe?: { readonly permit: CapacityProbePermit; readonly bound: BoundModel },
  ): CapacityRequest {
    const config = this.#ready();
    if (!this.#registry.isCurrent(binding)) throw new ModelFailure("INVALID", "原容量绑定已失效");
    if (
      ![
        "conversation",
        "subtask",
        "review",
        "compaction",
        "memory",
        "search",
        "probe",
        "mcp",
        "discovery",
      ].includes(options.purpose)
    )
      throw new ModelFailure("INVALID", "模型容量请求用途无效");
    for (const id of [options.rootTaskId, options.sessionId, options.taskId]) {
      if (id !== undefined && (typeof id !== "string" || id.length === 0 || id.length > 512))
        throw new ModelFailure("INVALID", "模型容量请求主体无效");
    }
    if (
      options.deadline !== undefined &&
      (!Number.isFinite(options.deadline) || options.deadline < 0)
    )
      throw new ModelFailure("INVALID", "模型容量准入期限无效");
    let demand: CapacityDemand;
    if (options.demand.kind === "tokens") {
      demand = Object.freeze({
        kind: "tokens",
        input: options.demand.input,
        output: options.demand.output,
      });
      validateTokens(demand);
    } else if (options.demand.kind === "unknown" || options.demand.kind === "token-free") {
      demand = Object.freeze({ kind: options.demand.kind });
    } else throw new ModelFailure("INVALID", "模型容量计量种类无效");
    if (probe !== undefined) this.#probes.claim(probe.permit, binding, probe.bound);
    const request = Object.freeze({ [requestBrand]: true as const });
    const id = (++this.#nextRequestId).toString();
    this.#requests.set(
      request,
      createCapacityRequestState(
        id,
        probe?.permit,
        binding,
        demand,
        options,
        this.#now(),
        config.maxWaitMs,
      ),
    );
    this.requestLog.request(request, id, options);
    return request;
  }

  #failure(request: RequestState, now: number): ModelFailure | undefined {
    return capacityFailure(request, now, this.#storageFailure, this.#registry, this.#probes);
  }
  #availability(entry: Entry, now: number): CapacityAdmission {
    return capacityAvailability(
      entry,
      now,
      this.#startupUntil,
      this.#state?.hasActiveWork ?? false,
      this.#probes,
    );
  }

  retryClockNow(): number {
    return this.#now();
  }

  /** A private retry delay uses the original deadline without occupying a queue or run slot. */
  async waitForRetry(request: CapacityRequest, notBefore: number): Promise<void> {
    if (!Number.isFinite(notBefore) || notBefore < 0)
      throw new ModelFailure("INVALID", "模型重试等待期限无效");
    const state = this.#requests.get(request);
    if (state === undefined || state.busy)
      throw new ModelFailure("INVALID", "容量请求无效或已有等待/活动尝试");
    const signal = state.signal ?? this.lifetimeSignal;
    for (;;) {
      const now = this.#now();
      const failure = this.#failure(state, now);
      if (failure !== undefined) {
        if (this.#storageFailure === undefined) signal.throwIfAborted();
        this.requestLog.rejected(request, failure, this.#storageFailure ? undefined : state.signal);
        throw failure;
      }
      signal.throwIfAborted();
      const remaining = Math.min(notBefore, state.deadline) - now;
      if (remaining <= 0) return;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          cancelTimer();
          signal.removeEventListener("abort", onAbort);
          reject(this.#storageFailure ?? signal.reason);
        };
        const cancelTimer = this.clock.schedule(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          Math.min(30_000, Math.max(1, remaining)),
        );
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    }
  }

  async acquire(request: CapacityRequest): Promise<CapacityAttempt> {
    const config = this.#ready();
    const state = this.#requests.get(request);
    if (state === undefined || state.busy)
      throw new ModelFailure("INVALID", "容量请求无效或已有等待/活动尝试");
    this.#pump();
    const now = this.#now();
    const failure = this.#failure(state, now);
    if (failure !== undefined) {
      this.requestLog.rejected(request, failure, this.#storageFailure ? undefined : state.signal);
      throw failure;
    }
    const lease = this.#registry.pin(state.binding);
    const controller = new AbortController();
    const attempt = Object.freeze({ [attemptBrand]: true as const, signal: controller.signal });
    this.requestLog.queued(request, attempt);
    state.busy = true;
    return new Promise<CapacityAttempt>((resolve, reject) => {
      const entry: Entry = {
        request: state,
        lease,
        groups: this.#registry.groups(lease),
        attempt,
        controller,
        resolve,
        reject,
        tickets: [],
        phase: "waiting",
        closing: false,
        physicalOwner: undefined,
        detach: () => undefined,
      };
      const cancel = (): void =>
        this.#cancel(
          entry,
          new ModelFailure(
            "TIMEOUT",
            entry.phase === "waiting"
              ? "模型请求在本地容量队列中中止，未发送请求；可运行 codant model capacity 查看等待原因"
              : entry.phase === "held"
                ? "模型请求在发送前中止，未发送请求"
                : "模型请求已中止",
          ),
          false,
          true,
        );
      state.signal?.addEventListener("abort", cancel, { once: true });
      entry.detach = () => state.signal?.removeEventListener("abort", cancel);
      if (state.signal?.aborted) {
        cancel();
        return;
      }
      const availability = this.#availability(entry, now);
      if (availability.status === "reject") {
        this.#cancel(entry, capacityRejection(availability));
        return;
      }
      const overlaps = this.#queue.some((earlier) =>
        earlier.groups.some((group) => entry.groups.some((candidate) => candidate.id === group.id)),
      );
      if (
        !overlaps &&
        availability.status === "ready" &&
        this.#active.size < 64 &&
        !this.#foreground.protected(entry) &&
        this.#grant(entry, now)
      ) {
        this.#pump();
        return;
      }
      const principalCount = this.#queue.filter(
        (item) => item.request.principal === state.principal,
      ).length;
      if (
        this.#queue.length >= config.maxPending ||
        principalCount >= config.maxPendingPerPrincipal
      ) {
        this.#cancel(entry, new ModelFailure("RATE_LIMIT", "模型容量等待队列已满，本次请求未发送"));
        return;
      }
      this.#queue.push(entry);
      this.#pump();
    });
  }

  #grant(entry: Entry, now: number): boolean {
    for (const group of entry.groups) {
      const ticket = group.window.hold(entry.request.demand, now);
      if (ticket === undefined) {
        for (const held of entry.tickets) {
          held.group.window.refundUnsent(held.ticket);
          held.group.adaptive.finish(held.feedback, now, false);
        }
        entry.tickets.length = 0;
        return false;
      }
      entry.tickets.push({
        group,
        ticket,
        feedback: group.adaptive.hold(
          now,
          this.#probes.authorization(entry.request.probe, group.id),
        ),
      });
    }
    const index = this.#queue.indexOf(entry);
    if (index >= 0) this.#queue.splice(index, 1);
    entry.phase = "held";
    this.#active.set(entry.attempt, entry);
    this.requestLog.admitted(entry.attempt);
    entry.resolve(entry.attempt);
    return true;
  }

  #end(entry: Entry): boolean {
    const index = this.#queue.indexOf(entry);
    if (index >= 0) this.#queue.splice(index, 1);
    this.#active.delete(entry.attempt);
    entry.phase = "done";
    entry.physicalOwner = undefined;
    entry.detach();
    const released = this.#registry.release(entry.lease);
    entry.request.busy = false;
    this.#settleDrain();
    return released;
  }

  #settleDrain(): void {
    if (this.#queue.length === 0 && this.#active.size === 0 && this.#bodies.size === 0) {
      this.#resolveDrain?.();
      this.#draining = undefined;
      this.#resolveDrain = undefined;
    }
  }

  #cancel(entry: Entry, error: ModelFailure, emergency = false, signalCancellation = false): void {
    if (entry.phase === "done") return;
    const accounting = entry.request.accounting;
    const shutdownSignal = accounting?.shutdownSignal;
    const shutdownUnsent =
      signalCancellation &&
      !emergency &&
      this.#storageFailure === undefined &&
      entry.request.context.purpose === "memory" &&
      (entry.phase === "waiting" || entry.phase === "held") &&
      shutdownSignal?.aborted === true &&
      entry.request.signal?.aborted === true &&
      entry.request.signal.reason === shutdownSignal.reason;
    const signal = this.#storageFailure === undefined ? entry.request.signal : undefined;
    this.requestLog.cancel(entry.attempt, error, signal);
    if (entry.phase === "sent") {
      entry.controller.abort(error);
      this.#changes.changed();
      return;
    }
    let refunded = true;
    if (entry.phase === "held") {
      const now = emergency ? this.#lastNow : this.#now();
      for (const { group, ticket, feedback } of entry.tickets) {
        if (!group.window.refundUnsent(ticket)) refunded = false;
        group.adaptive.finish(feedback, now, false);
      }
    }
    const released = this.#end(entry);
    if (
      shutdownUnsent &&
      refunded &&
      released &&
      accounting !== undefined &&
      shutdownSignal !== undefined
    )
      this.#shutdownUnsent.set(accounting, shutdownSignal);
    entry.reject(error);
    entry.controller.abort(error);
    if (!emergency) this.#pump();
  }

  /** Original owner only: evidence exists after the waiting/held entry was released. */
  confirmsShutdownUnsent(accounting: ModelAttemptAccounting, signal: AbortSignal): boolean {
    return signal.aborted && this.#shutdownUnsent.get(accounting) === signal;
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      this.#cancelTimer?.();
      this.#cancelTimer = undefined;
      if (this.#closed) return;
      const now = this.#now();
      const blockedGroups = new Set<string>();
      const protectedMemory: Entry[] = [];
      let retryAt = Infinity;
      for (const entry of [...this.#queue]) {
        if (entry.phase !== "waiting") continue;
        this.#foreground.account(entry.request, now);
        const failure = this.#failure(entry.request, now);
        if (failure !== undefined) {
          this.#cancel(entry, failure);
          continue;
        }
        const availability = this.#availability(entry, now);
        // Even a blocked later entry must reject impossible demands instead of waiting forever.
        if (availability.status === "reject") {
          this.#cancel(entry, capacityRejection(availability));
          continue;
        }
        const overlaps =
          entry.groups.some((group) => blockedGroups.has(group.id)) ||
          protectedMemory.some((older) => !this.#foreground.canPass(older, entry));
        const priorityUntil = this.#foreground.yieldUntil(
          entry,
          now,
          !overlaps && availability.status === "ready" && this.#active.size < 64,
        );
        if (priorityUntil !== undefined) {
          protectedMemory.push(entry);
          retryAt = Math.min(retryAt, entry.request.deadline, priorityUntil);
          continue;
        }
        if (
          !overlaps &&
          availability.status === "ready" &&
          this.#active.size < 64 &&
          this.#grant(entry, now)
        ) {
          for (const older of protectedMemory) this.#foreground.passed(older, entry, now);
          if (this.#active.size >= 64)
            for (const older of protectedMemory) this.#foreground.account(older.request, now);
          continue;
        }
        if (this.#foreground.protected(entry)) protectedMemory.push(entry);
        else for (const group of entry.groups) blockedGroups.add(group.id);
        retryAt = Math.min(retryAt, entry.request.deadline);
        if (availability.status === "wait") retryAt = Math.min(retryAt, availability.retryAt);
      }
      this.#registry.collect(now);
      if (this.#queue.length > 0 && Number.isFinite(retryAt)) {
        this.#cancelTimer = this.clock.schedule(
          () => {
            this.#cancelTimer = undefined;
            this.#pump();
          },
          Math.min(30_000, Math.max(1, retryAt - now)),
        );
      }
    } finally {
      this.#pumping = false;
      this.#changes.changed();
    }
  }

  /** A revoked unsent hold may requeue the same logical request without extending its deadline. */
  readyToSend(attempt: CapacityAttempt): boolean {
    const entry = this.#active.get(attempt);
    if (entry?.phase !== "held") return false;
    const now = this.#now();
    const failure = this.#failure(entry.request, now);
    if (failure !== undefined || this.#closed) {
      this.#cancel(entry, failure ?? new ModelFailure("INVALID", "模型容量owner已关闭"));
      return false;
    }
    if (this.#foreground.protected(entry)) {
      this.#cancel(entry, new ModelFailure("RATE_LIMIT", "后台请求在发送前为用户任务让行"));
      return false;
    }
    if (this.#state?.hasActiveWork || now < this.#startupUntil) {
      this.#cancel(
        entry,
        new ModelFailure("RATE_LIMIT", "原容量状态尚未保存或正在启动保护，原请求重新排队"),
      );
      return false;
    }
    for (const { group, feedback } of entry.tickets) {
      const gate = group.adaptive.query(now, feedback);
      if (gate.status === "ready") continue;
      this.#cancel(
        entry,
        gate.status === "reject"
          ? capacityRejection(gate)
          : new ModelFailure("RATE_LIMIT", "共享容量已暂缓，原请求重新排队"),
      );
      return false;
    }
    return true;
  }

  markSent(
    attempt: CapacityAttempt,
    physicalOwner?: object,
    guarded?: { readonly beforeCommit: () => void; readonly commitRootBudget?: () => void },
  ): boolean {
    if (!this.readyToSend(attempt)) return false;
    const entry = this.#active.get(attempt);
    if (entry === undefined) return false;
    const now = this.#now();
    this.#probes.assertSendAuthorized(entry.request.probe);
    let commitTime = now;
    if (guarded !== undefined) {
      guarded.beforeCommit();
      let checked = this.#guardedSendTime(attempt, entry);
      if (checked === undefined) return false;
      if (guarded.commitRootBudget !== undefined) {
        guarded.commitRootBudget();
        // The durable append can take time, and a supplied scope can call back into the owner.
        this.#now();
        this.#probes.assertSendAuthorized(entry.request.probe);
        guarded.beforeCommit();
        checked = this.#guardedSendTime(attempt, entry);
        if (checked === undefined) return false;
      }
      commitTime = checked;
    }
    this.#probes.sent(entry.request.probe);
    for (const { group, ticket } of entry.tickets) group.window.markSent(ticket, commitTime);
    entry.phase = "sent";
    entry.physicalOwner = physicalOwner;
    if (guarded === undefined) {
      this.requestLog.sent(attempt);
      this.#pump();
    } else this.#deferredSent.add(attempt);
    return true;
  }

  #guardedSendTime(attempt: CapacityAttempt, entry: Entry): number | undefined {
    const commitTime = entry.tickets.reduce(
      (time, { group }) => Math.max(time, group.window.monotonicTime),
      this.#lastNow,
    );
    if (this.#active.get(attempt) !== entry || entry.phase !== "held" || attempt.signal.aborted)
      return undefined;
    const failure = this.#failure(entry.request, commitTime);
    if (failure !== undefined || this.#closed)
      throw failure ?? new ModelFailure("INVALID", "模型容量owner已关闭，未发送请求");
    if (
      this.#foreground.protected(entry) ||
      this.#state?.hasActiveWork ||
      commitTime < this.#startupUntil
    ) {
      this.#cancel(entry, new ModelFailure("RATE_LIMIT", "原容量状态已变化，未发送请求"));
      return undefined;
    }
    for (const { group, feedback } of entry.tickets) {
      const gate = group.adaptive.query(commitTime, feedback);
      if (gate.status === "reject") throw capacityRejection(gate);
      if (gate.status === "wait") {
        this.#cancel(entry, new ModelFailure("RATE_LIMIT", "共享容量已暂缓，未发送请求"));
        return undefined;
      }
    }
    if (!entry.tickets.every(({ group, ticket }) => group.window.canMarkSent(ticket, commitTime)))
      throw new ModelFailure("INVALID", "原共享容量的发送状态无法确认，未发送请求");
    return commitTime;
  }

  /** Called only after the original guarded physical fetch has been invoked. */
  publishGuardedSend(attempt: CapacityAttempt): void {
    if (!this.#deferredSent.delete(attempt)) return;
    this.requestLog.sent(attempt);
    this.#pump();
  }

  failure(attempt: CapacityAttempt, failure: ModelFailure, delayMs: number): void {
    const entry = this.#active.get(attempt);
    if (entry?.phase !== "sent") return;
    this.requestLog.failure(attempt, failure);
    if (!Number.isFinite(delayMs) || delayMs < 0)
      throw new RangeError("容量退避须为非负有限毫秒数");
    const now = this.#now();
    for (const { group, feedback } of entry.tickets)
      group.adaptive.failure(feedback, failure, delayMs, now);
    entry.closing = true;
    this.#persist(now);
    this.#pump();
  }

  refundUnsent(attempt: CapacityAttempt): boolean {
    const entry = this.#active.get(attempt);
    if (entry?.phase !== "held") return false;
    this.#cancel(entry, new ModelFailure("INVALID", "模型请求在发送前归还容量"));
    return true;
  }

  /** Only call after the original response/read/cancel operation has physically settled. */
  finish(attempt: CapacityAttempt, actual?: CapacityTokens, protocolSuccess = false): boolean {
    const entry = this.#active.get(attempt);
    if (entry?.phase !== "sent") return false;
    const usage = actual === undefined ? undefined : { input: actual.input, output: actual.output };
    if (usage !== undefined) validateTokens(usage);
    const now = this.#now();
    for (const { group, ticket, feedback } of entry.tickets) {
      group.window.finish(ticket, now, usage);
      group.adaptive.finish(feedback, now, protocolSuccess && !entry.controller.signal.aborted);
    }
    this.#probes.physical(entry.request.probe, now);
    this.requestLog.finish(attempt, protocolSuccess && !entry.controller.signal.aborted);
    this.#persist(now);
    this.#end(entry);
    this.#pump();
    return true;
  }

  get lifetimeSignal(): AbortSignal {
    return this.#lifetime.signal;
  }
  get hasActiveWork(): boolean {
    return (
      this.#restoring ||
      (this.#state?.hasActiveWork ?? false) ||
      this.#queue.length > 0 ||
      this.#active.size > 0 ||
      this.#bodies.size > 0
    );
  }

  drain(): Promise<void> {
    if (this.#queue.length > 0 || this.#active.size > 0 || this.#bodies.size > 0)
      this.#draining ??= new Promise<void>((resolve) => {
        this.#resolveDrain = resolve;
      });
    const physical = this.#draining ?? this.#idle;
    return this.#state === undefined
      ? physical
      : Promise.all([physical, this.#initializing]).then(() => this.#state?.drain());
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#changes.close();
    this.#lifetime.abort(new ModelFailure("INVALID", "模型容量宿主已关闭"));
    this.#bodies.close();
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    const error = new ModelFailure("INVALID", "模型容量owner已关闭");
    for (const entry of [...this.#queue, ...this.#active.values()]) this.#cancel(entry, error);
    this.#changes.changed();
  }
}
