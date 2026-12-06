import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { SessionEventWire } from "@codant/api/protocol";
import type { TuiDaemonClient, SessionState } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";
import { PlanProjection } from "./plan-projection.js";
import type { InputQueueState } from "./input-queue-observer.js";
import type { QueueChange } from "./connection-input-queue.js";

interface SessionPlanOptions {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  busyRef: RefObject<boolean>;
  planTurnEpochRef: RefObject<number>;
  state: Pick<SessionState, "status" | "sessionId" | "busy">;
  queue: InputQueueState;
  sessionOwner(): { owner: object; isCurrent(): boolean };
}
interface Binding {
  readonly client: TuiDaemonClient;
  readonly id: string;
  readonly owner: object;
  readonly current: () => boolean;
  readonly projection: PlanProjection;
}

/** Actual Session stream + resume/reconnect restoration, using one captured plan client. */
export function useDaemonPlans(options: SessionPlanOptions) {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    onEventRef,
    busyRef,
    planTurnEpochRef,
    sessionOwner,
    state,
    queue,
  } = options;
  const bindingRef = useRef<Binding | undefined>(undefined);
  const activityRevisionRef = useRef(0);
  const ensure = useCallback((): PlanProjection | undefined => {
    const client = clientRef.current,
      id = sessionIdRef.current;
    if (!client?.connected || id === undefined || sessionChangeRef.current !== undefined) return;
    const identity = sessionOwner(),
      old = bindingRef.current;
    if (
      old !== undefined &&
      old.client === client &&
      old.id === id &&
      old.owner === identity.owner &&
      old.current()
    )
      return old.projection;
    old?.projection.dispose();
    const plans = client.plans;
    const current = (): boolean =>
      identity.isCurrent() &&
      clientRef.current === client &&
      client.connected &&
      sessionIdRef.current === id &&
      sessionChangeRef.current === undefined;
    const projection = new PlanProjection(
      { kind: "session", id },
      {
        current,
        read: (cursor) =>
          plans.session({ sessionId: id, limit: 64, ...(cursor === undefined ? {} : { cursor }) }),
      },
      (value) => {
        if (sessionIdRef.current === id)
          onEventRef.current({ kind: "plan-update", key: value.key, text: value.text });
      },
      (key) => {
        if (current()) onEventRef.current({ kind: "plan-clear", key });
      },
    );
    bindingRef.current = { client, id, owner: identity.owner, current, projection };
    return projection;
  }, [clientRef, sessionIdRef, sessionChangeRef, onEventRef, sessionOwner]);
  const receivePlan = useCallback(
    (event: SessionEventWire): void => {
      if (event.type === "plan/updated") ensure()?.receive(event);
    },
    [ensure],
  );
  const disconnectPlan = useCallback((): void => {
    const old = bindingRef.current;
    if (old !== undefined && old.id === sessionIdRef.current) old.projection.disconnected();
    old?.projection.dispose();
    bindingRef.current = undefined;
  }, [sessionIdRef]);
  useEffect(() => {
    if (state.status !== "connected") {
      disconnectPlan();
      return;
    }
    const projection = ensure(),
      client = clientRef.current,
      id = sessionIdRef.current;
    if (projection === undefined || client === undefined || id === undefined) return;
    projection.invalidateAutomatic();
    let cancelled = false;
    const revision = activityRevisionRef.current;
    const turnEpoch = planTurnEpochRef.current;
    const current = (): boolean =>
      !cancelled &&
      revision === activityRevisionRef.current &&
      turnEpoch === planTurnEpochRef.current &&
      bindingRef.current?.projection === projection &&
      clientRef.current === client &&
      client.connected &&
      sessionIdRef.current === id &&
      !busyRef.current;
    const pair = client.inputQueue;
    const observing = pair?.client.supported === true;
    const changed = (event: QueueChange): void => {
      if (event.sessionId === id && clientRef.current === client && client.inputQueue === pair) {
        activityRevisionRef.current++;
        projection.invalidateAutomatic();
      }
    };
    if (observing) client.on("inputChanged", changed);
    if (!state.busy && !busyRef.current) {
      if (pair === undefined || !pair.client.supported)
        void projection.restoreAutomatically(current);
      else if (queue.phase === "failed" && queue.sessionId === id)
        projection.unavailable("会话活动状态未确认，计划暂未刷新。");
      else if (
        queue.phase === "ready" &&
        queue.sessionId === id &&
        queue.page !== undefined &&
        queue.activity !== undefined &&
        queue.page.queueVersion === queue.activity.queueVersion &&
        queue.activity.activity === undefined
      ) {
        const version = queue.activity.queueVersion;
        void pair.client.activity(id).then(
          (activity) => {
            if (
              current() &&
              client.inputQueue === pair &&
              activity.queueVersion === version &&
              activity.activity === undefined
            )
              void projection.restoreAutomatically(current);
          },
          () => {
            if (current() && client.inputQueue === pair)
              projection.unavailable("会话活动状态未确认，计划暂未刷新。");
          },
        );
      }
    }
    return () => {
      cancelled = true;
      if (observing) client.off("inputChanged", changed);
      projection.invalidateAutomatic();
    };
  }, [
    state.status,
    state.sessionId,
    state.busy,
    queue.phase,
    queue.sessionId,
    queue.page?.queueVersion,
    queue.activity,
    ensure,
    disconnectPlan,
  ]);
  useEffect(
    () => () => {
      bindingRef.current?.projection.dispose();
      bindingRef.current = undefined;
    },
    [],
  );
  return { receivePlan, disconnectPlan };
}
