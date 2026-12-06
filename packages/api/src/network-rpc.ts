/** Read-only inspection of the daemon's original trusted network owner. */
import type { NetworkAccess } from "@codant/core/sandbox";
import { DAILY_PROTOCOL_VERSION, HUNT_PROTOCOL_VERSION } from "./protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { NETWORK_PROTOCOL_VERSION, networkStatusParamsSchema } from "./network-protocol.js";
import { NetworkQueries, NetworkQueryError, networkFrameBytes } from "./network-query.js";
import type { NetworkDecisionLog } from "./network-log.js";
import { SANDBOX_PROTOCOL_VERSION } from "./sandbox-protocol.js";

interface NetworkRequestDependencies {
  readonly network: NetworkAccess | undefined;
  readonly log: NetworkDecisionLog | undefined;
  readonly protocolVersion: string;
  send(value: unknown): boolean;
  close(): void;
}

export class NetworkRequests {
  #query: NetworkQueries | undefined;
  constructor(private readonly deps: NetworkRequestDependencies) {}
  get supported(): boolean {
    return this.deps.network !== undefined;
  }
  #fail(id: string, code: number, message: string): void {
    const frame = { jsonrpc: "2.0", id, error: { code, message } };
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > MAX_FRAME_BYTES) frame.error.message = "";
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > MAX_FRAME_BYTES) {
      this.deps.close();
      return;
    }
    this.deps.send(frame);
  }
  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "network/status") return false;
    const network = this.deps.network;
    if (
      network === undefined ||
      ![
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
        "0.13",
        SANDBOX_PROTOCOL_VERSION,
      ].includes(this.deps.protocolVersion)
    ) {
      this.#fail(id, -32601, "网络状态需要协议0.11；请升级daemon/client后重连。");
      return true;
    }
    const input = networkStatusParamsSchema.safeParse(params);
    if (!input.success) {
      this.#fail(id, -32602, "网络状态参数无效；cursor需原快照，limit为1到32。");
      return true;
    }
    try {
      const query = (this.#query ??= new NetworkQueries(
        network,
        this.deps.log,
        this.deps.protocolVersion === SANDBOX_PROTOCOL_VERSION,
      ));
      const result = query.status(id, input.data);
      if (networkFrameBytes(id, result) > MAX_FRAME_BYTES)
        throw new NetworkQueryError("budget_unconfirmed");
      this.deps.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.#fail(
        id,
        error instanceof NetworkQueryError
          ? error.kind === "stale_cursor"
            ? -32007
            : -32008
          : -32603,
        error instanceof NetworkQueryError
          ? error.kind === "stale_cursor"
            ? "原网络快照已变化；请重新读取完整状态。"
            : "原请求无法容纳完整网络状态页；请使用较短request id。"
          : "原网络状态读取未确认；请重新连接并检查daemon。",
      );
    }
    return true;
  }
}
