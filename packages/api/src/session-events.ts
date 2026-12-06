import {
  displayToolPath,
  isDroppableEvent,
  normalizeToolPathArguments,
  planIdentityOf,
} from "@codant/core/ant";
import type { SessionEvent, TurnEventSink } from "@codant/core/ant";

import { redactEventText } from "./event-redaction.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import {
  freezeSessionEventWire,
  GIT_CONTEXT_UNAVAILABLE_SUMMARY,
} from "./session-event-protocol.js";
import type { SessionEventWire } from "./session-event-protocol.js";
import { SessionInputViews } from "./session-input-view.js";

/** 工具一行摘要长度上限（业界共识：一行摘要+有限预览）。 */
const SUMMARY_MAX = 120;
/** 工具结果预览行数上限（DDD09 §5.3）。 */
const PREVIEW_MAX_LINES = 3;
/** delta 类事件的高水位：写缓冲超过该值时丢弃（终态事件不受此限）。 */
export const DELTA_HIGH_WATER = Math.floor(MAX_FRAME_BYTES / 4);

/**
 * 工具摘要投影（DDD09 §4.1）：从原始参数白名单提取关键信息。
 * 完整参数永不外发（PRD 5.12 脱敏纪律）；解析失败退化为工具名。
 */
export function toolSummary(tool: string, args: string | undefined): string | undefined {
  if (args === undefined) return undefined;
  const normalized = normalizeToolPathArguments(tool, args);
  if (!normalized.ok) return undefined;
  const encodedPath = normalized.args !== args;
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized.args);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const fields = parsed as Record<string, unknown>;
  const keys = ["path", "command", "pattern", "url", "query"];
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string" && value.length > 0) {
      const redacted = redactEventText(value);
      const display = encodedPath && key === "path" ? displayToolPath(redacted) : redacted;
      const summary = display.length > SUMMARY_MAX ? `${display.slice(0, SUMMARY_MAX)}…` : display;
      return summary.replaceAll("\n", " ");
    }
  }
  return undefined;
}

/** 工具结果预览：首 3 行，超限截断并标记（dsh 双层截断思想的行级版）。 */
export function previewOf(result: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  const lines = redactEventText(result)
    .split("\n")
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return undefined;
  const marker = "...";
  const preview = lines
    .slice(0, PREVIEW_MAX_LINES)
    .map((line) => {
      if (line.length <= SUMMARY_MAX) return line;
      const prefix = line.slice(0, SUMMARY_MAX - marker.length);
      return prefix.replace(/[\uD800-\uDBFF]$/u, "") + marker;
    })
    .join("\n");
  return lines.length > PREVIEW_MAX_LINES
    ? `${preview}\n…（+${lines.length - PREVIEW_MAX_LINES} 行）`
    : preview;
}

