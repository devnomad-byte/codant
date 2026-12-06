import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  modelCapacityChangedSchema,
  type ModelCapacityActivity,
} from "@codant/api/model-capacity-protocol";
import type { ModelCapacityState } from "@codant/api/model-capacity-client";
import type { TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";
import { capacityHelp, executeCapacityCommand, parseCapacityCommand } from "../capacity-command.js";
import { asciiCapacityDetail, capacityStateText } from "../capacity-display.js";

/** Original connection notifications mark the visible snapshot stale; refresh is explicit. */
export function useDaemonCapacity(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  events: RefObject<(event: TuiDaemonEvent) => void>,
  sessionIdRef: RefObject<string | undefined>,
  onActivity: (value: ModelCapacityActivity | undefined) => void,
  ascii = false,
): {
  command: (text: string) => Promise<void>;
  bind: (client: TuiDaemonClient) => () => void;
} {
  const saved = useRef<ModelCapacityState | undefined>(undefined);
  const pending = useRef(false);
  const mounted = useRef(true);
  const latest = useRef<{ instanceId: string; seq: string } | undefined>(undefined);
  const show = useCallback(
    (value: ModelCapacityState, stale: boolean) => {
      events.current({
        kind: "plan-update",
        key: "model-capacity",
        text: capacityStateText(value, stale, ascii),
      });
    },
    [events, ascii],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const bind = useCallback(
    (client: TuiDaemonClient): (() => void) => {
      let active = true;
      const reset = (): void => {
        if (!active || clientRef.current !== client) return;
        onActivity(undefined);
        if (saved.current !== undefined) show(saved.current, true);
      };
      const changed = (notification: unknown): void => {
        if (!active || clientRef.current !== client) return;
        // A reconnect replaces the feature's captured socket; resolve it at notification time.
        const seq = client.capacity.changed(notification),
          instanceId = client.instanceId;
        if (seq === undefined || instanceId === undefined) return;
        const previous = latest.current;
        if (previous?.instanceId === instanceId && BigInt(seq) < BigInt(previous.seq)) return;
        latest.current = { instanceId, seq };
        const parsed = modelCapacityChangedSchema.safeParse(notification);
        if (parsed.success) {
          const activity = parsed.data.params.activity;
          if (activity === null) onActivity(undefined);
          else if (activity?.sessionId === sessionIdRef.current) onActivity(activity);
        }
        const value = saved.current;
        if (
          value !== undefined &&
          (value.instanceId !== instanceId || BigInt(seq) > BigInt(value.seq))
        )
          show(value, true);
      };
      client.on("capacityChanged", changed);
      client.on("stateChange", reset);
      reset();
      return () => {
        active = false;
        client.off("capacityChanged", changed);
        client.off("stateChange", reset);
      };
    },
    [clientRef, show, sessionIdRef, onActivity],
  );
  const command = useCallback(
    async (text: string) => {
      if (pending.current) {
        events.current({
          kind: "system",
          text: ascii
            ? "The original capacity operation is still pending. Use its ID to check the result and do not resend."
            : "原容量操作仍在等待，请勿重复发送；原操作ID可以查回。",
        });
        return;
      }
      pending.current = true;
      try {
        if (text.length > 2048) throw new Error(capacityHelp(ascii));
        const args = (text.match(/"(?:\\.|[^"\\])*"|\S+/gu) ?? []).map((value) =>
          value.startsWith('"') ? (JSON.parse(value) as string) : value,
        );
        const command = parseCapacityCommand(args, ascii);
        if (command.action === "help") {
          events.current({ kind: "system", text: capacityHelp(ascii) });
          return;
        }
        const client = clientRef.current;
        if (client === undefined || !client.connected)
          throw new Error(
            ascii
              ? "The daemon is disconnected. The previous snapshot is retained. Check an unconfirmed probe by its original ID."
              : "daemon 未连接；保留原容量快照，未知探测只能按原ID查回。",
          );
        const result = await executeCapacityCommand(
          command,
          client.capacity,
          (message, kind) => {
            if (mounted.current)
              events.current(
                kind === "state"
                  ? { kind: "plan-update", key: "model-capacity", text: message }
                  : { kind: "system", text: message },
              );
          },
          ascii,
        );
        if (result.snapshot !== undefined && mounted.current) {
          saved.current = result.snapshot;
          const observed = latest.current;
          if (
            observed !== undefined &&
            (observed.instanceId !== result.snapshot.instanceId ||
              BigInt(observed.seq) > BigInt(result.snapshot.seq))
          )
            show(result.snapshot, true);
        }
      } catch (error) {
        if (mounted.current) {
          const fallback = ascii
            ? "Capacity operation unconfirmed. Use the original operation ID to check the result."
            : "容量操作未确认，请按原ID查回。";
          const message = error instanceof Error ? error.message : fallback;
          const text =
            ascii && /[^ -~\n]/u.test(message)
              ? `${fallback} Details (JSON): ${asciiCapacityDetail(message)}`
              : message;
          events.current({ kind: "system", text });
        }
      } finally {
        pending.current = false;
      }
    },
    [clientRef, events, show, ascii],
  );
  return { command, bind };
}
