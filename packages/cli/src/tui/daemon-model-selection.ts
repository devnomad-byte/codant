import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SessionModelClientError } from "@codant/api/session-model-client";
import type { SessionModelClient } from "@codant/api/session-model-client";
import type {
  SessionModelChangedNotification,
  SessionModelQueryResponse,
  SessionModelTargetResponse,
} from "@codant/api/session-model-protocol";
import type { ModelListResponse } from "@codant/api/model-list-protocol";
import { TuiRpcError, type SessionState, type TuiDaemonClient } from "./connection.js";

export type ModelSelectionStatus =
  "disconnected" | "unsupported" | "loading" | "ready" | "unconfigured" | "failed" | "unknown";
interface Projection {
  readonly status: ModelSelectionStatus;
  readonly current: SessionModelTargetResponse | undefined;
  readonly state: SessionModelQueryResponse | undefined;
  readonly error: string | undefined;
}
export interface ModelSelectionTransport
  extends Projection, Pick<SessionModelClient, "query" | "select" | "target"> {
  readonly owner: object;
  readonly connectionIdentity: object | undefined;
  readonly sessionId: string | undefined;
  readonly ready: boolean;
  readonly supported: boolean;
  isCurrent(): boolean;
  readonly models: { list(): Promise<ModelListResponse> };
}
interface Options {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  sessionOwner(): { owner: object; isCurrent(): boolean };
  state: Pick<SessionState, "status">;
  updateState(partial: Partial<SessionState>): void;
  ascii?: boolean;
}
const sources = { session: "会话", project: "项目", global: "全局", configured: "配置" };
function label(view: Projection, ascii: boolean): string {
  if (view.current !== undefined) {
    const detail: readonly [string, string] | undefined =
      view.status === "unknown"
        ? ["selection unconfirmed", "选择未确认"]
        : view.state?.pending != null
          ? ["pending", "待应用"]
          : view.status === "failed"
            ? view.state?.failure != null
              ? ["selection failed", "选择失败"]
              : ["check failed", "核实失败"]
            : view.status === "loading"
              ? ["checking", "核实中"]
              : undefined;
    const { target, source } = view.current;
    if (ascii) return `${target.alias} (${source}${detail ? `, ${detail[0]}` : ""})`;
    return `${target.alias}（${sources[source]}${detail ? `，${detail[1]}` : ""}）`;
  }
  // The composer and status view use this marker to show the first-time setup action.
  if (view.status === "unconfigured") return "未配置";
  if (ascii)
    return {
      disconnected: "Daemon disconnected",
      unsupported: "Session model selection unavailable",
      loading: "Checking model",
      ready: "Model unconfirmed",
      failed: "Model check failed",
      unknown: "Model selection unconfirmed",
    }[view.status];
  return {
    disconnected: "daemon未连接",
    unsupported: "会话选模未协商",
    loading: "模型核实中",
    ready: "模型未确认",
    failed: "模型核实失败",
    unknown: "模型选择未确认",
  }[view.status];
}

