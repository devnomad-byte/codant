/** One lazy fixed Worker; logical job deadlines do not release its physical ownership. */
import { Worker } from "node:worker_threads";
import { assertBoundedJson, protocolRecord } from "./protocol.js";
import { assertMcpSchemaTask, assertMcpSchemaReply, MCP_SCHEMA_JOB_MS } from "./schema-boundary.js";
import type { McpSchemaTask, McpSchemaReply } from "./schema-boundary.js";

interface SchemaJob {
  readonly id: number;
  readonly task: McpSchemaTask;
  readonly bytes: number;
  readonly finish: (error?: unknown, reply?: McpSchemaReply) => void;
}
interface SchemaThread {
  readonly worker: Worker;
  readonly epoch: number;
  readonly exited: Promise<void>;
  exitConfirmed: boolean;
  terminationConfirmed: boolean;
  closing?: Promise<void>;
  status: "ready" | "closing" | "close_failed";
  cause?: unknown;
}
export class McpSchemaOwner {
  #thread: SchemaThread | undefined;
  #nextEpoch = 0;
  #nextJob = 0;
  readonly #jobs = new Map<number, SchemaJob>();
  readonly #queue: SchemaJob[] = [];
  #active: SchemaJob | undefined;
  #bytes = 0;
  #closed = false;
  readonly #shutdowns = new Set<Promise<void>>();
  readonly #failures: unknown[] = [];
  constructor(readonly onInvalidate?: (epoch: number, cause: unknown) => void) {}
  get epoch(): number | undefined {
    return this.#thread?.status === "ready" ? this.#thread.epoch : undefined;
  }
  get state(): Readonly<{
    status: "idle" | "ready" | "closing" | "close_failed" | "closed";
    epoch?: number;
    cause?: unknown;
  }> {
    const thread = this.#thread;
    return Object.freeze(
      thread
        ? {
            status: thread.status,
            epoch: thread.epoch,
            ...(thread.cause === undefined ? {} : { cause: thread.cause }),
          }
        : { status: this.#closed ? "closed" : "idle" },
    );
  }
  #create(): SchemaThread {
    if (this.#closed) throw new Error("MCP schema owner is closed");
    if (this.#thread) {
      if (this.#thread.status !== "ready")
        throw new Error("MCP schema close_failed or closing; original Worker must drain first");
      return this.#thread;
    }
    const epoch = ++this.#nextEpoch;
    const worker = new Worker(new URL("./schema-worker.js", import.meta.url), {
      eval: false,
      execArgv: [],
      env: {},
      workerData: { epoch },
      // JS engine limits only. Bun ignores these; neither runtime has an absolute RSS bound.
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    let exit!: () => void;
    const thread: SchemaThread = {
      worker,
      epoch,
      exited: new Promise((resolve) => {
        exit = resolve;
      }),
      exitConfirmed: false,
      terminationConfirmed: false,
      status: "ready",
    };
    this.#thread = thread;
    worker.on("message", (message: unknown) => this.#message(thread, message));
    worker.on("messageerror", (error: unknown) => this.#fault(thread, error));
    worker.on("error", (error: unknown) => this.#fault(thread, error));
    worker.once("exit", () => {
      thread.exitConfirmed = true;
      exit();
      if (thread.status === "ready") this.#fault(thread, new Error("MCP schema Worker exited"));
      this.#release(thread);
    });
    return thread;
  }
  run(
    task: McpSchemaTask,
    options: { signal?: AbortSignal; expectedEpoch?: number } = {},
  ): Promise<{ epoch: number; reply: McpSchemaReply }> {
    try {
      assertMcpSchemaTask(task);
      options.signal?.throwIfAborted();
      if (this.#closed || this.#jobs.size >= 128)
        throw new Error("MCP schema owner closed or queue exceeds 128 jobs");
      const bytes = Buffer.byteLength(JSON.stringify(task));
      if (this.#bytes + bytes > 8 * 1024 * 1024) throw new Error("MCP schema queue exceeds 8 MiB");
      if (options.expectedEpoch !== undefined && this.epoch !== options.expectedEpoch)
        throw new Error("MCP schema epoch changed; prepare the complete catalog again");
      const thread = this.#create(),
        id = ++this.#nextJob;
      // Clone before queueing so caller mutations cannot change the approved data/schema.
      const copied = JSON.parse(JSON.stringify(task)) as McpSchemaTask;
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const onAbort = (): void =>
          this.#fault(thread, options.signal?.reason ?? new Error("MCP schema job cancelled"));
        const job: SchemaJob = {
          id,
          task: copied,
          bytes,
          finish: (error, reply) => {
            if (!this.#jobs.delete(id)) return;
            this.#bytes -= bytes;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            if (error !== undefined) reject(error);
            else if (reply !== undefined) resolve({ epoch: thread.epoch, reply });
            else reject(new Error("MCP schema reply is missing"));
          },
        };
        timer = setTimeout(
          () => this.#fault(thread, new Error("MCP schema job exceeded 2s including queue wait")),
          MCP_SCHEMA_JOB_MS,
        );
        this.#jobs.set(id, job);
        this.#bytes += bytes;
        this.#queue.push(job);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) onAbort();
        else this.#dispatch(thread);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }
  #dispatch(thread: SchemaThread): void {
    if (this.#thread !== thread || thread.status !== "ready" || this.#active) return;
    const job = this.#queue.shift();
    if (!job) return;
    this.#active = job;
    try {
      thread.worker.postMessage({ epoch: thread.epoch, id: job.id, task: job.task });
    } catch (error) {
      this.#fault(thread, error);
    }
  }
  #message(thread: SchemaThread, message: unknown): void {
    if (this.#thread !== thread || thread.status !== "ready") return;
    try {
      assertBoundedJson(message, 5 * 1024 * 1024, 12, 8192);
      const job = this.#active;
      if (
        !protocolRecord(message) ||
        message.epoch !== thread.epoch ||
        !job ||
        message.id !== job.id ||
        this.#jobs.get(job.id) !== job ||
        Object.hasOwn(message, "failure")
      )
        throw new Error("MCP schema Worker returned an invalid or failed job");
      assertMcpSchemaReply(message.reply, job.task);
      this.#active = undefined;
      job.finish(undefined, message.reply);
      this.#dispatch(thread);
    } catch (error) {
      this.#fault(thread, error);
    }
  }
  #fault(thread: SchemaThread, cause: unknown): void {
    if (this.#thread !== thread || thread.status !== "ready") return;
    thread.status = "closing";
    thread.cause = cause;
    for (const job of [...this.#jobs.values()]) job.finish(cause);
    this.#queue.length = 0;
    this.#active = undefined;
    try {
      this.onInvalidate?.(thread.epoch, cause);
    } catch (error) {
      if (this.#failures.length < 128) this.#failures.push(error);
    }
    this.#terminate(thread);
  }
  #terminate(thread: SchemaThread): void {
    if (thread.closing) return;
    thread.status = "closing";
    let terminate: Promise<number>;
    try {
      terminate = Promise.resolve(thread.worker.terminate());
    } catch (error) {
      terminate = Promise.reject(error);
    }
    const confirmation = terminate.then(() => {
      thread.terminationConfirmed = true;
      this.#release(thread);
      return thread.exited;
    });
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              "MCP schema close_failed: original exit and termination were not both confirmed",
              { cause: thread.cause },
            ),
          ),
        MCP_SCHEMA_JOB_MS,
      );
    });
    const closing = Promise.race([confirmation, deadline])
      .then(
        () => {
          this.#release(thread);
        },
        (error: unknown) => {
          thread.status = "close_failed";
          thread.cause = new AggregateError(
            [...(thread.cause === undefined ? [] : [thread.cause]), error],
            "MCP schema close_failed",
          );
          if (this.#failures.length < 128) this.#failures.push(thread.cause);
          throw thread.cause;
        },
      )
      .finally(() => {
        clearTimeout(timer);
        this.#shutdowns.delete(closing);
      });
    thread.closing = closing;
    this.#shutdowns.add(closing);
    void closing.catch(() => undefined);
  }
  #release(thread: SchemaThread): void {
    if (this.#thread === thread && thread.exitConfirmed && thread.terminationConfirmed)
      this.#thread = undefined;
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const thread = this.#thread;
    if (thread?.status === "ready") this.#fault(thread, new Error("MCP schema owner closed"));
  }
  /** Last enabled server retired: release the current entity without closing the daemon owner. */
  async deactivate(): Promise<void> {
    const thread = this.#thread;
    if (thread?.status === "ready")
      this.#fault(thread, new Error("MCP schema owner has no enabled servers"));
    while (this.#shutdowns.size) await Promise.allSettled([...this.#shutdowns]);
    if (thread && this.#thread === thread)
      throw thread.cause ?? new Error("MCP schema original Worker remains unconfirmed");
  }
  async drain(): Promise<void> {
    if (!this.#closed) throw new Error("MCP schema owner must close before drain");
    while (this.#shutdowns.size) await Promise.allSettled([...this.#shutdowns]);
    if (this.#thread || this.#failures.length)
      throw new AggregateError(
        [
          ...this.#failures,
          ...(this.#thread
            ? [this.#thread.cause ?? new Error("MCP schema original owner remains unconfirmed")]
            : []),
        ],
        "MCP schema owner failed to drain",
      );
  }
}
