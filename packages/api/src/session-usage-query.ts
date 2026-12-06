import type { UsageRequest } from "@codant/core/model";
import { assertQueryFrame, queryFrameFits } from "./task-query-pages.js";
import { projectSessionUsage, localUsageBudget } from "./session-usage-projection.js";
import { queryDigest, TaskQueryError } from "./task-query-source.js";
import type { TaskQuerySource } from "./task-query-source.js";
import {
  sessionUsageParamsSchema,
  sessionUsageCursorSchema,
  sessionUsageResponseSchema,
  sessionUsageContextSchema,
} from "./session-usage-protocol.js";
import type {
  SessionUsageParams,
  SessionUsageResponse,
  SessionUsageCursor,
} from "./session-usage-protocol.js";

/** Fixed original journal, independently verified original raw compact source, actual context scene. */
export async function querySessionUsage(
  source: TaskQuerySource,
  input: SessionUsageParams,
  id: string,
  signal?: AbortSignal,
): Promise<SessionUsageResponse> {
  const params = sessionUsageParamsSchema.parse(input);
  assertQueryFrame(id, {});
  const readUsage = source.deps.readSessionUsage,
    contextOf = source.deps.sessionUsageContext;
  if (source.deps.store === undefined || readUsage === undefined || contextOf === undefined)
    return {
      status: "unsupported",
      reason: "Original TaskStore, Session history or context owner unavailable",
    };
  let cursor: SessionUsageCursor | undefined;
  if (params.cursor !== undefined) {
    try {
      const bytes = Buffer.from(params.cursor, "base64url");
      if (!/^[A-Za-z0-9_-]+$/u.test(params.cursor) || bytes.toString("base64url") !== params.cursor)
        throw new Error("Non-canonical usage cursor");
      cursor = sessionUsageCursorSchema.parse(JSON.parse(bytes.toString("utf8")) as unknown);
    } catch (cause) {
      throw Object.assign(new TaskQueryError(-32602, "用量游标格式无效。"), { cause });
    }
  }
  if (
    cursor !== undefined &&
    (cursor.sessionId !== params.sessionId ||
      (params.observedAfterSeq !== undefined &&
        params.observedAfterSeq !== cursor.observationAfterSeq))
  )
    throw new TaskQueryError(-32602, "用量游标会话或观察起点不一致。");
  const prefix = source.prefix(cursor?.throughSeq, cursor?.fingerprint);
  const afterSeq = cursor?.observationAfterSeq ?? params.observedAfterSeq ?? 0;
  if (afterSeq > prefix.throughSeq) throw new TaskQueryError(-32602, "用量观察起点来自未来。");
  const capturedContext = sessionUsageContextSchema.parse(contextOf(params.sessionId));
  const original = await projectSessionUsage(source, prefix, params.sessionId, signal);
  const projection = original.projection,
    summary = projection.summary(afterSeq);
  const compactTickets = new Set<string>();
  for (let offset = 0; ; offset += 64) {
    const page = projection.page(offset, 64);
    for (const request of page.data)
      if (request.purpose === "compact")
        compactTickets.add(JSON.stringify([request.rootTaskId, request.taskId, request.ticketId]));
    if (offset + page.data.length >= page.total) break;
  }
  const compact = await readUsage(
    params.sessionId,
    (root, task, ticket) => compactTickets.has(JSON.stringify([root, task, ticket])),
    signal,
  );
  if (signal?.aborted) throw new TaskQueryError(-32800, "用量查询已取消，原业务执行未重派。");
  const context = sessionUsageContextSchema.parse(contextOf(params.sessionId));
  if (capturedContext.scene !== context.scene)
    throw new TaskQueryError(-32044, "用量查询期间原会话场景已改变，请读取新快照。");
  const budget = localUsageBudget(summary.budgets, original.roots);
  const legacyBudgetRoots = summary.budgets.filter(
    (value) => value.state === "historical" && value.coverage === "legacy-unmeasured",
  ).length;
  const complete =
    original.roots > 0 &&
    budget.uninitializedRoots === 0 &&
    original.storeRootsWithoutSessionProvenance === 0 &&
    legacyBudgetRoots === 0 &&
    compact.unlinkedAttempts === 0 &&
    compact.unclassifiedRows === 0 &&
    compact.unavailable === undefined;
  const coverage = {
    status: complete
      ? "verified-tickets"
      : budget.initializedRoots === 0
        ? "unmeasured"
        : "partial",
    originalRoots: original.roots,
    missingBudgetRoots: budget.uninitializedRoots,
    storeRootsWithoutSessionProvenance: original.storeRootsWithoutSessionProvenance,
    legacyBudgetRoots,
    incompleteCompactionAttempts: compact.unlinkedAttempts,
    unclassifiedRawRows: compact.unclassifiedRows,
  };
  const compaction = {
    source: compact.source,
    bytes: compact.bytes,
    sha256: compact.sha256,
    attempts: compact.attempts,
    linkedAttempts: compact.linkedAttempts,
    unlinkedAttempts: compact.unlinkedAttempts,
    partialLinks: compact.partialLinks,
    unclassifiedRows: compact.unclassifiedRows,
    unavailable: compact.unavailable ?? null,
    latest:
      compact.latest === undefined
        ? null
        : {
            recordedAt: compact.latest.recordedAt,
            id: compact.latest.fact.id,
            attempt: compact.latest.fact.attempt,
            model: compact.latest.fact.model,
            outcome: compact.latest.fact.outcome,
            inputTokens: compact.latest.fact.usage.inputTokens ?? null,
            outputTokens: compact.latest.fact.usage.outputTokens ?? null,
            cache: compact.latest.fact.cache,
          },
  };
  const snapshotSHA256 = queryDigest({
    prefix,
    latest: summary.latest,
    session: summary.session,
    observed: summary.observed,
    coverage,
    budget,
    compaction,
    contextScene: context.scene,
  });
  if (cursor !== undefined && cursor.snapshotSHA256 !== snapshotSHA256)
    throw new TaskQueryError(-32602, "原用量或上下文来源已改变，不能续用旧快照游标。");
  const offset = cursor?.offset ?? 0,
    page = projection.page(offset, params.limit ?? 16);
  if (offset > page.total) throw new TaskQueryError(-32602, "原票据游标超出请求记录。");
  const selected: UsageRequest[] = [];
  const make = (): SessionUsageResponse => {
    const endOffset = offset + selected.length;
    const nextCursor =
      endOffset < page.total
        ? Buffer.from(
            JSON.stringify({
              version: 1,
              sessionId: params.sessionId,
              throughSeq: prefix.throughSeq,
              fingerprint: prefix.fingerprint,
              observationAfterSeq: afterSeq,
              snapshotSHA256,
              offset: endOffset,
            }),
          ).toString("base64url")
        : undefined;
    if (nextCursor !== undefined && nextCursor.length > 4096)
      throw new TaskQueryError(-32602, "原用量游标超过身份预算。");
    return sessionUsageResponseSchema.parse({
      status: "available",
      version: 1,
      source: "original-session-usage",
      sessionId: params.sessionId,
      observedAt: source.deps.scheduler().observedAt,
      prefix,
      observation: { afterSeq, completeFromSessionStart: afterSeq === 0 && complete },
      coverage,
      latest: summary.latest,
      session: summary.session,
      observed: summary.observed,
      budget,
      account: { source: "unavailable", quota: null, cost: null, currency: null },
      compaction,
      context,
      data: selected,
      offset,
      endOffset,
      totalRequests: page.total,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
  };
  for (const request of page.data) {
    selected.push(request);
    if (!queryFrameFits(id, make())) {
      selected.pop();
      break;
    }
  }
  if (selected.length === 0 && offset < page.total)
    throw new TaskQueryError(-32602, "完整原票据超过查询帧预算，未裁切字段或假报完整。");
  const result = make();
  assertQueryFrame(id, result);
  return result;
}
