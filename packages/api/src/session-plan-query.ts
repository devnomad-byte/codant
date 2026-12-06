import { planIdentityOf, readPlanConfirmation } from "@codant/core/ant";
import type { PlanConfirmation } from "@codant/core/ant";
import { redactEventText } from "./event-redaction.js";
import { assertQueryFrame, queryFrameFits, validBoundary } from "./task-query-pages.js";
import { locateTask, projectTaskPage } from "./task-query-projection.js";
import { TaskQueryError } from "./task-query-source.js";
import type { TaskQuerySource } from "./task-query-source.js";
import {
  sessionPlanCursorSchema,
  sessionPlanParamsSchema,
  sessionPlanResponseSchema,
} from "./session-plan-protocol.js";
import type {
  SessionPlanParams,
  SessionPlanResponse,
  SessionPlanCursor,
} from "./session-plan-protocol.js";

/** Original Session identity plus the same fixed host journal; no task or writer recovery. */
export async function querySessionPlan(
  source: TaskQuerySource,
  input: SessionPlanParams,
  id: string,
  signal?: AbortSignal,
): Promise<SessionPlanResponse> {
  const params = sessionPlanParamsSchema.parse(input);
  assertQueryFrame(id, {});
  if (source.deps.store === undefined || source.deps.readSessionPlan === undefined)
    return {
      status: "unsupported",
      reason: "Original host TaskStore or Session history owner is unavailable",
    };
  let cursor: SessionPlanCursor | undefined;
  if (params.cursor !== undefined) {
    try {
      const bytes = Buffer.from(params.cursor, "base64url");
      if (!/^[A-Za-z0-9_-]+$/u.test(params.cursor) || bytes.toString("base64url") !== params.cursor)
        throw new Error("Non-canonical plan cursor");
      cursor = sessionPlanCursorSchema.parse(JSON.parse(bytes.toString("utf8")) as unknown);
    } catch (cause) {
      throw Object.assign(new TaskQueryError(-32602, "计划游标格式无效。"), { cause });
    }
  }
  if (cursor !== undefined && cursor.sessionId !== params.sessionId)
    throw new TaskQueryError(-32602, "计划游标不属于原会话。");
  const prefix = source.prefix(cursor?.throughSeq, cursor?.fingerprint);
  let confirmation: PlanConfirmation | undefined;
  for await (const entry of source.entries(prefix, signal)) {
    if (entry.command !== "task.confirmPlan") continue;
    const witnesses = entry.facts.filter((fact) => fact.kind === "task.evidence"),
      witness = witnesses[0];
    if (
      witnesses.length !== 1 ||
      witness?.kind !== "task.evidence" ||
      witness.version !== 1 ||
      witness.source !== "appendEvidence"
    )
      throw new TaskQueryError(-32044, "原宿主计划确认见证缺失或重复。");
    const value = readPlanConfirmation(witness.text);
    if (value === undefined || value.fact.taskId !== witness.taskId)
      throw new TaskQueryError(-32044, "原宿主计划确认来源身份无效。");
    if (value.owner.kind !== "session" || value.owner.id !== params.sessionId) continue;
    if (confirmation !== undefined && value.fact.revision <= confirmation.fact.revision)
      throw new TaskQueryError(-32044, "Original Session plan revision order changed");
    confirmation = value;
  }
  if (
    cursor !== undefined &&
    (confirmation === undefined || cursor.factSHA256 !== confirmation.factSHA256)
  )
    throw new TaskQueryError(-32602, "固定水位内原计划来源已变化。");
  const located =
    confirmation === undefined
      ? undefined
      : await locateTask(source, prefix, { taskId: confirmation.fact.taskId }, signal);
  if (
    confirmation !== undefined &&
    (located === undefined ||
      confirmation.fact.rootTaskId !== located.task.rootTaskId ||
      confirmation.fact.attempt !== (located.task.retryAttempt?.ordinal ?? 0))
  )
    throw new TaskQueryError(
      -32044,
      "Original Session confirmation task/root/attempt source changed",
    );
  const raw = await source.deps.readSessionPlan(params.sessionId, confirmation, signal);
  signal?.throwIfAborted();
  const pending =
    raw.pending === undefined
      ? undefined
      : {
          identity: planIdentityOf(raw.pending),
          source: "unconfirmed-raw-tool-result" as const,
          reason: "原工具结果含计划事实，但该固定水位没有对应宿主成功确认；未采用为当前计划。",
        };
  const legacy =
    raw.legacy === undefined
      ? undefined
      : {
          ...raw.legacy,
          text: redactEventText(raw.legacy.text),
          source: "historical-tool-text" as const,
        };
  const base = {
    status: "found" as const,
    sessionId: params.sessionId,
    ...prefix,
    ...(confirmation === undefined
      ? {}
      : { taskId: confirmation.fact.taskId, rootTaskId: confirmation.fact.rootTaskId }),
    rawBytes: raw.bytes,
    state:
      raw.unavailable !== undefined
        ? ("unavailable" as const)
        : confirmation !== undefined
          ? ("confirmed" as const)
          : pending !== undefined
            ? ("pending" as const)
            : legacy !== undefined
              ? ("legacy" as const)
              : ("none" as const),
    ...(raw.unavailable === undefined ? {} : { reason: raw.unavailable }),
    ...(pending === undefined ? {} : { pending }),
    ...(legacy === undefined ? {} : { legacy }),
  };
  if (confirmation === undefined) {
    assertQueryFrame(id, base);
    return sessionPlanResponseSchema.parse(base);
  }
  const confirmed = confirmation;
  const fact = raw.confirmed;
  if (fact === undefined) throw new TaskQueryError(-32044, "原工具结果没有匹配的成功计划。");
  const tasks = await projectTaskPage(source, prefix, [fact.taskId], signal),
    task = tasks.get(fact.taskId) as NonNullable<typeof located>["task"];
  const live = source.deps.live(fact.taskId);
  const active =
    raw.sessionAttached &&
    (task.status === "claimed" || task.status === "running") &&
    task.nextGeneration === fact.generation &&
    task.lease?.agentId === fact.agentId &&
    task.lease.generation === fact.generation &&
    task.lease.expiresAt > live.observedAt &&
    task.execution?.cancel === undefined &&
    task.execution?.blocked === undefined &&
    live.returned !== true &&
    live.cancelRequested !== true;
  const plan = fact.plan.map((step) => ({ ...step, step: redactEventText(step.step) }));
  const explanation = redactEventText(fact.explanation ?? "");
  const offset = cursor?.offset ?? 0,
    explanationOffset = cursor?.explanationOffset ?? 0;
  if (
    offset > plan.length ||
    explanationOffset > explanation.length ||
    !validBoundary(explanation, explanationOffset)
  )
    throw new TaskQueryError(-32602, "计划游标超出原清单或文本边界。");
  const selected: typeof plan = [];
  const make = (explanationEnd: number): SessionPlanResponse => {
    const endOffset = offset + selected.length;
    const more = endOffset < plan.length || explanationEnd < explanation.length;
    const nextCursor = more
      ? Buffer.from(
          JSON.stringify({
            version: 1,
            sessionId: params.sessionId,
            throughSeq: prefix.throughSeq,
            fingerprint: prefix.fingerprint,
            factSHA256: confirmed.factSHA256,
            offset: endOffset,
            explanationOffset: explanationEnd,
          }),
        ).toString("base64url")
      : undefined;
    return sessionPlanResponseSchema.parse({
      ...base,
      confirmed: {
        identity: planIdentityOf(fact),
        factSHA256: confirmed.factSHA256,
        event: confirmed.event,
        relation: !active
          ? "historical"
          : live.source === "cold-unknown"
            ? "unknown"
            : live.owned
              ? "current"
              : "historical",
        data: selected,
        offset,
        endOffset,
        totalSteps: plan.length,
        explanation: {
          text: explanation.slice(explanationOffset, explanationEnd),
          offset: explanationOffset,
          endOffset: explanationEnd,
          totalLength: explanation.length,
          complete: explanationEnd === explanation.length,
        },
        redacted:
          plan.some((step, index) => step.step !== (fact.plan[index] as typeof step).step) ||
          explanation !== (fact.explanation ?? ""),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    });
  };
  for (const step of plan.slice(offset, offset + (params.limit ?? 16))) {
    selected.push(step);
    if (!queryFrameFits(id, make(explanationOffset))) {
      selected.pop();
      break;
    }
  }
  const boundaries = [0];
  for (const char of explanation)
    boundaries.push((boundaries[boundaries.length - 1] as number) + char.length);
  let low = boundaries.indexOf(explanationOffset),
    high = boundaries.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (queryFrameFits(id, make(boundaries[mid] as number))) low = mid;
    else high = mid - 1;
  }
  const end = boundaries[low] as number;
  if (
    (offset < plan.length || explanationOffset < explanation.length) &&
    selected.length === 0 &&
    end === explanationOffset
  )
    throw new TaskQueryError(-32602, "原计划字段超出查询帧预算，未裁切清单或伪造完成。");
  const result = make(end);
  assertQueryFrame(id, result);
  return result;
}
