import { HUNT_PROTOCOL_VERSION } from "./protocol.js";
import {
  DAILY_PROTOCOL_VERSION,
  DailyToolsUnavailableError,
  hasDailySubmissionFields,
} from "./daily-protocol.js";
import { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
import type { ScoutRuntimeLike } from "./connection-types.js";
import type { SessionSendRequests } from "./session-send-rpc.js";
import { IMAGE_PROTOCOL_VERSION, SESSION_INPUT_METHODS } from "./session-input-protocol.js";
import { SessionInputTransferError } from "./session-input-transfer.js";
import type { SessionInputTransferPool } from "./session-input-transfer.js";

interface SessionInputDependencies {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly pool: SessionInputTransferPool | undefined;
  readonly ownerId: string;
  readonly protocolVersion: string;
  readonly permissionCeilingEnabled?: boolean;
  readonly submissions: SessionSendRequests;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
}

/** Draft ownership is transport-local; take enters the unchanged original submission handler. */
export class SessionInputRequests {
  #disposed = false;
  constructor(private readonly deps: SessionInputDependencies) {}

  get supported(): boolean {
    return this.deps.pool !== undefined && this.deps.runtime?.sessions.sendSubmission !== undefined;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.deps.pool?.disconnect(this.deps.ownerId);
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (method === "session/send" && hasDailySubmissionFields(params)) {
      const hasFiles = Object.hasOwn(params as object, "files");
      const hasOperation = Object.hasOwn(params as object, "operation");
      if (
        this.deps.protocolVersion !== DAILY_PROTOCOL_VERSION ||
        (hasFiles && !this.deps.submissions.fileInputSupported) ||
        (hasOperation && !this.deps.submissions.initSupported)
      ) {
        this.deps.fail(
          id.length <= 256 ? id : null,
          -32601,
          new DailyToolsUnavailableError(this.deps.protocolVersion).message,
        );
        return true;
      }
    }
    const transferredSend =
      method === "session/send" &&
      params !== null &&
      typeof params === "object" &&
      Object.hasOwn(params, "transferId");
    if (!transferredSend && !(SESSION_INPUT_METHODS as readonly string[]).includes(method))
      return false;
    const pool = this.deps.pool;
    if (
      this.#disposed ||
      pool === undefined ||
      !this.supported ||
      ![
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(this.deps.protocolVersion)
    ) {
      this.deps.fail(
        id.length <= 256 ? id : null,
        -32601,
        "会话图片上传需要协议0.10与原提交owner；请升级daemon/client，原任务未重复提交。",
      );
      return true;
    }
    if (id.length > 256) {
      this.deps.fail(null, -32600, "图片上传request id超过256字符；尚未提交会话任务。");
      return true;
    }
    const owner = this.deps.ownerId;
    try {
      if (transferredSend) {
        const input = pool.take(
          owner,
          params,
          this.deps.protocolVersion,
          this.deps.submissions.fileInputSupported,
          this.deps.submissions.initSupported,
          this.deps.permissionCeilingEnabled === true &&
            this.deps.submissions.permissionCeilingSupported,
        );
        this.deps.submissions.handle(id, "session/send", input);
      } else {
        const result =
          method === "session/input/open"
            ? pool.open(
                owner,
                params,
                this.deps.protocolVersion,
                this.deps.permissionCeilingEnabled === true &&
                  this.deps.submissions.permissionCeilingSupported,
              )
            : method === "session/input/append"
              ? pool.append(owner, params)
              : pool.closeInput(owner, params);
        this.deps.send({ jsonrpc: "2.0", id, result });
      }
    } catch (error) {
      this.deps.fail(
        id,
        -32602,
        error instanceof SessionInputTransferError
          ? error.message
          : "图片上传参数、正文或身份无效；尚未提交会话任务。",
      );
    }
    return true;
  }
}
