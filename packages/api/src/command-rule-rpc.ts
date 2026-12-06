import type { ScoutApprovals } from "./scout-approvals.js";
import {
  commandRuleListParamsSchema,
  commandRuleRevokeParamsSchema,
  rememberCommandParamsSchema,
  commandRuleFrameFits,
  type CommandRuleListResponse,
  type CommandRuleNotice,
} from "./command-rule-protocol.js";

interface CommandRuleHost {
  readonly approvals: ScoutApprovals | undefined;
  readonly ownerId: string;
  readonly enabled: boolean;
  readonly accepting: boolean;
  readonly interactive: boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** A connection consumes the daemon's original store; it never opens another database. */
export class CommandRuleRequests {
  #disposed = false;
  readonly #detach: (() => void) | undefined;
  constructor(private readonly host: CommandRuleHost) {
    this.#detach = host.approvals?.observeCommandRules((revision) => {
      if (this.#disposed || !host.enabled || !host.accepting) return;
      host.send({ jsonrpc: "2.0", method: "commandRule/changed", params: { revision } });
    });
  }
  get supported(): boolean {
    return this.host.approvals?.commandRules !== undefined;
  }
  readonly notify = (notice: CommandRuleNotice): void => {
    if (this.#disposed || !this.host.enabled || !this.host.accepting || !this.host.interactive)
      return;
    this.host.send({ jsonrpc: "2.0", method: "approval/commandRule", params: notice });
  };
  dispose(): void {
    this.#disposed = true;
    this.#detach?.();
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (
      method !== "commandRule/list" &&
      method !== "commandRule/revoke" &&
      method !== "approval/rememberCommand"
    )
      return false;
    const h = this.host;
    // Never echo an unbounded identity, including on an unsupported connection.
    if (Buffer.byteLength(JSON.stringify(id)) > 1024) {
      h.fail(null, -32602, "命令规则请求ID超过1024字节，未执行操作。");
      return true;
    }
    if (this.#disposed || !h.enabled || !h.accepting || !this.supported) {
      h.fail(id, -32601, "当前连接未协商持久命令规则。");
      return true;
    }
    h.run(
      async () => {
        const approvals = h.approvals;
        const store = approvals?.commandRules;
        if (approvals === undefined || store === undefined || this.#disposed || !h.accepting)
          throw new Error("原命令规则连接已关闭。");
        let result: unknown;
        if (method === "commandRule/list") {
          const input = commandRuleListParamsSchema.parse(params);
          // One row per read lets the next cursor always name the first unsent row.
          let cursor = input.cursor;
          let page: CommandRuleListResponse | undefined;
          for (let index = 0; index < (input.limit ?? 50); index++) {
            const next = store.list({ ...(cursor === undefined ? {} : { cursor }), limit: 1 });
            page ??= { revision: next.revision, data: [], nextCursor: next.nextCursor };
            if (next.data.length === 0) {
              page.nextCursor = null;
              break;
            }
            const candidate = {
              revision: page.revision,
              data: [...page.data, ...next.data],
              nextCursor: next.nextCursor,
            };
            if (!commandRuleFrameFits({ jsonrpc: "2.0", id, result: candidate })) {
              if (page.data.length === 0) throw new Error("完整单条规则超过响应预算，未截断规则。");
              break;
            }
            page = candidate;
            if (next.nextCursor === null) break;
            cursor = next.nextCursor;
          }
          result = page;
        } else if (method === "commandRule/revoke") {
          const input = commandRuleRevokeParamsSchema.parse(params);
          result = store.revoke(input.ruleId, input.operationId);
          approvals.commandRulesChanged((result as { revision: number }).revision);
        } else {
          if (!h.interactive) throw new Error("持久授权需要原交互审批连接。");
          const input = rememberCommandParamsSchema.parse(params);
          result = approvals.rememberCommand(input.approvalId, input.candidateId, h.ownerId);
        }
        if (!commandRuleFrameFits({ jsonrpc: "2.0", id, result }))
          throw new Error("规则回执超过响应预算；请查阅规则，不要自动重发批准。");
        if (!this.#disposed && h.accepting) h.send({ jsonrpc: "2.0", id, result });
      },
      (error) => h.failOperation(id, error),
    );
    return true;
  }
}
