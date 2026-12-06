import { createHash } from "node:crypto";
import type { SessionManager } from "@codant/core/ant";
import { sessionUsageContextSchema } from "./session-usage-protocol.js";
import type { SessionUsageContext } from "./session-usage-protocol.js";

const identities = new WeakMap<object, number>();
let nextIdentity = 0;
function identity(value: object): number {
  const known = identities.get(value);
  if (known !== undefined) return known;
  if (!Number.isSafeInteger(++nextIdentity)) throw new Error("原会话上下文身份超安全整数");
  identities.set(value, nextIdentity);
  return nextIdentity;
}
const count = (value: number | undefined): number | null =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Actual current Session owner only; original pressure estimates never become account usage. */
export function captureSessionUsageContext(
  sessions: Pick<SessionManager, "usageContext" | "contextBreakdown">,
  sessionId: string,
  observedAt: number,
): SessionUsageContext {
  const captured = sessions.usageContext(sessionId);
  if (captured === undefined)
    return sessionUsageContextSchema.parse({
      source: "unavailable",
      scene: createHash("sha256")
        .update(JSON.stringify([sessionId, "unavailable"]))
        .digest("hex"),
      observedAt,
      taskId: null,
      generation: null,
      messageCount: null,
      usedTokens: null,
      contextWindow: null,
      ratio: null,
      basis: "unknown",
      compactCount: null,
      reason: "原会话当前上下文尚不可用；历史票据仍从原持久记录读取。",
    });
  const session = captured.session,
    breakdown = sessions.contextBreakdown(sessionId);
  const contextWindow = count(
    session.contextWindow ?? session.lastUsage?.contextWindow ?? session.boundModel?.contextWindow,
  );
  const usedTokens = count(breakdown?.usedTokens);
  const basis =
    breakdown === undefined
      ? "unknown"
      : breakdown.source === "estimate"
        ? "estimate"
        : session.lastUsageMessageCount < session.history.length
          ? "usage-plus-estimate"
          : "usage";
  const compactCount = count(captured.compactCount ?? undefined);
  const reasons = [
    ...(basis === "estimate"
      ? ["上下文占用来自原消息估算。"]
      : basis === "usage-plus-estimate"
        ? ["上下文占用为最近实际usage与新增消息估算之和。"]
        : []),
    ...(contextWindow === null || contextWindow === 0
      ? ["实际模型上下文窗口尚未确认，未采用默认128K。"]
      : []),
    ...(compactCount === null ? ["原采用次数未确认，旧压缩统计不代替采用事实。"] : []),
    ...(breakdown === undefined ? ["原上下文压力读取尚不可用。"] : []),
  ];
  const scene = createHash("sha256")
    .update(
      JSON.stringify([
        sessionId,
        identity(captured.identity),
        session.taskId,
        session.generation,
        session.submissionId,
        session.lastActivity,
        session.history.length,
        session.lastUsageMessageCount,
        session.lastUsage,
        contextWindow,
        usedTokens,
        basis,
        compactCount,
        session.boundModel === undefined
          ? null
          : [
              session.boundModel.alias,
              session.boundModel.provider,
              session.boundModel.wire,
              session.boundModel.model,
            ],
      ]),
    )
    .digest("hex");
  return sessionUsageContextSchema.parse({
    source: "actual-session-context",
    scene,
    observedAt,
    taskId: session.taskId ?? null,
    generation: count(session.generation),
    messageCount: session.history.length,
    usedTokens,
    contextWindow: contextWindow !== null && contextWindow > 0 ? contextWindow : null,
    ratio:
      usedTokens !== null && contextWindow !== null && contextWindow > 0
        ? usedTokens / contextWindow
        : null,
    basis,
    compactCount,
    reason: reasons.length === 0 ? null : reasons.join(" "),
  });
}
