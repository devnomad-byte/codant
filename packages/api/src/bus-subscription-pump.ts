import type { Socket } from "node:net";
import type { BusEvent, PheromoneBus, Subscription } from "@codant/core/bus";
import type { ConnectionDrain } from "./connection-drain.js";
import { busStateParamsSchema, busSubscribeParamsSchema } from "./protocol.js";

/** Per-connection bus subscription and its bounded event queue. */
export class BusSubscriptionPump {
  #replay: readonly BusEvent[] = [];
  #index = 0;
  readonly #live: BusEvent[] = [];
  #scheduled: NodeJS.Immediate | undefined;
  #subscription: Subscription | undefined;
  #closed = false;
  #ending = false;
  #writing = false;
  #blocked = false;
  #finish: (() => void) | undefined;
  readonly #queueCapacity: number;

  constructor(
    private readonly bus: PheromoneBus,
    private readonly socket: Socket,
    private readonly drain: ConnectionDrain,
    private readonly send: (value: unknown, complete?: (error?: Error | null) => void) => boolean,
    capacity: number,
  ) {
    this.#queueCapacity = capacity;
    socket.once("end", this.#onEnd);
    socket.on("drain", this.#onDrain);
  }

  get subscribed(): boolean {
    return this.#subscription !== undefined;
  }

  /** Original bus query/subscription dispatch, kept beside its existing connection owner. */
  handle(
    id: string,
    method: string,
    params: unknown,
    fail: (id: string, code: number, message: string) => void,
    failOperation: (id: string, error: unknown) => void,
  ): boolean {
    if (method === "bus/state") {
      const input = busStateParamsSchema.safeParse(params);
      if (!input.success) fail(id, -32602, "Invalid params");
      else
        try {
          this.send({ jsonrpc: "2.0", id, result: this.bus.state(input.data.taskId) });
        } catch (error) {
          failOperation(id, error);
        }
    } else if (method === "bus/subscribe") {
      if (this.subscribed) {
        fail(id, -32012, "Already subscribed");
        return true;
      }
      const input = busSubscribeParamsSchema.safeParse(params);
      if (!input.success) fail(id, -32602, "Invalid params");
      else
        try {
          const lastSeq = this.subscribe(input.data.fromSeq);
          if (lastSeq !== undefined) this.send({ jsonrpc: "2.0", id, result: { lastSeq } });
        } catch (error) {
          failOperation(id, error);
        }
    } else return false;
    return true;
  }

  subscribe(fromSeq: number | undefined): number {
    const sub = this.bus.subscribe(fromSeq, this.#enqueueEvent);
    this.#subscription = sub;
    // Replay is already bounded by the bus log; live gets its own independent limit.
    this.#replay = sub.replay;
    this.drain.run(
      () =>
        new Promise<void>((resolve) => {
          this.#finish = resolve;
        }),
      () => this.dispose(),
    );
    this.#schedule();
    return sub.lastSeq;
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscription?.unsubscribe();
    if (this.#scheduled !== undefined) clearImmediate(this.#scheduled);
    this.socket.removeListener("end", this.#onEnd);
    this.socket.removeListener("drain", this.#onDrain);
    this.#replay = [];
    this.#live.length = 0;
    this.#finish?.();
    this.#finish = undefined;
  }

  readonly #onEnd = (): void => {
    this.#ending = true;
    this.#subscription?.unsubscribe();
    this.#schedule();
  };

  readonly #onDrain = (): void => {
    this.#blocked = false;
    this.#schedule();
  };

  #schedule(): void {
    if (this.#closed || this.#scheduled !== undefined) return;
    this.#scheduled = setImmediate(() => {
      this.#scheduled = undefined;
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#closed) return;
    if (!this.drain.alive) {
      this.dispose();
      return;
    }
    if (this.#writing) return;
    const replay = this.#index < this.#replay.length;
    const event = replay ? this.#replay[this.#index] : this.#live[0];
    if (event === undefined) {
      if (this.#ending) this.dispose();
      return;
    }
    if (this.#blocked || this.socket.writableNeedDrain) return;
    let params = event;
    if (
      event.kind === "signal/rejected" &&
      event.amount !== undefined &&
      !Number.isSafeInteger(event.amount)
    ) {
      const { amount, ...envelope } = event;
      params = {
        ...envelope,
        message: `${event.message === undefined ? "" : `${event.message}; `}attempted amount: ${amount}`,
      };
    }
    this.#writing = true;
    const writable = this.send({ jsonrpc: "2.0", method: "bus/event", params }, (error) => {
      if (this.#closed) return;
      this.#writing = false;
      if (error || !this.drain.alive) {
        this.dispose();
        return;
      }
      if (replay) this.#index++;
      else this.#live.shift();
      this.#schedule();
    });
    // A synchronous callback schedules, never recurses past this write's return value.
    if (!writable) this.#blocked = true;
  }

  readonly #enqueueEvent = (event: BusEvent): void => {
    if (this.#closed || this.#ending) return;
    this.#live.push(event);
    if (this.#live.length > this.#queueCapacity) {
      try {
        this.send({
          jsonrpc: "2.0",
          method: "bus/dropped",
          params: { lastSeq: this.bus.lastSeq() },
        });
      } finally {
        this.dispose();
        this.socket.destroy();
      }
      return;
    }
    this.#schedule();
  };
}
