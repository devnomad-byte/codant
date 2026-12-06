/**
 * 蚁后宿主控制对象（DDD15 §12）：注册蚁种、取消、通信与资源回收。
 * 模型提出派工意图、真实执行和收尾由运行时负责；此对象不调用模型。
 * codex AgentControl + registry + residency 同款。
 */
import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ModelClient } from "../model/client.js";
import type { AntRegistry, AntHandle, AntStatus } from "./registry.js";
import type { Mailbox } from "./mailbox.js";
import type { InterruptContext, InterruptUrgency } from "./interrupt.js";
import { interruptAnt, broadcastInterrupt } from "./interrupt.js";
import { getCasteConfig } from "./caste.js";
import { ExecutionLease } from "./execution-lease.js";

export class QueenAnt {
  readonly #registry: AntRegistry;
  readonly #bus: PheromoneBus;
  readonly #mailbox: Mailbox;
  readonly #taskId: string;
  readonly #generation: number;
  readonly #execution: ExecutionLease;
  readonly #onReap: ((ant: AntHandle, isCurrent: () => boolean) => Promise<boolean>) | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #reapFailures: { readonly error: unknown }[] = [];
  #currentReapFailures: { readonly error: unknown }[] = [];
  #shutdownReapFailures: { readonly error: unknown }[] | undefined;
  readonly #interrupts = new Set<Promise<unknown>>();
  readonly #shutdownInterrupts = new Set<Promise<unknown>>();
  readonly #shutdownInterruptFailures = new Map<Promise<unknown>, unknown>();
  readonly #failedReaps = new WeakMap<
    AntHandle,
    { controller: AbortController; lastActiveAt: number; status: AntStatus }
  >();
  #reaping: Promise<void> | undefined;
  #closed = false;
  #reaperTimer: NodeJS.Timeout | undefined;

  /** 巢穴任务 id（daemon idle-exit 排除集用）。 */
  get taskId(): string {
    return this.#taskId;
  }

