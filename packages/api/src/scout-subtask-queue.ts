import type { AntRegistry, DelegateBridge, SubtaskHandle, WriteDomain } from "@codant/core/ant";
import { BusStorageError, TERMINAL_STATUSES } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";
import type { ModelBudgetOwner } from "@codant/core/model";

import { SubtaskParentRevoked } from "./scout-subtask-authority.js";
import { appendScoutEvidence } from "./scout-evidence.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";
import { subtaskPlanEvidence } from "./scout-subtask-plan.js";
import type { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";

type Reservation = {
  readonly declaration: string;
  readonly bytes: number;
  readonly acceptedAt: number;
};
type Entry = {
  readonly id: string;
  readonly meta: SubtaskMeta;
  readonly reservation: Reservation;
  lastDecision?: string;
  handle?: SubtaskHandle;
  cancellation?: Promise<unknown>;
  failed?: boolean;
};

/** Finite waiting descriptors, separate from the original TaskOwner's physical tickets. */
export class ScoutSubtaskQueue {
  readonly #entries = new Map<string, Entry>();
  readonly #reservations = new Set<Reservation>();
  readonly #cancellations = new Set<Promise<unknown>>();
  #bytes = 0;
  #closed = false;
  #timer: NodeJS.Timeout | undefined;
  #scan: Promise<void> | undefined;
  #again = false;
  readonly #unsubscribe: (() => void) | undefined;
  readonly #unsubscribeBudget: (() => void) | undefined;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      budgetOwner?: ModelBudgetOwner | undefined;
      registry?: AntRegistry | undefined;
      canRun: () => boolean;
      assertCurrent: (meta: SubtaskMeta) => void;
      evaluate: (id: string, meta: SubtaskMeta) => Promise<SubtaskHandle>;
      cancel: (id: string, reason: string) => Promise<unknown>;
      onError: (error: unknown) => void;
      onRetire: (id: string) => void;
    },
  ) {
    this.#unsubscribe = deps.registry?.subscribe((change) => {
      if (change.kind === "unregistered") void this.wake();
    });
    this.#unsubscribeBudget = deps.budgetOwner?.observe(() => {
      void this.wake();
    });
  }

  reserve(
    input: Parameters<DelegateBridge["spawnSubtask"]>[0],
    writeDomain: WriteDomain,
    plan?: HuntAcceptedTaskPlan,
  ): Reservation | undefined {
    if (this.#closed || !this.deps.canRun() || this.#reservations.size >= 128) return undefined;
    const declaration = JSON.stringify({
      task: input.task,
      caste: input.caste,
      kind: input.kind,
      files: input.files,
      checkIds: input.checkIds,
      selection: plan === undefined ? undefined : subtaskPlanEvidence(plan),
      turns: input.turns,
      parentTaskId: input.parentTaskId,
      workspaceRoot: input.workspaceRoot,
      writeDomain,
    });
    const bytes = Buffer.byteLength(declaration, "utf8");
    if (this.#bytes + bytes > 4 * 1024 * 1024) return undefined;
    const reservation = Object.freeze({ declaration, bytes, acceptedAt: performance.now() });
    this.#reservations.add(reservation);
    this.#bytes += bytes;
    return reservation;
  }

  releaseReservation(reservation: Reservation): void {
    if (this.#reservations.delete(reservation)) this.#bytes -= reservation.bytes;
  }

  async enqueue(
    id: string,
    meta: SubtaskMeta,
    reservation: Reservation,
    prepare?: () => void,
  ): Promise<SubtaskHandle> {
    if (!this.#reservations.has(reservation) || this.#entries.has(id))
      throw new Error("待派预约或原任务标识无效");
    const entry: Entry = { id, meta, reservation };
    this.#entries.set(id, entry);
    try {
      prepare?.(); // The accepted ID is owned before a fallible declaration or observation.
      if (meta.huntPlan === undefined) throw new Error("原子检查计划缺失，不能补造选择");
      appendScoutEvidence(this.deps.bus, id, JSON.stringify(subtaskPlanEvidence(meta.huntPlan)));
      appendScoutEvidence(
        this.deps.bus,
        id,
        JSON.stringify({
          version: 1,
          source: "subtask-write-declaration",
          taskId: id,
          writeDomain: meta.writeDomain,
        }),
      );
    } catch (error) {
      this.#fail(entry, error); // Accepted original card remains owned if its declaration fact failed.
    }
    this.#arm();
    await this.wake();
    return entry.handle ?? { taskId: id, decision: "queue", reason: "已受理，等待原调度owner" };
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }
  dispatchBlocked(id: string): boolean {
    const entry = this.#entries.get(id);
    return entry?.cancellation !== undefined || entry?.failed === true;
  }
  waitMs(id: string): number {
    const entry = this.#entries.get(id);
    return entry === undefined ? 0 : Math.max(0, performance.now() - entry.reservation.acceptedAt);
  }

  dispatched(id: string): void {
    const entry = this.#entries.get(id);
    if (entry !== undefined) this.#retire(entry);
  }

  recordDecision(id: string, fingerprint: string, note: string): void {
    const entry = this.#entries.get(id);
    if (entry?.lastDecision === fingerprint) return;
    appendScoutEvidence(this.deps.bus, id, note);
    if (entry !== undefined) entry.lastDecision = fingerprint;
  }

  cancelPending(id: string, reason: string): Promise<unknown> | undefined {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#cancel(entry, reason);
  }

  #retire(entry: Entry): void {
    if (!this.#entries.delete(entry.id)) return;
    this.releaseReservation(entry.reservation);
    if (this.#entries.size === 0) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.deps.onRetire(entry.id);
  }

  #fail(entry: Entry, error: unknown): void {
    if (entry.failed === true) {
      if (error instanceof BusStorageError) this.deps.onError(error);
      return;
    }
    entry.failed = true;
    entry.handle = {
      taskId: entry.id,
      decision: "queue",
      reason: "原待派处理或取消未确认，保留原卡待查",
    };
    this.deps.onError(error);
    if (this.#closed || !this.deps.canRun()) return;
    try {
      this.deps.bus.appendEvidence(
        entry.id,
        JSON.stringify({
          version: 1,
          source: "subtask-queue-failure",
          reason: "待派处理或原取消结果未确认，保留原卡待查",
        }),
      );
    } catch (factError) {
      this.deps.onError(factError);
    }
  }

  #observedSettled(entry: Entry): boolean {
    if (!this.#entries.has(entry.id)) return true;
    const current = this.deps.bus.executionSnapshot(entry.id);
    if (!TERMINAL_STATUSES.has(current.status) && current.execution?.cancel === undefined)
      return false;
    entry.handle = { taskId: entry.id, decision: "reject", reason: "原待派卡已终止或持久取消" };
    this.#retire(entry);
    return true;
  }

  #cancel(entry: Entry, reason: string): Promise<unknown> {
    if (entry.cancellation !== undefined) return entry.cancellation;
    // This original entry is sealed synchronously, including an evaluate awaiting theta IO.
    const cancelling = Promise.resolve().then(() => {
      if (this.#closed || !this.deps.canRun()) throw new Error("待派取消未发起：调度owner已封门");
      if (this.#observedSettled(entry)) return;
      this.deps.bus.appendEvidence(
        entry.id,
        JSON.stringify({
          version: 1,
          source: "subtask-queue-cancel",
          reason,
        }),
      );
      if (this.#closed || !this.deps.canRun()) throw new Error("待派取消未发起：调度owner已封门");
      return this.deps.cancel(entry.id, reason);
    });
    entry.cancellation = cancelling;
    this.#cancellations.add(cancelling);
    const settled = (): void => {
      this.#cancellations.delete(cancelling);
      try {
        // Observing this accepted request after stop does not start new business.
        const confirmed = this.#observedSettled(entry);
        if (!confirmed && entry.failed !== true)
          this.#fail(entry, new Error("原待派取消已返回，持久取消与终态尚未确认"));
        if (!this.#closed) void this.wake();
      } catch (error) {
        this.#fail(entry, error);
      }
    };
    void cancelling.then(settled, (error: unknown) => {
      this.#fail(entry, error);
      settled();
    });
    return cancelling;
  }

  #check(entry: Entry): boolean | undefined {
    if (!this.#entries.has(entry.id)) return false;
    try {
      if (this.#observedSettled(entry)) return false;
      if (entry.cancellation !== undefined) return false;
      if (this.waitMs(entry.id) >= 600_000) {
        void this.#cancel(entry, "待派超过原受理期限600秒");
        return false;
      }
      this.deps.assertCurrent(entry.meta);
      return entry.failed !== true;
    } catch (error) {
      if (error instanceof SubtaskParentRevoked) {
        void this.#cancel(entry, "原父执行已不可继续");
        return false;
      }
      this.#fail(entry, error);
      return undefined; // An unknown check failure stops this scan; a normal skip does not.
    }
  }

  #arm(): void {
    if (this.#closed || this.#timer !== undefined || this.#entries.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#closed) return;
      // Expiry never waits behind a scan suspended on load or model setup.
      if (this.deps.canRun()) for (const entry of [...this.#entries.values()]) this.#check(entry);
      void this.wake();
      this.#arm();
    }, 1000);
    this.#timer.unref();
  }

  wake(): Promise<void> {
    if (this.#closed || !this.deps.canRun()) return Promise.resolve();
    this.#again = true;
    if (this.#scan !== undefined) return this.#scan;
    const scanning = Promise.resolve().then(async () => {
      do {
        this.#again = false;
        for (const entry of [...this.#entries.values()]) {
          if (this.#closed || !this.deps.canRun()) return;
          const checked = this.#check(entry);
          if (checked === undefined) return;
          if (!checked) continue;
          try {
            entry.handle = await this.deps.evaluate(entry.id, entry.meta);
          } catch (error) {
            if (this.#closed || !this.deps.canRun()) return;
            if (error instanceof SubtaskParentRevoked)
              void this.#cancel(entry, "原父执行已不可继续");
            else {
              this.#fail(entry, error);
              return;
            }
          }
        }
      } while (this.#again && !this.#closed && this.deps.canRun());
    });
    this.#scan = scanning;
    const clear = (): void => {
      if (this.#scan !== scanning) return;
      this.#scan = undefined;
      if (this.#again) void this.wake();
    };
    void scanning.then(clear, (error: unknown) => {
      clear();
      this.deps.onError(error);
    });
    return scanning;
  }

  get hasActiveWork(): boolean {
    return this.#reservations.size > 0 || this.#scan !== undefined || this.#cancellations.size > 0;
  }

  stop(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#unsubscribe?.();
    this.#unsubscribeBudget?.();
  }

  async drain(): Promise<void> {
    const original = [...this.#entries.values()];
    const accepted = [this.#scan, ...this.#cancellations];
    await Promise.allSettled(accepted);
    for (const entry of original) {
      try {
        this.#observedSettled(entry);
      } catch (error) {
        this.deps.onError(error);
      }
    }
  }
}
