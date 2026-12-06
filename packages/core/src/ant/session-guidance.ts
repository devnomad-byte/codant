import { ConfigError } from "../model/types.js";

export type SessionGuidanceCloseReason = "completed" | "limit" | "failed" | "cancelled";
export interface SessionGuidanceStatus {
  readonly guidanceOpen: boolean;
  readonly reason?: string;
}

/** Host callbacks run in the original Task context, never the posting connection's ALS. */
export interface SessionGuidanceConsumer {
  readonly hasPending: () => boolean;
  /** Resolve only after the original history, model-view and queue adoption are confirmed. */
  readonly consume: () => Promise<void>;
  /** Confirm unconsumed inputs and retained resources after synchronous admission sealing. */
  readonly settle: (reason: SessionGuidanceCloseReason) => Promise<void>;
}

/** One Task's sampling boundary, with one original supervised host-close promise. */
export class SessionGuidanceChannel {
  readonly #consumer: SessionGuidanceConsumer;
  #state: "created" | "open" | "sealed" = "created";
  #reason: SessionGuidanceCloseReason | undefined;
  #consuming: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #closeFailed = false;
  #closed = false;

  constructor(
    consumer: SessionGuidanceConsumer,
    private readonly assertCurrent: () => void,
    private readonly changed: () => void,
  ) {
    this.#consumer = Object.freeze({
      hasPending: consumer.hasPending.bind(consumer),
      consume: consumer.consume.bind(consumer),
      settle: consumer.settle.bind(consumer),
    });
  }

  status(): SessionGuidanceStatus {
    return this.#state === "open"
      ? { guidanceOpen: true }
      : {
          guidanceOpen: false,
          reason: this.#state === "created" ? "原任务尚未进入指导消费循环" : "原任务指导已封口",
        };
  }

  open(): void {
    this.assertCurrent();
    if (this.#state !== "created") throw new ConfigError("原任务指导通道不能再次开放");
    this.#state = "open";
    this.changed();
  }

  assertConsuming(): void {
    this.assertCurrent();
    if (this.#state !== "open" || this.#consuming === undefined)
      throw new ConfigError("原指导尚未进入Worker安全消费边界");
  }

  async consume(): Promise<void> {
    this.assertCurrent();
    if (this.#state !== "open" || this.#consuming !== undefined)
      throw new ConfigError("原任务指导通道不可消费或原消费尚未确认");
    if (!this.#consumer.hasPending()) return;
    const pending = Promise.resolve().then(() => {
      this.assertCurrent();
      if (this.#state !== "open") throw new ConfigError("原任务指导已封口，未进入消费");
      return this.#consumer.consume();
    });
    this.#consuming = pending;
    try {
      await pending;
      this.assertCurrent();
    } catch (error) {
      this.seal("failed");
      throw error;
    } finally {
      this.#consuming = undefined;
    }
  }

  /** The final empty check and seal are one synchronous decision before Worker returns. */
  continueOrSeal(canContinue: boolean): boolean {
    this.assertCurrent();
    if (this.#state !== "open" || this.#consuming !== undefined)
      throw new ConfigError("原任务指导的最终消费边界未确认");
    const pending = this.#consumer.hasPending();
    if (pending && canContinue) return true;
    this.seal(pending ? "limit" : "completed");
    return false;
  }

  seal(reason: SessionGuidanceCloseReason): void {
    if (this.#state === "sealed") return;
    this.#state = "sealed";
    this.#reason = reason;
    this.changed();
  }

  close(reason: SessionGuidanceCloseReason): Promise<void> {
    this.seal(reason);
    if (this.#closing === undefined) {
      const pending = this.#consuming;
      const closing = (this.#closing = Promise.resolve().then(async () => {
        // A failed consume still owns host cleanup; settle must confirm its actual resources.
        if (pending !== undefined) await pending.catch(() => undefined);
        await this.#consumer.settle(this.#reason ?? reason);
        this.#closed = true;
      }));
      void closing.then(undefined, () => {
        if (this.#closing === closing) this.#closeFailed = true;
      });
    }
    return this.#closing;
  }

  /** An explicit resource recovery may retry settlement, never consumption or sampling. */
  retryClose(): Promise<void> {
    if (this.#state !== "sealed")
      return Promise.reject(new ConfigError("原指导尚未封口，不能恢复收束"));
    if (this.#closeFailed && this.#consuming === undefined) {
      this.#closing = undefined;
      this.#closeFailed = false;
    }
    return this.close(this.#reason ?? "failed");
  }

  assertSettled(): void {
    if (!this.#closed) throw new ConfigError("原任务指导收束未确认，原物理所有者保留");
  }
}
