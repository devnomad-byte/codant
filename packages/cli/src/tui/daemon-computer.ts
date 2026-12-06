import { useCallback, useEffect, useReducer, useRef, type RefObject } from "react";
import type { DesktopStatusResponse } from "@codant/api/desktop-protocol";
import type { ComputerCommand } from "../computer-command.js";
import { ComputerController, type ComputerOwner } from "./computer-controller.js";
import type { SessionState, TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";

export function useDaemonComputer(options: {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  state: SessionState;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  initializeSession(): Promise<{ client: TuiDaemonClient; sessionId: string }>;
  sessionOwner(): { owner: object; isCurrent(): boolean };
}) {
  const [, changed] = useReducer((value: number) => value + 1, 0);
  const ref = useRef<ComputerController | undefined>(undefined);
  const computer = (ref.current ??= new ComputerController(changed, (text, asciiText) =>
    options.onEventRef.current({
      kind: "system",
      text,
      ...(asciiText === undefined ? {} : { asciiText }),
    }),
  ));
  const { clientRef, sessionIdRef, initializeSession, sessionOwner, state } = options;
  const capture = useCallback(
    (client: TuiDaemonClient, sessionId: string): ComputerOwner => {
      const scene = sessionOwner();
      return {
        identity: client,
        sessionId,
        client: client.desktop,
        current: () =>
          clientRef.current === client &&
          client.connected &&
          sessionIdRef.current === sessionId &&
          scene.isCurrent(),
      };
    },
    [clientRef, sessionIdRef, sessionOwner],
  );
  const prepare = useCallback(async (): Promise<ComputerOwner> => {
    const original = clientRef.current;
    if (!original?.connected) throw new Error("daemon 尚未连接，未启动宿主选择。");
    if (!original.supportsDesktop)
      throw new Error("当前 daemon 不支持宿主访问；请升级并重新连接。");
    const created = await initializeSession();
    if (created.client !== original || sessionIdRef.current !== created.sessionId)
      throw new Error("原宿主会话已变化。");
    const owner = capture(created.client, created.sessionId);
    if (!owner.current()) throw new Error("原交互现场未确认。");
    return owner;
  }, [clientRef, sessionIdRef, initializeSession, capture]);
  useEffect(() => {
    const client = clientRef.current,
      sessionId = state.sessionId;
    computer.sync(state.status === "connected" ? client : undefined, sessionId);
    if (!client?.connected || !client.supportsDesktop || sessionId === undefined) return;
    const owner = capture(client, sessionId);
    const receive = (value: DesktopStatusResponse): void => computer.receive(owner, value);
    const disconnected = (status: string): void => {
      if (status !== "connected") computer.sync(undefined, undefined);
    };
    client.on("desktopChanged", receive);
    void owner.client
      .status({ sessionId })
      .then(receive, (error: unknown) => computer.unavailable(owner, error));
    client.on("stateChange", disconnected);
    return () => {
      client.off("desktopChanged", receive);
      client.off("stateChange", disconnected);
    };
  }, [clientRef, computer, capture, state.status, state.sessionId]);
  return {
    state: computer.state,
    command: (command: ComputerCommand, draft: object) => computer.execute(command, draft, prepare),
    submission: computer.submission.bind(computer),
    handedOff: computer.handedOff.bind(computer),
    close: computer.close.bind(computer),
  };
}
