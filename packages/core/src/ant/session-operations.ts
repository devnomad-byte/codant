export interface SessionOperation<T> {
  readonly result: Promise<T>;
  /** Original node completion, including its physical and host settlement gates. */
  readonly done: Promise<void>;
  readonly state: OperationState;
  pause(): boolean;
  resume(): boolean;
  withdraw(reason?: unknown): boolean;
  moveBefore(other?: SessionOperation<unknown>): boolean;
  prioritize(): boolean;
}
type OperationState = "queued" | "paused" | "running" | "blocked" | "settled" | "withdrawn";
interface OperationNode {
  state: OperationState;
  businessReturned: boolean;
  readonly businessDone: Promise<void>;
  finishBusiness(): void;
  recovery?: Promise<void>;
  recoveryFailed?: boolean;
  recoveryChanged?: () => void;
  start(): void;
  reject(reason: unknown): void;
  readonly done: Promise<void>;
  finish(): void;
}
interface OperationQueue {
  nodes: OperationNode[];
  running?: OperationNode;
  scheduled: boolean;
}
interface OperationOptions {
  paused?: boolean;
  /** Synchronous start gate, evaluated in this node's original caller context before business. */
  beforeStart?: () => void;
  /** Captures the original turn's physical completion after its business result is known. */
  afterSettled?: () => Promise<unknown> | undefined;
}

/** One execution owner per session; every node retains its original caller's async context. */
export class SessionOperations {
  readonly #queues = new Map<string, OperationQueue>();
  readonly #handles = new WeakMap<object, OperationNode>();
  readonly #preparations = new Set<Promise<unknown>>();
  readonly #drainers = new Set<() => void>();
  readonly #observers = new Map<string, Set<() => void>>();

  constructor(
    private readonly signal: AbortSignal,
    private readonly onFailure: (error: unknown) => void,
    private readonly physicalCompletion?: (sessionId: string) => Promise<unknown> | undefined,
  ) {}

  get active(): number {
    let active = this.#preparations.size;
    for (const queue of this.#queues.values()) {
      if (queue.running !== undefined) active++;
      for (const node of queue.nodes) {
        if (node.state === "paused") break;
        active++;
      }
    }
    return active;
  }
  hasQueued(sessionId: string): boolean {
    return this.#queues.has(sessionId);
  }

  observe(sessionId: string, onChange: () => void): () => void {
    const observers = this.#observers.get(sessionId) ?? new Set<() => void>();
    this.#observers.set(sessionId, observers);
    observers.add(onChange);
    return () => {
      observers.delete(onChange);
      if (observers.size === 0 && this.#observers.get(sessionId) === observers)
        this.#observers.delete(sessionId);
    };
  }

  notify(sessionId: string): void {
    for (const observer of [...(this.#observers.get(sessionId) ?? [])]) {
      try {
        observer();
      } catch {
        try {
          process.stderr.write("Session state observer failed\n");
        } catch {
          /* Observation cannot reject accepted work. */
        }
      }
    }
  }

  own<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
    const owned = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.#preparations.add(owned);
    const clear = (): void => {
      this.#preparations.delete(owned);
    };
    void owned.then(clear, clear);
    try {
      resolve(operation());
    } catch (error) {
      reject(error);
    }
    return owned;
  }

  enqueue<T>(
    sessionId: string,
    operation: () => T | Promise<T>,
    options: OperationOptions = {},
  ): Promise<T> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    return this.admit(sessionId, operation, options).result;
  }

  admit<T>(
    sessionId: string,
    operation: () => T | Promise<T>,
    options: OperationOptions = {},
  ): SessionOperation<T> {
    this.signal.throwIfAborted();
    const wasBusy = this.hasQueued(sessionId);
    const queue: OperationQueue = this.#queues.get(sessionId) ?? { nodes: [], scheduled: false };
    this.#queues.set(sessionId, queue);
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
    const result = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    // A durable host can observe a result later without an unhandled rejection losing its owner.
    void result.catch(() => undefined);
    let start!: () => void, finish!: () => void, finishBusiness!: () => void;
    const businessDone = new Promise<void>((resolveDone) => {
      finishBusiness = resolveDone;
    });
    const ready = new Promise<void>((done) => {
      start = done;
    });
    const done = new Promise<void>((resolveDone) => {
      finish = resolveDone;
    });
    const node: OperationNode = {
      state: options.paused ? "paused" : "queued",
      businessReturned: false,
      businessDone,
      finishBusiness,
      start,
      reject,
      done,
      finish,
    };
    const afterSettled = options.afterSettled ?? (() => this.physicalCompletion?.(sessionId));
    const beforeStart = options.beforeStart;
    // Registered here, not in the pump: this continuation captures both original approval ALSs.
    void ready.then(async () => {
      if (node.state !== "running") return;
      try {
        this.signal.throwIfAborted();
        beforeStart?.();
        resolve(await operation());
      } catch (error) {
        this.#failure(error);
        reject(error);
      } finally {
        node.businessReturned = true;
        node.finishBusiness();
        try {
          await afterSettled?.();
          for (let recovery = node.recovery; recovery !== undefined; recovery = node.recovery) {
            await recovery;
            if (recovery !== node.recovery) continue;
            if (!node.recoveryFailed) break;
            await new Promise<void>((resolveChanged) => {
              node.recoveryChanged = resolveChanged;
            });
          }
        } catch (error) {
          node.state = "blocked";
          this.#failure(error);
          return; // Unknown physical completion keeps this owner and prevents another turn.
        }
        node.state = "settled";
        delete queue.running;
        node.finish();
        this.#advance(sessionId, queue);
      }
    });
    const pending = (): boolean => node.state === "queued" || node.state === "paused";
    const move = (before?: OperationNode): boolean => {
      if (!pending() || (before !== undefined && !queue.nodes.includes(before))) return false;
      if (before === node) return true;
      queue.nodes.splice(queue.nodes.indexOf(node), 1);
      queue.nodes.splice(
        before === undefined ? queue.nodes.length : queue.nodes.indexOf(before),
        0,
        node,
      );
      this.#advance(sessionId, queue);
      return true;
    };
    const handle: SessionOperation<T> = Object.freeze({
      result,
      done,
      get state() {
        return node.state;
      },
      pause: () => {
        if (node.state !== "queued") return false;
        node.state = "paused";
        this.#advance(sessionId, queue);
        return true;
      },
      resume: () => {
        if (node.state !== "paused" || this.signal.aborted) return false;
        node.state = "queued";
        this.#advance(sessionId, queue);
        return true;
      },
      withdraw: (reason: unknown = new Error("Queued input withdrawn")) => {
        if (!pending()) return false;
        this.#withdraw(sessionId, queue, node, reason);
        return true;
      },
      moveBefore: (other?: SessionOperation<unknown>) => {
        if (other === undefined) return move();
        const target = this.#handles.get(other);
        return target !== undefined && move(target);
      },
      prioritize: () => move(queue.nodes[0]),
    });
    this.#handles.set(handle, node);
    queue.nodes.push(node);
    if (!wasBusy) this.notify(sessionId);
    this.#advance(sessionId, queue);
    return handle;
  }

  #failure(error: unknown): void {
    try {
      this.onFailure(error);
    } catch {
      try {
        process.stderr.write("Session operation failure observer failed\n");
      } catch {
        /* Original result and physical owner remain authoritative. */
      }
    }
  }

