import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SessionState, TuiDaemonClient } from "./connection.js";
import type { QueueChange } from "./connection-input-queue.js";
import type { TuiInputQueue } from "./connection-input-queue.js";
import { InputQueueObserver, type InputQueueState } from "./input-queue-observer.js";
import type { TuiQueueSubmissions } from "./queue-submissions.js";

interface Binding {
  readonly owner: object;
  readonly observer: InputQueueObserver;
  close(): Promise<void>;
}

/** One selected-session observer; old observe/unobserve must settle before a same-socket successor. */
export function useDaemonInputQueue(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionIdRef: RefObject<string | undefined>,
  state: Pick<SessionState, "status" | "sessionId" | "busy">,
  sessionOwner: () => { owner: object; isCurrent(): boolean },
  sessionChangeRef: RefObject<symbol | undefined>,
  onPermissions?: (mode: string) => void,
  ascii = false,
) {
  const [value, setValue] = useState<InputQueueState>({ phase: "disconnected" });
  const bindingRef = useRef<Binding | undefined>(undefined);
  const publishedByRef = useRef<InputQueueObserver | undefined>(undefined);
  const permissionHolds = useRef(new WeakMap<object, number>());
  const releaseRef = useRef<Promise<void>>(Promise.resolve());
  const releasePairRef = useRef<TuiInputQueue | undefined>(undefined);
  const retire = useCallback((): void => {
    const old = bindingRef.current;
    bindingRef.current = undefined;
    if (old === undefined) return;
    releasePairRef.current = old.observer.pair;
    releaseRef.current = old.close();
    void releaseRef.current.catch(() => undefined); // Retained by the next binding's awaited gate.
  }, []);

  const ensure = useCallback((): InputQueueObserver | undefined => {
    const client = clientRef.current,
      sessionId = sessionIdRef.current,
      pair = client?.inputQueue;
    if (!client?.connected || sessionId === undefined || pair === undefined) {
      retire();
      setValue({ phase: "disconnected" });
      return;
    }
    if (!pair.client.supported) {
      retire();
      setValue({
        phase: "unsupported",
        sessionId,
        reason: ascii
          ? "This connection does not support the full shared queue."
          : "当前连接未提供完整共享队列能力。",
      });
      return;
    }
    const identity = sessionOwner(),
      old = bindingRef.current;
    if (old?.owner === identity.owner && old.observer.pair === pair && old.observer.current)
      return old.observer;
    retire();
    const previous = releasePairRef.current === pair ? releaseRef.current : Promise.resolve();
    let active = true;
    const observer = new InputQueueObserver(
      pair,
      sessionId,
      () =>
        active &&
        clientRef.current === client &&
        client.inputQueue === pair &&
        sessionIdRef.current === sessionId &&
        identity.isCurrent(),
      (next) => {
        publishedByRef.current = observer;
        setValue(next);
        if (next.phase === "ready" && next.permissions !== undefined)
          onPermissions?.(next.permissions.sessionMode);
      },
      previous,
      client.instanceId,
      () => (permissionHolds.current.get(identity.owner) ?? 0) === 0,
      ascii,
    );
    setValue({ phase: "loading", sessionId });
    const receive = (event: QueueChange): void => observer.changed(event);
    client.on("inputChanged", receive);
    const started = observer.start();
    void started.catch((error: unknown) => observer.failed(error));
    bindingRef.current = {
      owner: identity.owner,
      observer,
      close: () => {
        active = false;
        client.off("inputChanged", receive);
        return started.catch(() => undefined).then(() => observer.close());
      },
    };
    return observer;
  }, [clientRef, sessionIdRef, sessionOwner, retire, onPermissions, ascii]);

  useEffect(() => {
    ensure();
  }, [state.status, state.sessionId, state.busy, ensure]);
  useEffect(() => retire, [retire]);
  const refresh = useCallback(async (): Promise<void> => {
    const observer = ensure();
    if (observer !== undefined) {
      try {
        await observer.refresh();
      } catch (error) {
        observer.failed(error);
      }
    }
  }, [ensure]);
  const nextPage = useCallback(async (): Promise<void> => {
    const observer = ensure();
    if (observer !== undefined) {
      try {
        await observer.nextPage();
      } catch (error) {
        observer.failed(error);
      }
    }
  }, [ensure]);
  const claim = useCallback(
    async (ceiling: Parameters<InputQueueObserver["claim"]>[0]) => {
      const observer = ensure();
      if (observer === undefined) throw new Error("当前会话不支持共享输入控制。");
      return observer.claim(ceiling);
    },
    [ensure],
  );
  const suspendPermissions = useCallback((): (() => void) => {
    const identity = sessionOwner(),
      owner = identity.owner;
    permissionHolds.current.set(owner, (permissionHolds.current.get(owner) ?? 0) + 1);
    const original = bindingRef.current?.owner === owner ? bindingRef.current.observer : undefined;
    const resumeOriginal = original?.suspendPermissions();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (permissionHolds.current.get(owner) ?? 1) - 1;
      if (count === 0) permissionHolds.current.delete(owner);
      else permissionHolds.current.set(owner, count);
      resumeOriginal?.();
      const next = bindingRef.current;
      if (count === 0 && next?.owner === owner && next.observer !== original)
        next.observer.refreshPermissions();
    };
  }, [sessionOwner]);
  const client = clientRef.current,
    pair = client?.inputQueue,
    capability = pair?.client.supported;
  const unsupported = useMemo(
    () =>
      capability === false && client !== undefined && pair !== undefined
        ? {
            pair,
            current: () =>
              clientRef.current === client &&
              client.inputQueue === pair &&
              pair.client.supported === false,
          }
        : undefined,
    [capability, client, clientRef, pair],
  );
  const binding = bindingRef.current;
  const permissions =
    value.phase === "ready" &&
    state.status === "connected" &&
    client?.connected === true &&
    state.sessionId !== undefined &&
    binding !== undefined &&
    binding.observer === publishedByRef.current &&
    binding.observer.sessionId === state.sessionId &&
    binding.observer.current &&
    sessionChangeRef.current === undefined &&
    !permissionHolds.current.has(binding.owner)
      ? value.permissions
      : undefined;
  return {
    check: async (drafts: TuiQueueSubmissions, operationId: string) => {
      const client = clientRef.current,
        pair = client?.inputQueue,
        scene = sessionOwner(),
        selectedSession = sessionIdRef.current;
      const current = (): boolean =>
        client !== undefined &&
        clientRef.current === client &&
        client.connected &&
        client.inputQueue === pair &&
        pair?.client.supported === true &&
        sessionChangeRef.current === undefined &&
        scene.isCurrent();
      if (client === undefined || !current()) throw new Error("原队列现场未就绪。");
      try {
        const result = await drafts.checkOriginal(client, operationId, current);
        if (!current()) return undefined;
        return { ...result, sameSession: selectedSession === result.sessionId };
      } catch (error) {
        if (!current()) return undefined;
        throw error;
      }
    },
    state: value,
    permissions,
    capture: ensure,
    refresh,
    suspendPermissions,
    nextPage,
    claim,
    supported: capability === true,
    ...(capability === undefined ? {} : { capability }),
    ...(unsupported === undefined ? {} : { unsupported }),
  };
}
