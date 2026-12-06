import { randomUUID } from "node:crypto";
import type { PlanFact } from "../context/plan-fact-schema.js";
import type { PlanOwner } from "../context/plan-confirmation.js";

export type PlanIdentity = Omit<PlanFact, "plan" | "explanation">;

/** Host identity only; plan text always follows the original API redaction. */
export function planIdentityOf(fact: PlanFact): PlanIdentity {
  const { schemaVersion, revision, taskId, rootTaskId, attempt, agentId, generation } = fact;
  const { recordId, toolCallId } = fact.sourceRecord;
  return Object.freeze({
    schemaVersion,
    revision,
    taskId,
    rootTaskId,
    attempt,
    agentId,
    generation,
    sourceRecord: Object.freeze({ recordId, toolCallId }),
  });
}

/**
 * 会话轮次事件（DDD09 + DDD17 扩展 + DDD18 搜索）：turn 执行过程向客户端推送的最小事件集。
 * 信封字段与 api 层 zod schema（session/event 通知）一一对应；core 不感知展示。
 * DDD17：+compact 四类型（压缩可见性）+antId（蚁归属，多蚁时工具行/动作追踪）。
 * DDD18：+search 两类型（厂商原生搜索过程可见性）。
 */

export type SessionEventType =
  | "turn/started"
  | "model/started"
  | "model/text-delta"
  | "model/reasoning-delta"
  | "model/completed"
  | "tool/started"
  | "tool/completed"
  | "search/started"
  | "search/completed"
  | "turn/completed"
  | "turn/interrupted"
  | "turn/failed"
  | "compact/started"
  | "microcompact/completed"
  | "compact/completed"
  | "compact/failed"
  /** DDD30 A：原工具成功审计的计划投影。 */
  | "plan/updated";

export interface SessionEventUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface SessionEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly seq: number;
  readonly type: SessionEventType;
  readonly at: number;
  readonly delta?: string;
  readonly tool?: string;
  readonly summary?: string;
  /** Internal fact: only the API's fixed, non-sensitive notice may cross the wire. */
  readonly gitContextUnavailable?: true;
  readonly preview?: string;
  readonly isError?: boolean;
  readonly reply?: string;
  readonly error?: string;
  readonly usage?: SessionEventUsage;
  readonly durationMs?: number;
  /** DDD17：事件归属蚁（多蚁时工具行显示 [蚁名]；单蚁/会话级事件可省）。 */
  readonly antId?: string;
  /* ── 压缩事件字段（DDD17 §4.1） ── */
  /** compact：auto（轮前自动）| manual（/compact）。 */
  readonly reason?: "auto" | "manual";
  readonly beforeMessages?: number;
  readonly beforeTokens?: number;
  readonly contextWindow?: number;
  readonly keptMessages?: number;
  readonly summaryPreview?: string;
  readonly pressureAfter?: number;
  readonly consecutiveFailures?: number;
  readonly circuitOpen?: boolean;
  readonly clearedRounds?: number;
  readonly savedTokensEst?: number;
  /* ── 计划事件字段（DDD30 A） ── */
  /** plan/updated：步骤清单（渲染态）。 */
  readonly plan?: readonly { step: string; status: "pending" | "in_progress" | "completed" }[];
  readonly planExplanation?: string;
  /** Internal audited fact; the API exposes only its versioned identity DTO. */
  readonly planFact?: PlanFact;
  /* ── 搜索事件字段（DDD18 §8.1） ── */
  /** search：检索词（open_page/find_in_page 动作为 URL）。 */
  readonly query?: string;
  /** search/completed：结果条数。 */
  readonly resultCount?: number;
  /** search/completed：ok|failed。 */
  readonly searchStatus?: "ok" | "failed";
  /** Internal only: the provider has not confirmed a search result. */
  readonly searchUnconfirmed?: true;
  /** 内部字段：原始工具参数/原始工具输出——api 广播边界脱敏为 summary/preview 后剔除，永不外发。 */
  readonly args?: string;
  readonly result?: string;
}

/** 观察者（zcode sink 模式）：同步、非阻塞；实现方负责背压（delta 可丢）。 */
export interface TurnEventSink {
  emit(event: SessionEvent): void;
  /** Pure complete-wire preflight, including projection and escaping; no observer IO. */
  preflight?(event: SessionEvent): void;
  /** Optional local display projection; not an execution receipt or a new authorization. */
  inputStarted?(input: {
    readonly sessionOwner: object;
    readonly sessionId: string;
    readonly taskId: string;
    readonly turnId: string;
    readonly generation: number;
    readonly submissionId?: string;
    readonly imageCount: number;
    readonly fileCount: number;
    readonly text: string;
  }): void;
}

