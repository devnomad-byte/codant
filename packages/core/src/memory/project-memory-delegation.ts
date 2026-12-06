import { createHash } from "node:crypto";
import type { ExecutionLease } from "../ant/execution-lease.js";
import type { ToolCallBlock } from "../model/types.js";

export const SCOUT_EXECUTION_GUIDANCE =
  "当前任务在包含实际工作中字节和模式的独立执行区运行；成果长期保留。依赖、Git能力或验证范围缺口按实际工件记录说明，回答不代表最终候选已集成或验收通过。";

/** Opaque host fact. Neither tool arguments nor restored messages can recreate it. */
export type ProjectMemoryDelegation = Readonly<{ callId: string }>;

const issued = new WeakMap<
  ProjectMemoryDelegation,
  {
    readonly scope: string;
    readonly arguments: string;
    readonly execution: ExecutionLease;
  }
>();

export function captureProjectMemoryDelegation(
  scope: string,
  call: ToolCallBlock,
  execution: ExecutionLease,
): ProjectMemoryDelegation {
  const token = Object.freeze({ callId: call.callId });
  issued.set(token, { scope, arguments: call.arguments, execution });
  return token;
}

export function consumeProjectMemoryDelegation(
  token: ProjectMemoryDelegation,
  execution: ExecutionLease,
  args: string,
  task: string,
): Readonly<{ scope: string; callId: string; argumentsSHA256: string }> | undefined {
  const source = issued.get(token);
  if (source === undefined) return;
  issued.delete(token);
  if (source.execution !== execution || source.arguments !== args || execution.signal.aborted)
    return;
  // The tool has already parsed this object; compare again at the original decompose boundary.
  try {
    if ((JSON.parse(args) as { task?: unknown } | null)?.task !== task) return;
  } catch {
    return;
  }
  return Object.freeze({
    scope: source.scope,
    callId: token.callId,
    argumentsSHA256: createHash("sha256").update(args).digest("hex"),
  });
}
