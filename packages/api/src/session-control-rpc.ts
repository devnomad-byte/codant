import type { PermissionMode } from "@codant/core/ant";
import type { ScoutRuntimeLike } from "./connection-types.js";
import type { ScoutApprovals } from "./scout-approvals.js";
import {
  approvalRespondParamsSchema,
  modeSetParamsSchema,
  sessionContextParamsSchema,
  sessionInterruptParamsSchema,
} from "./protocol.js";

interface SessionControlHost {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly approvals: ScoutApprovals | undefined;
  readonly ownerId: string;
  readonly sessionId: string | undefined;
  setStartupMode(mode: PermissionMode): void;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** Existing connection controls retain their original owner, schemas and execution path. */
export class SessionControlRequests {
  constructor(private readonly host: SessionControlHost) {}

  handle(id: string, method: string, params: unknown): boolean {
    const h = this.host;
    if (method === "session/interrupt") {
      const parsed = sessionInterruptParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else {
        const sessions = h.runtime?.sessions;
        if (sessions?.interrupt === undefined) h.fail(id, -32601, "Interrupt not available");
        else {
          h.run(
            async () => {
              const result = await sessions.interrupt?.(parsed.data.sessionId);
              h.send({ jsonrpc: "2.0", id, result });
            },
            (error) => h.failOperation(id, error),
          );
        }
      }
    } else if (method === "session/context") {
      const parsed = sessionContextParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else {
        const sessions = h.runtime?.sessions;
        h.run(
          async () => {
            const breakdown =
              sessions?.readContextBreakdown === undefined
                ? sessions?.contextBreakdown?.(parsed.data.sessionId)
                : await sessions.readContextBreakdown(parsed.data.sessionId);
            if (breakdown === undefined) h.fail(id, -32022, "会话不存在");
            else h.send({ jsonrpc: "2.0", id, result: breakdown });
          },
          (error) => h.failOperation(id, error),
        );
      }
    } else if (method === "approval/respond") {
      const parsed = approvalRespondParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else {
        try {
          if (h.approvals?.resolveApproval(parsed.data.approvalId, parsed.data.decision, h.ownerId))
            h.send({ jsonrpc: "2.0", id, result: { ok: true } });
          else
            h.fail(id, -32012, "Approval is unavailable, expired or belongs to another connection");
        } catch (error) {
          h.failOperation(id, error);
        }
      }
    } else if (method === "mode/set") {
      const parsed = modeSetParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else if (h.runtime?.setPermissionMode === undefined)
        h.fail(id, -32601, "Permission mode not available");
      else {
        try {
          const sessionId = parsed.data.sessionId ?? h.sessionId;
          if (sessionId === undefined) h.setStartupMode(parsed.data.mode);
          else h.runtime.setPermissionMode(parsed.data.mode, sessionId);
          h.send({ jsonrpc: "2.0", id, result: { ok: true, mode: parsed.data.mode } });
        } catch (error) {
          h.failOperation(id, error);
        }
      }
    } else return false;
    return true;
  }
}