/** 内部事件 → 线上事件：args/result 在此边界脱敏为 summary/preview 后剔除。 */
export function toWireSessionEvent(event: SessionEvent): SessionEventWire {
  const query = event.query !== undefined ? redactEventText(event.query) : undefined;
  const isError =
    event.isError ??
    (event.type === "tool/completed" && event.result !== undefined
      ? event.result.startsWith("错误") || event.result.startsWith("edit_file internal error")
      : undefined);
  return {
    sessionId: event.sessionId,
    turnId: event.turnId,
    seq: event.seq,
    type: event.type,
    at: event.at,
    ...(event.delta !== undefined ? { delta: redactEventText(event.delta) } : {}),
    ...(event.tool !== undefined ? { tool: redactEventText(event.tool) } : {}),
    ...(event.type === "tool/started" || event.type === "tool/completed"
      ? { summary: toolSummary(event.tool ?? "", event.args) }
      : {}),
    ...(event.type === "model/started" && event.gitContextUnavailable === true
      ? { summary: GIT_CONTEXT_UNAVAILABLE_SUMMARY }
      : {}),
    ...(event.type === "tool/completed" ? { preview: previewOf(event.result) } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...(event.reply !== undefined ? { reply: redactEventText(event.reply) } : {}),
    ...(event.error !== undefined ? { error: redactEventText(event.error) } : {}),
    ...(event.usage !== undefined ? { usage: event.usage } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(event.plan !== undefined
      ? { plan: event.plan.map((item) => ({ ...item, step: redactEventText(item.step) })) }
      : {}),
    ...(event.planExplanation !== undefined
      ? { planExplanation: redactEventText(event.planExplanation) }
      : {}),
    /* DDD17：归属/统计原样透传，摘要仍须经过展示脱敏。 */
    ...(event.antId !== undefined ? { antId: event.antId } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.beforeMessages !== undefined ? { beforeMessages: event.beforeMessages } : {}),
    ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
    ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
    ...(event.keptMessages !== undefined ? { keptMessages: event.keptMessages } : {}),
    ...(event.summaryPreview !== undefined
      ? { summaryPreview: redactEventText(event.summaryPreview) }
      : {}),
    ...(event.pressureAfter !== undefined ? { pressureAfter: event.pressureAfter } : {}),
    ...(event.consecutiveFailures !== undefined
      ? { consecutiveFailures: event.consecutiveFailures }
      : {}),
    ...(event.circuitOpen !== undefined ? { circuitOpen: event.circuitOpen } : {}),
    ...(event.clearedRounds !== undefined ? { clearedRounds: event.clearedRounds } : {}),
    ...(event.savedTokensEst !== undefined ? { savedTokensEst: event.savedTokensEst } : {}),
    /* DDD18：检索词/URL先脱敏，再按展示上限截断。 */
    ...(query !== undefined
      ? {
          query: query.length > SUMMARY_MAX ? `${query.slice(0, SUMMARY_MAX)}…` : query,
        }
      : {}),
    ...(event.resultCount !== undefined ? { resultCount: event.resultCount } : {}),
    ...(event.searchStatus !== undefined ? { searchStatus: event.searchStatus } : {}),
  };
}

export interface SessionEventWriter {
  /** 写一帧会话事件通知；实现方负责连接存活与背压。 */
  writeNotification(params: SessionEventWire): void;
  /** delta 高水位探测（写缓冲堆积时丢可丢弃事件）。 */
  backlogged(): boolean;
  readonly alive: boolean;
  readonly protocolVersion?: string;
  /** Confirmed opt-in on this writer's original connection, not inferred from version. */
  readonly supportsSearchStatusEvents?: boolean;
  preflightNotification?(params: SessionEventWire): void;
}

/**
 * 会话事件路由（DDD09 §4.2）：sessionId → 绑定连接；delta 类事件在写缓冲
 * 高水位时可丢弃（终态事件走 writeNotification 的既有溢出语义）。
 */
export class SessionEventRouter {
  readonly inputViews = new SessionInputViews();
  readonly #writers = new Map<string, Set<SessionEventWriter>>();
  readonly #residents = new WeakMap<
    SessionEventWriter,
    { readonly sessionId: string; readonly current: () => boolean }
  >();
  readonly #prepared = new WeakMap<
    SessionEvent,
    {
      readonly legacy: SessionEventWire;
      readonly v13: SessionEventWire;
    }
  >();

  #project(event: SessionEvent): { legacy: SessionEventWire; v13: SessionEventWire } {
    const legacy = freezeSessionEventWire(toWireSessionEvent(event));
    const v13 =
      event.type === "plan/updated" && event.planFact !== undefined
        ? freezeSessionEventWire({ ...legacy, planIdentity: planIdentityOf(event.planFact) })
        : legacy;
    return Object.freeze({ legacy, v13 });
  }

  bind(sessionId: string, writer: SessionEventWriter, current?: () => boolean): void {
    this.#bind("session", sessionId, writer);
    if (current === undefined) this.#residents.delete(writer);
    else this.#residents.set(writer, { sessionId, current });
  }

  /** Only a host-selected original Session can retain residency; event delivery alone cannot. */
  hasLiveSessionBinding(sessionId: string): boolean {
    for (const writer of this.#writers.get(JSON.stringify(["session", sessionId])) ?? []) {
      const resident = this.#residents.get(writer);
      if (resident?.sessionId === sessionId && writer.alive && resident.current()) return true;
    }
    return false;
  }

  bindTask(taskId: string, writer: SessionEventWriter): void {
    this.#bind("task", taskId, writer);
  }

  #bind(kind: "session" | "task", id: string, writer: SessionEventWriter): void {
    const key = JSON.stringify([kind, id]);
    const existing = this.#writers.get(key);
    if (existing !== undefined) existing.add(writer);
    else this.#writers.set(key, new Set([writer]));
  }

  unbind(writer: SessionEventWriter): void {
    this.#residents.delete(writer);
    for (const [sessionId, set] of this.#writers) {
      set.delete(writer);
      if (set.size === 0) this.#writers.delete(sessionId);
    }
  }

  /** daemon 注入 SessionManager 的 sink 工厂：未绑定的会话（CLI chat）零事件。 */
  sinkFor(sessionId: string): TurnEventSink {
    return this.#sink("session", sessionId);
  }

  sinkForTask(taskId: string): TurnEventSink {
    return this.#sink("task", taskId);
  }

  #sink(kind: "session" | "task", id: string): TurnEventSink {
    const key = JSON.stringify([kind, id]);
    return {
      inputStarted: (input): void => {
        if (kind === "session" && input.sessionId === id) this.inputViews.publish(input);
      },
      preflight: (event: SessionEvent): void => {
        const pair = this.#project(event);
        for (const params of [pair.legacy, pair.v13]) {
          const envelope =
            kind === "task"
              ? { jsonrpc: "2.0", method: "task/event", params: { taskId: id, event: params } }
              : { jsonrpc: "2.0", method: "session/event", params };
          const frame = JSON.stringify(envelope) + "\n";
          if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES)
            throw new Error("计划完整通知超过64KiB，请缩短清单或说明");
        }
        for (const writer of this.#writers.get(key) ?? []) {
          if (event.searchUnconfirmed === true && writer.supportsSearchStatusEvents !== true)
            continue;
          const wire = writer.protocolVersion === DAILY_PROTOCOL_VERSION ? pair.v13 : pair.legacy;
          writer.preflightNotification?.(wire);
        }
        this.#prepared.set(event, pair);
      },
      emit: (event: SessionEvent): void => {
        const writers = this.#writers.get(key);
        if (writers === undefined || writers.size === 0) return;
        const pair = this.#prepared.get(event) ?? this.#project(event);
        this.#prepared.delete(event);
        for (const writer of writers) {
          try {
            if (!writer.alive) continue;
            if (isDroppableEvent(event.type) && writer.backlogged()) continue;
            if (event.searchUnconfirmed === true && writer.supportsSearchStatusEvents !== true)
              continue;
            writer.writeNotification(
              writer.protocolVersion === DAILY_PROTOCOL_VERSION ? pair.v13 : pair.legacy,
            );
          } catch {
            this.unbind(writer);
            try {
              process.stderr.write("[codant] Session event observer failed; detached.\n");
            } catch {
              // Display and diagnostic failures must not fail the executing turn.
              continue;
            }
          }
        }
      },
    };
  }
}
