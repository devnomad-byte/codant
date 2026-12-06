import type { ScoutRuntimeLike } from "./connection-types.js";
import type { SessionAttachResponse, SessionStateNotification } from "./protocol.js";

export class SessionAttachment {
  #stop: (() => void) | undefined;
  #token: symbol | undefined;

  constructor(private readonly onState: (state: SessionStateNotification) => void) {}

  dispose(): void {
    this.#token = undefined;
    const stop = this.#stop;
    this.#stop = undefined;
    stop?.();
  }

  attach(
    sessionId: string,
    sessions: Required<Pick<ScoutRuntimeLike["sessions"], "status" | "observe">>,
    selectSession: (sessionId: string) => void,
  ): SessionAttachResponse {
    const read = (): SessionAttachResponse => {
      const state = sessions.status(sessionId);
      return {
        sessionId: state.sessionId,
        status: state.busy ? "busy" : "idle",
        mode: state.permissionMode,
      };
    };
    const state = read();
    selectSession(sessionId);
    const token = Symbol("attachment");
    this.#token = token;
    this.#stop = sessions.observe(sessionId, () => {
      if (this.#token !== token) return;
      let next: SessionStateNotification;
      try {
        next = read();
      } catch {
        this.dispose();
        next = { sessionId, status: "unavailable" };
      }
      this.onState(next);
    });
    return state;
  }
}