/** 可丢弃事件类别（背压时允许丢，终态事件不丢）。 */
export function isDroppableEvent(type: SessionEventType): boolean {
  return (
    type === "model/text-delta" ||
    type === "model/reasoning-delta" ||
    type === "microcompact/completed"
  );
}

/**
 * 轮次发射器：持有会话内单调 seq，turn 循环各插桩点调用。
 * sink 未注入时全部为空操作（hunt/CLI 路径零开销）。
 */
export class TurnEmitter {
  readonly #sessionId: string;
  readonly #turnId: string;
  readonly #sink: TurnEventSink | undefined;
  readonly #antId: string | undefined;
  readonly #planOwner: PlanOwner;
  #seq = 0;
  readonly #preparedPlans = new WeakSet<SessionEvent>();

  constructor(
    sessionId: string,
    turnId: string,
    sink: TurnEventSink | undefined,
    antId?: string,
    ownerKind: PlanOwner["kind"] = "session",
  ) {
    this.#planOwner = Object.freeze({ kind: ownerKind, id: sessionId });
    this.#sessionId = sessionId;
    this.#turnId = turnId;
    this.#sink = sink;
    this.#antId = antId;
  }

  static forTask(
    taskId: string,
    generation: number,
    agentId: string,
    sink?: TurnEventSink,
  ): TurnEmitter {
    return new TurnEmitter(taskId, `task-${generation}`, sink, agentId, "task");
  }

  planOwner(): PlanOwner {
    return this.#planOwner;
  }
  get turnId(): string {
    return this.#turnId;
  }

  /** Freeze the exact sequence/time before the original result is captured or persisted. */
  preparePlan(fields: Pick<SessionEvent, "plan" | "planExplanation" | "planFact">): SessionEvent {
    const event: SessionEvent = Object.freeze({
      sessionId: this.#sessionId,
      turnId: this.#turnId,
      seq: this.#seq + 1,
      type: "plan/updated",
      at: Date.now(),
      ...(this.#antId === undefined ? {} : { antId: this.#antId }),
      ...fields,
    });
    const { planFact, ...legacy } = event;
    const params = Object.freeze({
      ...legacy,
      ...(planFact === undefined ? {} : { planIdentity: planIdentityOf(planFact) }),
    });
    const frame = JSON.stringify({ jsonrpc: "2.0", method: "session/event", params }) + "\n";
    if (Buffer.byteLength(frame, "utf8") > 64 * 1024)
      throw new Error("计划完整通知超过64KiB，请缩短清单或说明");
    this.#sink?.preflight?.(event);
    this.#preparedPlans.add(event);
    return event;
  }

  emitPreparedPlan(event: SessionEvent): void {
    if (!this.#preparedPlans.has(event) || event.seq !== this.#seq + 1)
      throw new Error("计划事件不是原发射器预检的下一帧");
    this.#preparedPlans.delete(event);
    this.#seq = event.seq;
    this.#sink?.emit(event);
  }

  emit(
    type: SessionEventType,
    fields: Omit<SessionEvent, "sessionId" | "turnId" | "seq" | "type" | "at"> = {},
  ): void {
    if (this.#sink === undefined) return;
    this.#seq += 1;
    this.#sink.emit({
      sessionId: this.#sessionId,
      turnId: this.#turnId,
      seq: this.#seq,
      type,
      at: Date.now(),
      ...(this.#antId !== undefined ? { antId: this.#antId } : {}),
      ...fields,
    });
  }
}

/**
 * 压缩事件发射器（DDD17 §5.3）：compact 发生在 turn 之前（无 turnId 语义），
 * 每个发射器使用独立的不透明 turnId，并持有本实例单调 seq；与 TurnEmitter
 * 共用 sink，SessionEventRouter 原样保留身份与序号，不进行会话级重编号。
 */
export class CompactEmitter {
  readonly #sessionId: string;
  readonly #turnId: string;
  readonly #sink: TurnEventSink | undefined;
  #seq = 0;

  constructor(sessionId: string, sink: TurnEventSink | undefined) {
    this.#sessionId = sessionId;
    this.#turnId = `compact-${randomUUID()}`;
    this.#sink = sink;
  }

  emit(
    type: Extract<
      SessionEventType,
      "compact/started" | "microcompact/completed" | "compact/completed" | "compact/failed"
    >,
    fields: Omit<SessionEvent, "sessionId" | "turnId" | "seq" | "type" | "at"> = {},
  ): SessionEvent | undefined {
    if (this.#sink === undefined) return;
    this.#seq += 1;
    const event: SessionEvent = Object.freeze({
      sessionId: this.#sessionId,
      turnId: this.#turnId,
      seq: this.#seq,
      type,
      at: Date.now(),
      ...fields,
    });
    this.#sink.emit(event);
    return event;
  }
}