  constructor(deps: {
    registry: AntRegistry;
    bus: PheromoneBus;
    mailbox: Mailbox;
    modelClient: ModelClient;
    taskId: string;
    generation: number;
    onFatal?: (error: Error) => void;
    onError?: (error: unknown) => void;
    onReap?: (ant: AntHandle, isCurrent: () => boolean) => Promise<boolean>;
  }) {
    this.#registry = deps.registry;
    this.#bus = deps.bus;
    this.#mailbox = deps.mailbox;
    this.#taskId = deps.taskId;
    this.#generation = deps.generation;
    this.#onReap = deps.onReap;
    this.#onError = deps.onError;
    this.#execution = new ExecutionLease({
      bus: deps.bus,
      taskId: deps.taskId,
      agentId: "queen",
      generation: deps.generation,
      ...(deps.onFatal !== undefined ? { onFatal: deps.onFatal } : {}),
    });
  }

  #assertCurrent(): void {
    if (this.#closed) throw new Error("蚁后已关闭，不能受理新工作。");
    this.#execution.assertCurrent();
  }

  /**
   * 孵育：按蚁种配置 spawn 新实例（深度+并发+容量三重检查）。
   * 返回 AntHandle（含 AbortController 供中断）。
   */
  spawn(caste: string, parent?: string): AntHandle {
    this.#assertCurrent();
    const handle = this.#registry.register(caste, parent);
    try {
      this.#assertCurrent();
      this.#bus.deposit(
        this.#taskId,
        "queen",
        this.#generation,
        "intent",
        3,
        `孵化 ${caste} ${handle.id}（谱系 ${handle.agentPath}，深度 ${handle.depth}）`,
      );
    } catch (cause) {
      if (this.#registry.get(handle.id) === handle && handle.status === "pending-init") {
        this.#registry.unregister(handle.id, "spawn-failed");
      }
      throw cause;
    }
    return handle;
  }

  /** Register the actual accepted operation before it can notify another owner. */
  #acceptInterrupt<T>(start: () => Promise<T>): Promise<T> {
    try {
      this.#assertCurrent();
    } catch (error) {
      return Promise.reject(error);
    }
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: unknown) => void;
    const original = new Promise<T>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    this.#interrupts.add(original);
    void original.then(
      () => {
        this.#interrupts.delete(original);
        this.#shutdownInterrupts.delete(original);
      },
      (error: unknown) => {
        this.#interrupts.delete(original);
        if (this.#shutdownInterrupts.delete(original))
          this.#shutdownInterruptFailures.set(original, error);
      },
    );
    try {
      void start().then(resolve, reject);
    } catch (error) {
      reject(error);
    }
    return original;
  }

  /** 召回：per-agent 中断（codex interruptAgent 同款）。 */
  interrupt(
    antId: string,
    urgency: InterruptUrgency = "gentle",
    onForced?: (antId: string) => Promise<void>,
  ): Promise<AntStatus | undefined> {
    return this.#acceptInterrupt(() => this.#interruptOne(antId, urgency, onForced));
  }

  async #interruptOne(
    antId: string,
    urgency: InterruptUrgency,
    onForced?: (antId: string) => Promise<void>,
    originalController?: AbortController,
  ): Promise<AntStatus | undefined> {
    this.#assertCurrent();
    const handle = this.#registry.get(antId);
    if (
      handle === undefined ||
      (originalController !== undefined && handle.abortController !== originalController)
    )
      return undefined;
    const ctx: InterruptContext = {
      antId,
      controller: handle.abortController,
      registry: this.#registry,
      bus: this.#bus,
      taskId: this.#taskId,
      generation: this.#generation,
      isCurrent: () => {
        if (this.#closed || this.#execution.signal.aborted) return false;
        this.#execution.assertCurrent();
        return true;
      },
    };
    return interruptAnt(ctx, urgency, onForced);
  }

  /** 请求群体中断（独立 RPC）；返回目标数，不是实际停止数。 */
  interruptAll(
    urgency: InterruptUrgency = "gentle",
    onForced?: (antId: string) => Promise<void>,
  ): Promise<number> {
    return this.#acceptInterrupt(() => this.#interruptAll(urgency, onForced));
  }

  async #interruptAll(
    urgency: InterruptUrgency,
    onForced?: (antId: string) => Promise<void>,
  ): Promise<number> {
    this.#assertCurrent();
    const running = this.#registry.listRunning().map(({ id, abortController }) => ({
      id,
      controller: abortController,
    }));
    const failures: unknown[] = [];
    try {
      broadcastInterrupt(
        this.#bus,
        this.#taskId,
        "queen",
        this.#generation,
        urgency,
        running.length,
      );
    } catch (cause) {
      failures.push(cause);
    }
    let attempted = 0;
    for (const ant of running) {
      if (this.#closed) break;
      attempted++;
      try {
        // The group owns this original child operation; it must not register twice.
        await this.#interruptOne(ant.id, urgency, onForced, ant.controller);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const failure = new AggregateError(failures, "群体取消已尝试全部目标，但部分请求失败");
      if (failures.some((cause) => cause instanceof BusStorageError)) {
        throw new BusStorageError(failure);
      }
      throw failure;
    }
    return attempted;
  }

  /** 发消息到某蚁的 mailbox。 */
  sendMessage(antId: string, content: string, mode: "queue" | "trigger" = "queue"): void {
    this.#assertCurrent();
    const handle = this.#registry.get(antId);
    if (handle === undefined) throw new Error(`蚁 ${antId} 不存在`);
    this.#mailbox.send(`/queen`, handle.agentPath, content, mode);
  }

  /** 列举蚁群。 */
  list(): readonly AntHandle[] {
    return this.#registry.list();
  }

  /** 只选有界过期候选；真实宿主确认物理空闲和释放原资源。 */
  startReaperCycle(intervalMs = 60_000): void {
    this.#assertCurrent();
    if (this.#onReap === undefined) throw new Error("空闲回收宿主未装配，原登记保留。");
    this.stopReaper();
    this.#reaperTimer = setInterval(() => {
      if (this.#closed || this.#reaping !== undefined) return;
      this.#currentReapFailures = [];
      const cycle = (this.#reaping = Promise.resolve().then(() => this.#reapIdle()));
      const clear = (): void => {
        if (this.#reaping === cycle) this.#reaping = undefined;
      };
      void cycle.then(clear, (error: unknown) => {
        this.#recordFailure(error);
        this.stopReaper();
        clear();
      });
    }, intervalMs);
    this.#reaperTimer.unref();
  }

  async #reapIdle(): Promise<void> {
    if (this.#closed) return;
    this.#assertCurrent();
    for (const ant of this.#registry.list().slice(0, 16)) {
      const { abortController: controller, lastActiveAt, status } = ant;
      const failed = this.#failedReaps.get(ant);
      if (
        failed?.controller === controller &&
        failed.lastActiveAt === lastActiveAt &&
        failed.status === status
      )
        continue;
      const isCurrent = (): boolean => {
        if (this.#closed || this.#execution.signal.aborted) return false;
        this.#assertCurrent();
        const config = getCasteConfig(ant.caste);
        return (
          this.#registry.get(ant.id) === ant &&
          ant.abortController === controller &&
          ant.lastActiveAt === lastActiveAt &&
          ant.status === status &&
          config.evictable &&
          status !== "pending-init" &&
          !this.#mailbox.hasUnread(ant.agentPath) &&
          Date.now() - lastActiveAt > config.idleTimeoutMs
        );
      };
      try {
        if (isCurrent()) await this.#onReap?.(ant, isCurrent);
      } catch (error) {
        this.#failedReaps.set(ant, { controller, lastActiveAt, status });
        this.#recordFailure(error);
      }
    }
  }

  #recordFailure(error: unknown): void {
    const record = (cause: unknown): void => {
      const failure = { error: cause };
      this.#reapFailures.push(failure);
      this.#currentReapFailures.push(failure);
    };
    record(error);
    try {
      this.#onError?.(error);
    } catch (cause) {
      record(cause);
    }
  }

  get hasActiveWork(): boolean {
    return this.#reaping !== undefined || this.#interrupts.size > 0;
  }

  /** Stop admission while the original lease continues during normal physical draining. */
  quiesce(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const original of this.#interrupts) this.#shutdownInterrupts.add(original);
    if (this.#reaping !== undefined) this.#shutdownReapFailures = this.#currentReapFailures;
    this.stopReaper();
  }

  close(): void {
    this.quiesce();
    this.#execution.close();
  }

  async drain(): Promise<void> {
    const observedInterruptFailures = new Map<Promise<unknown>, unknown>();
    for (;;) {
      const interrupts = [...this.#interrupts];
      const pending: Promise<unknown>[] = [...interrupts];
      if (this.#reaping !== undefined) pending.push(this.#reaping);
      if (pending.length === 0) break;
      const outcomes = await Promise.allSettled(pending);
      for (const [index, original] of interrupts.entries()) {
        const outcome = outcomes[index];
        if (outcome?.status === "rejected") observedInterruptFailures.set(original, outcome.reason);
      }
    }
    // Only work still owned at quiesce stays unknown across repeated shutdown drains.
    for (const [original, error] of this.#shutdownInterruptFailures)
      observedInterruptFailures.set(original, error);
    const reaperFailures = new Set([
      ...this.#reapFailures.splice(0),
      ...(this.#shutdownReapFailures ?? []),
    ]);
    const failures = [
      ...observedInterruptFailures.values(),
      ...[...reaperFailures].map((failure) => failure.error),
    ];
    if (this.#execution.failure !== undefined) failures.push(this.#execution.failure);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const cause = new AggregateError(failures, "蚁后原回收未完成");
      throw failures.some((error) => error instanceof BusStorageError)
        ? new BusStorageError(cause)
        : cause;
    }
  }

  /** 停止产卵节律（daemon 关闭时调用）。 */
  stopReaper(): void {
    if (this.#reaperTimer !== undefined) {
      clearInterval(this.#reaperTimer);
      this.#reaperTimer = undefined;
    }
  }

  /** 订阅信息素事件（watch 模式——返回 bus 的 subscribe 结果）。 */
  watch(listener: (event: { kind: string; [key: string]: unknown }) => void): {
    unsubscribe(): void;
  } {
    this.#assertCurrent();
    return this.#bus.subscribe(
      undefined,
      listener as unknown as Parameters<PheromoneBus["subscribe"]>[1],
    );
  }
}
