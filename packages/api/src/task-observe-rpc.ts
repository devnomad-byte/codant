import type { PheromoneBus } from "@codant/core/bus";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { freezeSessionEventWire } from "./session-event-protocol.js";
import type { SessionEventWire } from "./session-event-protocol.js";
import type { SessionEventRouter, SessionEventWriter } from "./session-events.js";
import type { TaskQuery } from "./task-query.js";
import {
  taskObserveParamsSchema,
  taskObserveResponseSchema,
  taskUnobserveResponseSchema,
  taskEventNotificationSchema,
} from "./task-observe-protocol.js";

interface TaskObservationHost {
  readonly bus: PheromoneBus;
  readonly events: SessionEventRouter | undefined;
  readonly queries: TaskQuery | undefined;
  readonly protocolVersion: string;
  readonly supportsSearchStatusEvents?: boolean;
  readonly alive: boolean;
  backlogged(): boolean;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** A transport observer subscribes only to the original Task emitter; it owns no task cancellation. */
export class TaskObservationRequests {
  readonly #writers = new Map<string, SessionEventWriter>();
  #disposed = false;
  constructor(private readonly host: TaskObservationHost) {}

  get supported(): boolean {
    return this.host.events !== undefined && this.host.queries?.planSupported === true;
  }

  dispose(): void {
    this.#disposed = true;
    for (const writer of this.#writers.values()) this.host.events?.unbind(writer);
    this.#writers.clear();
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "task/observe" && method !== "task/unobserve") return false;
    if (id.length > 256) {
      this.host.fail(null, -32602, "Task observer request id exceeds 256 characters");
      return true;
    }
    if (
      this.#disposed ||
      !this.host.alive ||
      !this.supported ||
      this.host.protocolVersion !== DAILY_PROTOCOL_VERSION
    ) {
      this.host.fail(
        id,
        -32601,
        "Task observation requires the original task source and protocol0.13",
      );
      return true;
    }
    const parsed = taskObserveParamsSchema.safeParse(params);
    if (!parsed.success) {
      this.host.fail(id, -32602, "Invalid params");
      return true;
    }
    const taskId = parsed.data.taskId;
    try {
      const previous = this.#writers.get(taskId);
      if (method === "task/unobserve") {
        if (previous !== undefined) {
          (this.host.events as SessionEventRouter).unbind(previous);
          this.#writers.delete(taskId);
        }
        this.host.send({
          jsonrpc: "2.0",
          id,
          result: taskUnobserveResponseSchema.parse({ taskId, ok: previous !== undefined }),
        });
        return true;
      }
      this.host.bus.delegationHistory(taskId); // Pure original read; unknown or destroyed source stays an error.
      if (previous === undefined && this.#writers.size >= 16) {
        this.host.fail(
          id,
          -32045,
          "This connection already observes16 tasks; close an old observation",
        );
        return true;
      }
      if (previous === undefined) {
        const prepared = new WeakMap<SessionEventWire, object>();
        const prepare = (event: SessionEventWire): object => {
          const parsedEvent = taskEventNotificationSchema.parse({ taskId, event });
          const params = Object.freeze({
            taskId,
            event: freezeSessionEventWire(parsedEvent.event),
          });
          const envelope = Object.freeze({ jsonrpc: "2.0", method: "task/event", params });
          if (Buffer.byteLength(JSON.stringify(envelope) + "\n", "utf8") > MAX_FRAME_BYTES)
            throw new Error("Complete Task event exceeds64KiB; original plan remains unchanged");
          prepared.set(event, envelope);
          return envelope;
        };
        const host = this.host;
        const alive = () => !this.#disposed && host.alive;
        const writer: SessionEventWriter = {
          protocolVersion: DAILY_PROTOCOL_VERSION,
          supportsSearchStatusEvents: this.host.supportsSearchStatusEvents === true,
          get alive() {
            return alive();
          },
          backlogged: () => host.backlogged(),
          preflightNotification: (event) => {
            prepare(event);
          },
          writeNotification: (event) => {
            const envelope = prepared.get(event) ?? prepare(event);
            prepared.delete(event);
            if (!host.send(envelope)) throw new Error("Original Task event connection is closed");
          },
        };
        this.#writers.set(taskId, writer);
        (this.host.events as SessionEventRouter).bindTask(taskId, writer);
      }
      if (
        !this.host.send({
          jsonrpc: "2.0",
          id,
          result: taskObserveResponseSchema.parse({
            taskId,
            status: "observing",
            recovery: "task/plan",
          }),
        })
      ) {
        const writer = this.#writers.get(taskId) as SessionEventWriter;
        (this.host.events as SessionEventRouter).unbind(writer);
        this.#writers.delete(taskId);
      }
    } catch (error) {
      this.host.failOperation(id, error);
    }
    return true;
  }
}
