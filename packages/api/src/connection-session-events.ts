import { isDroppableEvent } from "@codant/core/ant";

import { MAX_FRAME_BYTES } from "./framing.js";
import type { SessionEventWire } from "./session-event-protocol.js";
import type { SessionEventWriter } from "./session-events.js";
import {
  SESSION_OUTPUT_UNAVAILABLE,
  type SessionOutputFallback,
} from "./session-output-protocol.js";

/** The original connection writes the same complete frozen envelope it preflighted. */
export function connectionSessionWriter(host: {
  protocolVersion(): string;
  supportsSearchStatusEvents?(): boolean;
  alive(): boolean;
  backlogged(): boolean;
  send(value: unknown): boolean;
  sendDroppable(value: unknown): void;
  sendSessionOutput(
    value: unknown,
    fallback: Extract<SessionOutputFallback, { method: string }>,
  ): boolean;
}): SessionEventWriter {
  const prepared = new WeakMap<SessionEventWire, object>();
  const prepare = (params: SessionEventWire): object => {
    const envelope = Object.freeze({ jsonrpc: "2.0", method: "session/event", params });
    if (Buffer.byteLength(JSON.stringify(envelope) + "\n", "utf8") > MAX_FRAME_BYTES)
      throw new Error("计划完整通知超过64KiB，请缩短清单或说明");
    prepared.set(params, envelope);
    return envelope;
  };
  return {
    get protocolVersion() {
      return host.protocolVersion();
    },
    get supportsSearchStatusEvents() {
      return host.supportsSearchStatusEvents?.() === true;
    },
    get alive() {
      return host.alive();
    },
    backlogged: () => host.backlogged(),
    preflightNotification: (params) => {
      prepare(params);
    },
    writeNotification: (params) => {
      const envelope =
        prepared.get(params) ?? Object.freeze({ jsonrpc: "2.0", method: "session/event", params });
      prepared.delete(params);
      if (isDroppableEvent(params.type)) {
        host.sendDroppable(envelope);
        return;
      }
      if (params.type !== "turn/completed" || params.reply === undefined) {
        host.send(envelope);
        return;
      }
      const { sessionId, turnId, seq, at, durationMs, antId } = params;
      host.sendSessionOutput(envelope, {
        jsonrpc: "2.0",
        method: "session/event",
        params: {
          type: "turn/completed",
          sessionId,
          turnId,
          seq,
          at,
          summary: SESSION_OUTPUT_UNAVAILABLE,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(antId === undefined ? {} : { antId }),
        },
      });
    },
  };
}
