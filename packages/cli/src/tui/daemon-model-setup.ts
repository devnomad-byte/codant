import { useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import type { ModelSetupClient } from "@codant/api/model-setup-client";
import type { ModelListResponse } from "@codant/api/model-list-protocol";
import type { SessionState, TuiDaemonClient } from "./connection.js";

export interface ModelSetupTransport {
  readonly owner: object;
  readonly ready: boolean;
  readonly supported: boolean;
  isCurrent(): boolean;
  readonly request: ModelSetupClient["request"];
  readonly models: { list(): Promise<ModelListResponse> };
}

/** Setup belongs to the original daemon connection, independently of active conversation changes. */
export function useDaemonModelSetup(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  state: SessionState,
): ModelSetupTransport {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const client = clientRef.current,
    identity = client?.connectionIdentity,
    connected = state.status === "connected" && client?.connected === true;
  return useMemo<ModelSetupTransport>(() => {
    const isCurrent = (): boolean =>
      alive.current &&
      connected &&
      client !== undefined &&
      client.connected &&
      clientRef.current === client &&
      client.connectionIdentity === identity;
    const supported = client?.supportsModelSetup === true;
    const requireCurrent = (): TuiDaemonClient => {
      if (!isCurrent() || client === undefined || !supported)
        throw new Error("首配未连接或未协商；草稿与原操作ID保留，请重新连接后查询。");
      return client;
    };
    return {
      owner: {},
      ready: connected,
      supported,
      isCurrent,
      request: (params) => {
        try {
          return requireCurrent().modelSetup.request(params);
        } catch (error) {
          return Promise.reject(error);
        }
      },
      models: {
        list: () => {
          try {
            return requireCurrent().modelList();
          } catch (error) {
            return Promise.reject(error);
          }
        },
      },
    };
  }, [client, clientRef, identity, connected]);
}
