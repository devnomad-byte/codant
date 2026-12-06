import type { DesktopTurnFactory } from "@codant/core/desktop/turn";
import type { DesktopRuntime } from "./desktop-runtime.js";
import type { ScoutApprovals } from "./scout-approvals.js";
import {
  DESKTOP_METHODS,
  desktopTargetsParamsSchema,
  desktopGrantParamsSchema,
  desktopStatusParamsSchema,
  desktopRevokeParamsSchema,
} from "./desktop-protocol.js";

interface DesktopRequestHost {
  readonly runtime: DesktopRuntime | undefined;
  readonly approvals: ScoutApprovals | undefined;
  readonly ownerId: string;
  readonly sessionId: string | undefined;
  readonly enabled: boolean;
  readonly interactive: boolean;
  readonly accepting: boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** RPC can request a native confirmation, never supply one or choose the task/agent authority. */
export class DesktopRequests {
  readonly #connection = Object.freeze({});
  readonly #detach: (() => void) | undefined;
  #disposed = false;
  #queuedNotice = false;
  constructor(private readonly host: DesktopRequestHost) {
    this.#detach = host.runtime?.observe((sessionId) => {
      if (sessionId !== host.sessionId || this.#queuedNotice || !host.enabled || this.#disposed)
        return;
      this.#queuedNotice = true;
      queueMicrotask(() => {
        this.#queuedNotice = false;
        if (this.#disposed || !host.accepting || !host.enabled || host.sessionId !== sessionId)
          return;
        try {
          host.send({
            jsonrpc: "2.0",
            method: "desktop/changed",
            params: host.runtime?.status(this.#connection, sessionId),
          });
        } catch {
          /* A dead session/transport never grants access or rewrites an actual action. */
        }
      });
    });
  }
  get supported(): boolean {
    return this.host.runtime !== undefined && this.host.approvals !== undefined;
  }
  capture(sessionId: string, submissionId: string): DesktopTurnFactory | undefined {
    if (this.#disposed || !this.host.enabled || !this.host.accepting) return undefined;
    return this.host.runtime?.factory(this.#connection, sessionId, submissionId);
  }
  /** Session switching revokes the previous capability immediately, even if its close is unknown. */
  select(sessionId: string | undefined): void {
    if (sessionId === this.host.sessionId) return;
    void this.host.runtime?.releaseConnection(this.#connection).catch(() => undefined);
  }
  dispose(): Promise<void> {
    this.#disposed = true;
    this.#detach?.();
    return this.host.runtime?.releaseConnection(this.#connection) ?? Promise.resolve();
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (
      !DESKTOP_METHODS.includes(method as (typeof DESKTOP_METHODS)[number]) ||
      method === "desktop/changed"
    )
      return false;
    const h = this.host;
    if (!this.supported || !h.enabled || !h.accepting || this.#disposed) {
      h.fail(id, -32601, "当前连接未协商宿主访问，请升级 daemon 并显式连接。");
      return true;
    }
    h.run(
      async () => {
        const runtime = h.runtime;
        if (runtime === undefined || this.#disposed || !h.accepting)
          throw new Error("原宿主连接已关闭。");
        let result: unknown;
        if (method === "desktop/status") {
          const input = desktopStatusParamsSchema.parse(params);
          result = runtime.status(this.#connection, input.sessionId);
        } else if (method === "desktop/revoke") {
          const input = desktopRevokeParamsSchema.parse(params);
          await runtime.revoke(
            input.sessionId,
            input.accessId,
            input.waitForClose,
            h.interactive && h.sessionId === input.sessionId,
          );
          result = runtime.status(this.#connection, input.sessionId);
        } else {
          const input =
            method === "desktop/targets"
              ? desktopTargetsParamsSchema.parse(params)
              : desktopGrantParamsSchema.parse(params);
          if (!h.interactive || h.sessionId !== input.sessionId || h.approvals === undefined)
            throw new Error("宿主选择和授权需要当前原交互会话；普通 SDK 参数不能代替人的确认。");
          const checkOwner = h.approvals.captureInteractiveOwnerCheck(h.ownerId);
          const sessionId = input.sessionId;
          const access = runtime.acquire(this.#connection, sessionId, () => {
            checkOwner();
            if (
              this.#disposed ||
              !h.accepting ||
              !h.enabled ||
              !h.interactive ||
              h.sessionId !== sessionId
            )
              throw new Error("原宿主交互连接或会话已变化。");
          });
          result =
            "request" in input ? await access.grant(input.request) : await access.targets(input);
        }
        if (!this.#disposed && h.accepting) h.send({ jsonrpc: "2.0", id, result });
      },
      (error) => h.failOperation(id, error),
    );
    return true;
  }
}