  /** An explicit terminal request may recover its original predecessors, never run their business. */
  recoverBefore(
    sessionId: string,
    terminal: SessionOperation<unknown>,
    recover: () => Promise<void>,
  ): Promise<void> {
    return this.own(async () => {
      const queue = this.#queues.get(sessionId),
        target = this.#handles.get(terminal);
      const index = target === undefined ? -1 : (queue?.nodes.indexOf(target) ?? -1);
      if (queue === undefined || index < 0)
        throw new Error("Terminal operation is no longer pending");
      const predecessors = [
        ...(queue.running === undefined ? [] : [queue.running]),
        ...queue.nodes.slice(0, index),
      ];
      let abandoned = false;
      await Promise.all(
        predecessors.map((node) => {
          const previous = node.recovery;
          const attempt = node.businessDone.then(async () => {
            await previous;
            if (!abandoned && node.state !== "withdrawn") await recover();
          });
          // Failed recovery returns to its caller; only the original physical done releases FIFO.
          node.recovery = attempt.then(
            () => {
              if (!abandoned) node.recoveryFailed = false;
            },
            (error: unknown) => {
              abandoned = true;
              node.recoveryFailed = true;
              node.state = "blocked";
              terminal.withdraw(error);
            },
          );
          node.recoveryChanged?.();
          delete node.recoveryChanged;
          return attempt;
        }),
      );
    });
  }

  #withdraw(sessionId: string, queue: OperationQueue, node: OperationNode, reason: unknown): void {
    queue.nodes.splice(queue.nodes.indexOf(node), 1);
    node.state = "withdrawn";
    node.reject(reason);
    node.businessReturned = true;
    node.finishBusiness();
    node.finish();
    node.start(); // Release the captured continuation without executing the withdrawn operation.
    this.#advance(sessionId, queue);
  }

  #advance(sessionId: string, queue: OperationQueue): void {
    for (const wake of this.#drainers) wake();
    this.#drainers.clear();
    if (this.#queues.get(sessionId) !== queue || queue.running !== undefined) return;
    if (queue.nodes.length === 0) {
      this.#queues.delete(sessionId);
      this.notify(sessionId);
      return;
    }
    if (queue.scheduled || queue.nodes[0]?.state === "paused") return;
    queue.scheduled = true;
    queueMicrotask(() => {
      queue.scheduled = false;
      if (this.#queues.get(sessionId) !== queue || queue.running !== undefined) return;
      const node = queue.nodes[0];
      if (node?.state !== "queued") return;
      queue.nodes.shift();
      queue.running = node;
      node.state = "running";
      node.start();
    });
  }

  stopPending(): void {
    for (const [sessionId, queue] of [...this.#queues])
      for (const node of [...queue.nodes])
        if (node.state === "queued" || node.state === "paused")
          this.#withdraw(sessionId, queue, node, this.signal.reason);
  }

  /** Shutdown must reach resource cleanup even while an original physical owner remains. */
  drainBusiness(): Promise<void> {
    return this.#drain(true);
  }

  drain(): Promise<void> {
    return this.#drain(false);
  }

  async #drain(businessOnly: boolean): Promise<void> {
    for (;;) {
      let wake!: () => void;
      const changed = new Promise<void>((resolve) => {
        wake = resolve;
      });
      this.#drainers.add(wake);
      try {
        const waiting: Promise<unknown>[] = [...this.#preparations];
        for (const queue of this.#queues.values()) {
          if (queue.running !== undefined && (!businessOnly || !queue.running.businessReturned))
            waiting.push(businessOnly ? queue.running.businessDone : queue.running.done);
          for (const node of queue.nodes) {
            if (node.state === "paused") break;
            waiting.push(businessOnly ? node.businessDone : node.done);
          }
        }
        if (waiting.length === 0) return; // Saved paused inputs own no physical operation.
        await Promise.race([Promise.allSettled(waiting), changed]);
      } finally {
        this.#drainers.delete(wake);
      }
    }
  }
}
