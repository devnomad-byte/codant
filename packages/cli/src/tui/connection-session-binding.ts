import type { Socket } from "node:net";
import {
  modeSetResponseSchema,
  sessionAttachResponseSchema,
  sessionExitResponseSchema,
  sessionResumeResponseSchema,
  sessionResumeSelectionResponseSchema,
  sessionStartResponseSchema,
  type SessionAttachResponse,
} from "@codant/api/protocol";
import { isSessionResumeWorkspaceRejection, TuiRpcError } from "./connection-frame.js";

export type TuiSessionSelection = ReturnType<typeof sessionResumeResponseSchema.parse> & {
  selection: "live" | "cold" | "legacy";
};

interface SessionBindingOwner {
  socket(): Socket | undefined;
  ready(): boolean;
  supportsSessionAttachment(): boolean;
  supportsSessionResumeCwd(): boolean;
  call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    readResult: (value: unknown) => T,
  ): Promise<T>;
  dropSocket(socket: Socket, error: Error): void;
}

/** Session selection is scoped to the connection that sent the request. */
export class TuiSessionBinding {
  #sessionSelectionAttempted = false;
  #selectedSessionId: string | undefined;

  constructor(private readonly owner: SessionBindingOwner) {}

  reset(): void {
    this.#sessionSelectionAttempted = false;
    this.#selectedSessionId = undefined;
  }

  async sessionStart(cwd: string): Promise<{ sessionId: string }> {
    this.#sessionSelectionAttempted = true;
    const socket = this.owner.socket();
    return this.owner.call("session/start", { cwd }, 30_000, (value) => {
      try {
        const result = sessionStartResponseSchema.parse(value);
        if (!socket || this.owner.socket() !== socket || !this.owner.ready())
          throw new Error("原新会话连接已变化。");
        this.#selectedSessionId = result.sessionId;
        return result;
      } catch (error) {
        if (socket) this.owner.dropSocket(socket, new Error("新会话回执未确认，原连接已退休。"));
        throw error;
      }
    });
  }

  async sessionAttach(
    sessionId: string,
    onAttached: (state: SessionAttachResponse) => void,
    onFailure?: (error: Error) => void,
  ): Promise<SessionAttachResponse> {
    const socket = this.owner.socket();
    if (!this.owner.supportsSessionAttachment()) throw new Error("session attachment unsupported");
    this.#sessionSelectionAttempted = true;
    return this.owner.call("session/attach", { sessionId }, 30_000, (value) => {
      try {
        const result = sessionAttachResponseSchema.safeParse(value);
        if (!result.success || result.data.sessionId !== sessionId)
          throw new Error("invalid session attachment");
        if (this.owner.socket() !== socket || !this.owner.supportsSessionAttachment())
          throw new Error("session attachment owner changed");
        this.#selectedSessionId = sessionId;
        onAttached(result.data);
        return result.data;
      } catch (error) {
        if (socket) {
          this.#notifySessionFailure(socket, onFailure, error);
          this.owner.dropSocket(socket, new Error("会话附着回执无效，原连接已退休。"));
        }
        throw error;
      }
    });
  }

  async sessionExit(sessionId: string): Promise<void> {
    const socket = this.owner.socket();
    await this.owner.call("session/exit", { sessionId }, 30_000, (value) => {
      sessionExitResponseSchema.parse(value);
      if (!socket || this.owner.socket() !== socket || !this.owner.ready())
        throw new Error("原会话退出连接已变化。");
      if (this.#selectedSessionId === sessionId) {
        this.#selectedSessionId = undefined;
        this.#sessionSelectionAttempted = false;
      }
    });
  }

  async sessionResume(
    sessionId?: string,
    cwd = process.cwd(),
  ): Promise<{
    sessionId: string;
    restored: number;
    preview: { role: "user" | "assistant"; text: string }[];
  }> {
    if (!this.owner.supportsSessionResumeCwd())
      throw new Error(
        "尚未恢复会话：daemon不支持恢复工作目录，请升级daemon并重新连接；可用/new主动开始新会话。",
      );
    this.#sessionSelectionAttempted = true;
    const socket = this.owner.socket();
    return this.owner.call(
      "session/resume",
      { ...(sessionId !== undefined ? { sessionId } : {}), cwd },
      30_000,
      (value) => {
        const result = sessionResumeResponseSchema.parse(value);
        if (
          !socket ||
          this.owner.socket() !== socket ||
          !this.owner.ready() ||
          (sessionId !== undefined && result.sessionId !== sessionId)
        )
          throw new Error("原恢复连接或会话归属已变化。");
        this.#selectedSessionId = result.sessionId;
        return result;
      },
    );
  }

