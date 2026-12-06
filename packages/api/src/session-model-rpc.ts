import type { ScoutRuntimeLike } from "./connection-types.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  sessionModelQueryParamsSchema,
  sessionModelQueryResponseSchema,
  sessionModelSelectParamsSchema,
  sessionModelSelectResponseSchema,
  sessionModelTargetParamsSchema,
  sessionModelTargetResponseSchema,
  sessionModelChangedNotificationSchema,
} from "./session-model-protocol.js";

interface SessionModelHost {
  readonly sessions: ScoutRuntimeLike["sessions"] | undefined;
  readonly sessionId: string | undefined;
  readonly enabled: boolean;
  readonly accepting: boolean;
  readonly canReply: boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
  close(): void;
}
function fits(frame: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(frame) + "\n") <= MAX_FRAME_BYTES;
}

/** One original connection observes the existing Session owner; no control is replayed on EOF. */
export class SessionModelRequests {
  #disposed = false;
  #inputEnded = false;
  #detach: (() => void) | undefined;
  #selected: string | undefined;
  #owner: object | undefined;
  constructor(private readonly host: SessionModelHost) {}

  get supported(): boolean {
    const s = this.host.sessions;
    return (
      typeof s?.queryModelSelection === "function" &&
      typeof s.selectModel === "function" &&
      typeof s.readModelTarget === "function" &&
      typeof s.observe === "function" &&
      typeof s.get === "function"
    );
  }
  select(sessionId: string | undefined): void {
    if (this.#disposed || this.#inputEnded) return;
    this.#detach?.();
    this.#detach = undefined;
    this.#selected = sessionId;
    this.#owner = sessionId === undefined ? undefined : this.host.sessions?.get?.(sessionId);
    if (!this.host.enabled || sessionId === undefined || this.#owner === undefined) return;
    this.#detach = this.host.sessions?.observe?.(sessionId, () => this.#changed());
    this.#changed();
  }
  #current(sessionId: string, owner: object | undefined, allowAfterEof = false): boolean {
    return (
      !this.#disposed &&
      this.host.enabled &&
      (this.#inputEnded ? allowAfterEof && this.host.canReply : this.host.accepting) &&
      owner !== undefined &&
      this.host.sessionId === sessionId &&
      this.#selected === sessionId &&
      this.host.sessions?.get?.(sessionId) === owner
    );
  }
  #changed(): void {
    const sessionId = this.#selected;
    if (sessionId === undefined || !this.#current(sessionId, this.#owner)) return;
    try {
      const params = sessionModelChangedNotificationSchema.parse(
        this.host.sessions?.queryModelSelection?.(sessionId),
      );
      const frame = { jsonrpc: "2.0", method: "session/modelChanged", params };
      if (!fits(frame)) this.host.close();
      else this.host.send(frame);
    } catch {
      // A missing original owner or invalid full state cannot become a fabricated empty state.
      this.host.close();
    }
  }
  endInput(): void {
    this.#inputEnded = true;
    const detach = this.#detach;
    this.#detach = undefined;
    detach?.();
  }
  dispose(): void {
    this.#disposed = true;
    this.#owner = undefined;
    this.endInput();
  }
  handle(id: string, method: string, params: unknown): boolean {
    if (!["session/modelQuery", "session/modelSelect", "session/modelTarget"].includes(method))
      return false;
    const h = this.host;
    if (Buffer.byteLength(JSON.stringify(id)) > 1024) {
      h.fail(null, -32602, "模型选择请求ID超过预算，未执行操作。");
      return true;
    }
    if (!this.supported || this.#disposed || this.#inputEnded || !h.enabled || !h.accepting) {
      h.fail(id, -32601, "当前连接未协商会话选模。");
      return true;
    }
    const parsed =
      method === "session/modelSelect"
        ? sessionModelSelectParamsSchema.safeParse(params)
        : method === "session/modelTarget"
          ? sessionModelTargetParamsSchema.safeParse(params)
          : sessionModelQueryParamsSchema.safeParse(params);
    if (!parsed.success) {
      h.fail(id, -32602, "模型选择参数无效，未受理操作。");
      return true;
    }
    const sessionId = parsed.data.sessionId;
    const owner = this.#owner;
    if (!this.#current(sessionId, owner)) {
      h.fail(id, -32022, "请求不属于原连接当前会话，请重新附加。");
      return true;
    }
    const targetRead = method === "session/modelTarget";
    h.run(
      async () => {
        if (!this.#current(sessionId, owner)) throw new Error("原模型选择连接已变化，未重新受理。");
        const s = h.sessions;
        let result: unknown;
        if (method === "session/modelSelect") {
          const input = sessionModelSelectParamsSchema.parse(params);
          const existing = sessionModelQueryResponseSchema.parse(
            s?.queryModelSelection?.(sessionId),
          );
          const request = {
            role: "system",
            name: "codant_session_model",
            version: 1,
            sessionId,
            selectionId: input.selectionId,
            previousSelectionId: input.expectedCurrentId,
            choice: input.choice,
            phase: "requested",
            ts: Date.now(),
          } as const;
          const failed = { ...request, phase: "failed", failureCode: "invalid" } as const;
          // Check complete queued/applied/failure receipts before accepting a new control.
          for (const failure of [existing.failure, failed]) {
            const candidate = {
              ...existing,
              pending: { status: "queued", record: request },
              failure,
              selection: { status: "failed", record: failed },
            };
            if (!fits({ jsonrpc: "2.0", id, result: candidate }))
              throw new Error("完整模型选择回执超过64KiB，未受理；请缩短配置字段。");
          }
          result = sessionModelSelectResponseSchema.parse(s?.selectModel?.(sessionId, input));
        } else if (targetRead) {
          const input = sessionModelTargetParamsSchema.parse(params);
          result = sessionModelTargetResponseSchema.parse(
            await s?.readModelTarget?.(sessionId, input.alias),
          );
        } else {
          const input = sessionModelQueryParamsSchema.parse(params);
          result = sessionModelQueryResponseSchema.parse(
            s?.queryModelSelection?.(sessionId, input.selectionId),
          );
        }
        const frame = { jsonrpc: "2.0", id, result };
        if (!fits(frame)) throw new Error("完整模型状态超过64KiB，原状态保留；请勿重发选择。");
        if (this.#current(sessionId, owner, targetRead)) h.send(frame);
      },
      (error) => {
        if (!targetRead || this.#current(sessionId, owner, true)) h.failOperation(id, error);
      },
    );
    return true;
  }
}
