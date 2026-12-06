import type { z } from "zod";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import { sessionCompactParamsSchema, sessionCompactCeilingParamsSchema } from "./protocol.js";
import type { ScoutRuntimeLike } from "./connection-types.js";

interface CompactionDependencies {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly protocolVersion: string;
  readonly permissionCeilingEnabled: boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}
/** The original manual compact root, storage and model owner remain SessionManager's. */
export class SessionCompactionRequests {
  constructor(private readonly deps: CompactionDependencies) {}
  get permissionCeilingSupported(): boolean {
    return (
      this.deps.protocolVersion === DAILY_PROTOCOL_VERSION &&
      this.deps.runtime?.sessions.supportsPermissionCeiling === true
    );
  }
  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "session/compact") return false;
    const capped = hasPermissionCeiling(params);
    if (capped && (!this.deps.permissionCeilingEnabled || !this.permissionCeilingSupported)) {
      this.deps.fail(id, -32602, "原连接未协商完整执行上限；尚未创建压缩任务。");
      return true;
    }
    if (
      capped &&
      (params as { readonly permissionCeiling?: unknown }).permissionCeiling === undefined
    ) {
      this.deps.fail(id, -32602, "压缩执行上限必须是显式有效四档值。");
      return true;
    }
    const parsed = (
      capped ? sessionCompactCeilingParamsSchema : sessionCompactParamsSchema
    ).safeParse(params);
    if (!parsed.success) {
      this.deps.fail(id, -32602, "Invalid params");
      return true;
    }
    const input: z.infer<typeof sessionCompactCeilingParamsSchema> = parsed.data;
    this.deps.run(
      async () => {
        const runtime = this.deps.runtime;
        if (runtime === undefined) {
          this.deps.fail(id, -32601, "Scout runtime not available");
          return;
        }
        const permissionCeiling = input.permissionCeiling;
        const result = await runtime.sessions.compact(input.sessionId, input.instructions, {
          manual: true,
          ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
        });
        this.deps.send({
          jsonrpc: "2.0",
          id,
          result: {
            compacted: result.compacted,
            note: result.compacted ? "已压缩上下文" : "未压缩",
            ...(result.warning !== undefined ? { warning: result.warning } : {}),
          },
        });
      },
      (error) => this.deps.failOperation(id, error),
    );
    return true;
  }
}