  #notifySessionFailure(
    socket: Socket,
    notify: ((error: Error) => void) | undefined,
    error: unknown,
  ): void {
    if (this.owner.socket() !== socket || !this.owner.ready() || notify === undefined) return;
    try {
      notify(error instanceof Error ? error : new Error("原会话操作失败。"));
    } catch {
      // Display failures cannot prevent retirement of the original connection.
    }
  }

  async prepareStartupMode(
    mode: string,
    identity: object,
    onFailure?: (error: Error) => void,
  ): Promise<void> {
    const socket = this.owner.socket();
    if (!socket || socket !== identity || !this.owner.ready() || this.#sessionSelectionAttempted)
      throw new Error("原连接的无会话状态未确认，未准备启动模式。");
    try {
      await this.owner.call("mode/set", { mode }, 30_000, (value) => {
        const result = modeSetResponseSchema.safeParse(value);
        if (
          !result.success ||
          result.data.mode !== mode ||
          this.owner.socket() !== socket ||
          !this.owner.ready()
        ) {
          const error = new Error("启动模式准备回执未确认。");
          this.#notifySessionFailure(socket, onFailure, error);
          this.owner.dropSocket(socket, error);
          throw error;
        }
      });
    } catch (cause) {
      const error =
        cause instanceof TuiRpcError && cause.code === -32601
          ? new Error("当前 daemon 不支持启动模式准备，请升级 daemon 后重新连接。", { cause })
          : cause;
      this.#notifySessionFailure(socket, onFailure, error);
      this.owner.dropSocket(socket, new Error("启动模式准备未确认，原连接已退休。"));
      throw error;
    }
  }

  async sessionResumeSelection(
    sessionId: string | undefined,
    cwd: string,
    identity: object,
    allowLegacyFallback: boolean,
    onSelected: (result: TuiSessionSelection) => void,
    onFailure?: (error: Error) => void,
  ): Promise<TuiSessionSelection> {
    const socket = this.owner.socket();
    if (!socket || socket !== identity || !this.owner.supportsSessionResumeCwd())
      throw new Error("原恢复连接或工作目录能力不可用。");
    this.#sessionSelectionAttempted = true;
    const params = { ...(sessionId !== undefined ? { sessionId } : {}), cwd };
    const read = (value: unknown, legacy: boolean): TuiSessionSelection => {
      try {
        const parsed = legacy
          ? sessionResumeResponseSchema.parse(value)
          : sessionResumeSelectionResponseSchema.parse(value);
        if (
          this.owner.socket() !== socket ||
          !this.owner.ready() ||
          (sessionId !== undefined && parsed.sessionId !== sessionId)
        )
          throw new Error("原恢复连接或会话归属已变化。");
        const result: TuiSessionSelection = legacy
          ? { ...parsed, selection: "legacy" }
          : (parsed as TuiSessionSelection);
        this.#selectedSessionId = result.sessionId;
        onSelected(result);
        return result;
      } catch (error) {
        this.#notifySessionFailure(socket, onFailure, error);
        this.owner.dropSocket(socket, new Error("恢复回执未确认，原连接已退休。"));
        throw error;
      }
    };
    try {
      return await this.owner.call("session/resumeSelection", params, 30_000, (value) =>
        read(value, false),
      );
    } catch (error) {
      if (this.#selectedSessionId !== undefined && isSessionResumeWorkspaceRejection(error)) {
        this.#notifySessionFailure(socket, onFailure, error);
        throw error;
      }
      if (
        error instanceof TuiRpcError &&
        error.code === -32601 &&
        this.owner.socket() === socket &&
        this.owner.ready()
      ) {
        if (!allowLegacyFallback)
          throw new Error(
            "当前 daemon 不支持安全选择活动会话；请升级 daemon 后重新连接，原消息和草稿保留。",
          );
        try {
          return await this.owner.call("session/resume", params, 30_000, (value) =>
            read(value, true),
          );
        } catch (legacyError) {
          this.#notifySessionFailure(socket, onFailure, legacyError);
          this.owner.dropSocket(socket, new Error("旧版会话恢复未确认，原连接已退休。"));
          throw legacyError;
        }
      }
      this.#notifySessionFailure(socket, onFailure, error);
      this.owner.dropSocket(socket, new Error("会话选择未确认，原连接已退休。"));
      throw error;
    }
  }
}
