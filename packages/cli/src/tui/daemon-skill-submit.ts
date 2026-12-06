import { useCallback, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { DaemonHook } from "./daemon-types.js";

export function useDaemonSkillSubmit(options: {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  initializeSession: () => Promise<{ client: TuiDaemonClient; sessionId: string }>;
  initialSessionOwner: (
    promise: ReturnType<typeof options.initializeSession>,
  ) => (() => boolean) | undefined;
  sessionOwner: () => { owner: object; isCurrent: () => boolean };
  submit: DaemonHook["submit"];
}): DaemonHook["submitSkill"] {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    submit,
  } = options;
  return useCallback(
    async (text, images, feedback, delivery, reserved): Promise<void> => {
      const client = clientRef.current;
      if (!client?.connected || !client.supportsSubmissions) {
        feedback({
          phase: "refused",
          reason: "技能提交需要连接支持完整受理回执的daemon，请升级并重新连接；草稿及附件保留",
        });
        return;
      }
      let ownedSession = sessionIdRef.current,
        initialized = false;
      const scene = sessionChangeRef.current;
      let initialization: ReturnType<typeof initializeSession> | undefined;
      let initializationOwner: (() => boolean) | undefined;
      let readyOwner: (() => boolean) | undefined;
      const isCurrent = (): boolean =>
        clientRef.current === client &&
        client.connected &&
        (readyOwner
          ? readyOwner()
          : initializationOwner
            ? initializationOwner()
            : initialized
              ? sessionIdRef.current === ownedSession && sessionChangeRef.current === undefined
              : sessionIdRef.current === ownedSession && sessionChangeRef.current === scene);
      feedback({ phase: "sending", reason: "正在确认原会话，后台尚未受理", isCurrent });
      try {
        initialization = initializeSession();
        initializationOwner = initialSessionOwner(initialization);
        const created = await initialization;
        if (
          created.client !== client ||
          clientRef.current !== client ||
          !client.connected ||
          sessionIdRef.current !== created.sessionId ||
          sessionChangeRef.current !== undefined ||
          (initializationOwner !== undefined && !initializationOwner())
        )
          throw new Error("原会话现场已变化，技能内容未发送");
        ownedSession = created.sessionId;
        initialized = true;
        readyOwner = sessionOwner().isCurrent;
      } catch (error) {
        // Sender contains attempted/unknown outcomes; this is the shared first-use failure path.
        if (isCurrent())
          feedback({
            phase: "refused",
            reason: error instanceof Error ? error.message : "原会话未确认，内容未发送",
          });
        return;
      }
      let original: Parameters<typeof feedback>[0] | undefined;
      try {
        await submit(
          text,
          images,
          undefined,
          "message",
          (value) => {
            original = value;
            if (isCurrent()) feedback(value);
          },
          undefined,
          undefined,
          delivery,
          undefined,
          reserved,
        );
      } catch (error) {
        // An unexpected observer/sender failure is never proof that a write did not happen.
        if (isCurrent())
          feedback({
            phase: "unconfirmed",
            reason: error instanceof Error ? error.message : "原技能提交结果未确认，不会自动重发",
            ...(original?.submissionId ? { submissionId: original.submissionId } : {}),
            ...(original?.receipt ? { receipt: original.receipt } : {}),
          });
      }
    },
    [
      clientRef,
      sessionIdRef,
      sessionChangeRef,
      initializeSession,
      initialSessionOwner,
      sessionOwner,
      submit,
    ],
  );
}