/** Session control and header facts share one original socket/session owner, never a global default. */
export function useDaemonModelSelection(options: Options): ModelSelectionTransport {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    sessionOwner,
    updateState,
    ascii = false,
  } = options;
  const alive = useRef(true);
  const [, changed] = useState(0);
  const client = clientRef.current,
    connectionIdentity = client?.connectionIdentity;
  const sessionId = sessionIdRef.current,
    scene = sessionChangeRef.current;
  const session = sessionOwner(),
    status = options.state.status;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const binding = useMemo(() => {
    const owner = {},
      wire = client?.modelSelection;
    const connected = status === "connected" && client?.connected === true;
    const supported = client?.supportsSessionModel === true;
    const ready = connected && supported && sessionId !== undefined && scene === undefined;
    const isCurrent = (): boolean =>
      alive.current &&
      connected &&
      client?.connected === true &&
      clientRef.current === client &&
      client.connectionIdentity === connectionIdentity &&
      sessionIdRef.current === sessionId &&
      sessionChangeRef.current === scene &&
      session.isCurrent();
    let revision = 0,
      mutating = false;
    let view: Projection = {
      status: !connected
        ? "disconnected"
        : !supported
          ? "unsupported"
          : ready
            ? "loading"
            : "failed",
      current: undefined,
      state: undefined,
      error:
        connected && supported && !ready
          ? "尚无已确认会话；请等待会话建立或用 /new 重试。"
          : undefined,
    };
    const publish = (next: Projection): void => {
      if (!isCurrent()) return;
      view = next;
      updateState({ model: label(next, ascii) });
      changed((value) => value + 1);
    };
    const acquire = (id?: string): { client: TuiDaemonClient; wire: SessionModelClient } => {
      if (
        !isCurrent() ||
        (id !== undefined && (id !== sessionId || !ready)) ||
        wire === undefined ||
        client === undefined
      )
        throw new SessionModelClientError("not_sent", id ?? sessionId ?? "", undefined);
      return { client, wire };
    };
    const currentTarget = async (
      receipt: SessionModelQueryResponse,
      through: number,
    ): Promise<void> => {
      if (
        !isCurrent() ||
        revision !== through ||
        wire === undefined ||
        client === undefined ||
        sessionId === undefined
      )
        return;
      publish({
        ...view,
        state: receipt,
        status: receipt.pending?.status === "unconfirmed" ? "unknown" : "loading",
        error: undefined,
      });
      try {
        const target = await wire.target({ sessionId });
        if (!isCurrent() || revision !== through) return;
        const choice = receipt.current?.choice;
        if (
          choice?.kind === "alias"
            ? target.source !== "session" ||
              target.target.alias !== choice.alias ||
              target.target.fingerprint !== choice.sourceIdentity.fingerprint
            : target.source !== "project" && target.source !== "global"
        )
          throw new Error("实际模型目标与原会话选择不符；请重新查询，勿重发选择。");
        publish({
          current: target,
          state: receipt,
          status:
            receipt.pending?.status === "unconfirmed"
              ? "unknown"
              : receipt.failure !== null
                ? "failed"
                : "ready",
          error:
            receipt.failure === null
              ? undefined
              : `模型选择失败：${receipt.failure.failureCode}；原模型保留。`,
        });
      } catch (error) {
        if (!isCurrent() || revision !== through) return;
        let unconfigured = false;
        if (receipt.current === null && error instanceof TuiRpcError) {
          try {
            unconfigured = (await client.modelList()).models.length === 0;
          } catch {
            /* Original target error remains authoritative. */
          }
        }
        if (!isCurrent() || revision !== through) return;
        publish({
          ...view,
          state: receipt,
          status:
            receipt.pending?.status === "unconfirmed"
              ? "unknown"
              : unconfigured
                ? "unconfigured"
                : "failed",
          error:
            error instanceof Error ? error.message : "实际模型目标读取失败，未采用其它默认模型。",
        });
      }
    };
    const query: SessionModelClient["query"] = async (params) => {
      const original = acquire(params.sessionId).wire;
      const through = ++revision;
      try {
        const receipt = await original.query(params);
        if (!isCurrent())
          throw new SessionModelClientError("unknown", params.sessionId, params.selectionId);
        if (revision === through) await currentTarget(receipt, through);
        return receipt;
      } catch (error) {
        if (isCurrent() && revision === through)
          publish({
            ...view,
            status:
              error instanceof SessionModelClientError && error.kind === "unknown"
                ? "unknown"
                : "failed",
            error: error instanceof Error ? error.message : "原模型查询未确认。",
          });
        throw error;
      }
    };
    const transport: ModelSelectionTransport = {
      owner,
      connectionIdentity,
      sessionId,
      ready,
      supported,
      isCurrent,
      get status() {
        return view.status;
      },
      get current() {
        return view.current;
      },
      get state() {
        return view.state;
      },
      get error() {
        return view.error;
      },
      models: {
        list: async () => {
          const original = acquire().client;
          const result = await original.modelList();
          if (!isCurrent())
            throw new SessionModelClientError("unknown", sessionId ?? "", undefined);
          return result;
        },
      },
      query,
      target: async (params) => {
        const original = acquire(params.sessionId).wire;
        const target = await original.target(params);
        if (!isCurrent()) throw new SessionModelClientError("unknown", params.sessionId, undefined);
        return target;
      },
      select: async (params) => {
        const original = acquire(params.sessionId).wire;
        if (
          mutating ||
          view.state === undefined ||
          view.status === "unknown" ||
          view.state.pending !== null
        )
          throw new SessionModelClientError("not_sent", params.sessionId, params.selectionId);
        mutating = true;
        const through = ++revision;
        try {
          const receipt = await original.select(params);
          if (!isCurrent())
            throw new SessionModelClientError("unknown", params.sessionId, params.selectionId);
          if (revision === through) void currentTarget(receipt, through);
          return receipt;
        } catch (error) {
          if (isCurrent() && revision === through)
            publish({
              ...view,
              status:
                error instanceof SessionModelClientError && error.kind === "unknown"
                  ? "unknown"
                  : "failed",
              error: error instanceof Error ? error.message : "原模型选择未确认，请按原ID查询。",
            });
          throw error;
        } finally {
          mutating = false;
        }
      },
    };
    const receive = (event: SessionModelChangedNotification): void => {
      if (!isCurrent() || !ready || event.sessionId !== sessionId) return;
      void currentTarget(event, ++revision);
    };
    return {
      transport,
      receive,
      refresh: async () => {
        if (!ready || !isCurrent() || sessionId === undefined) {
          if (
            alive.current &&
            clientRef.current === client &&
            sessionIdRef.current === sessionId &&
            client?.connectionIdentity === connectionIdentity
          )
            updateState({ model: label(view, ascii) });
          return;
        }
        try {
          await query({ sessionId });
        } catch {
          /* Query kept the original failure projection. */
        }
      },
    };
  }, [
    client,
    connectionIdentity,
    sessionId,
    scene,
    session.owner,
    status,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    updateState,
    ascii,
  ]);
  useEffect(() => {
    const receive = binding.receive;
    client?.on("sessionModelChanged", receive);
    void binding.refresh();
    return () => {
      client?.off("sessionModelChanged", receive);
    };
  }, [binding, client]);
  return binding.transport;
}
