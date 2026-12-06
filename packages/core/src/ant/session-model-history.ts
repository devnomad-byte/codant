import { ConfigError } from "../model/types.js";
import { sessionModelRecordSchema } from "../context/session-model-selection-schema.js";
import type { SessionModelRecord } from "../context/session-model-selection-schema.js";

type Phase<P extends SessionModelRecord["phase"]> = Extract<SessionModelRecord, { phase: P }>;
export interface RecoveredSessionModelRequest {
  readonly request: Phase<"requested">;
  readonly terminal: Phase<"applied"> | Phase<"failed"> | "pending";
}
export interface RecoveredSessionModel {
  readonly requests: ReadonlyMap<string, RecoveredSessionModelRequest>;
  readonly current?: Phase<"applied">;
  readonly pending?: { readonly status: "unconfirmed"; readonly record: Phase<"requested"> };
  readonly failure?: Phase<"failed">;
}
export function invalidSessionModelHistory(): ConfigError {
  return new ConfigError("原会话模型选择记录损坏、顺序或来源不符；原历史保留，未恢复选择。");
}
export function encodeSessionModelRecord(record: SessionModelRecord): string {
  const parsed = sessionModelRecordSchema.safeParse(record);
  if (!parsed.success) throw invalidSessionModelHistory();
  const payload = JSON.stringify(parsed.data) + "\n";
  if (Buffer.byteLength(payload) > 65536) throw invalidSessionModelHistory();
  return payload;
}
function sameRequest(record: SessionModelRecord, request: Phase<"requested">): boolean {
  return (
    record.selectionId === request.selectionId &&
    record.previousSelectionId === request.previousSelectionId &&
    JSON.stringify(record.choice) === JSON.stringify(request.choice)
  );
}
/** A concrete ordered control record projection; never executes a recovered request. */
export class SessionModelHistory {
  readonly #requests = new Map<string, RecoveredSessionModelRequest>();
  #current: Phase<"applied"> | undefined;
  #pending: Phase<"requested"> | undefined;
  #failure: Phase<"failed"> | undefined;
  constructor(private readonly sessionId: string) {}
  accept(value: unknown): void {
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      value.name !== "codant_session_model"
    )
      return;
    const parsed = sessionModelRecordSchema.safeParse(value);
    if (!parsed.success || parsed.data.sessionId !== this.sessionId)
      throw invalidSessionModelHistory();
    const record = parsed.data;
    if (record.phase === "requested") {
      if (
        this.#pending !== undefined ||
        this.#requests.has(record.selectionId) ||
        record.previousSelectionId !== (this.#current?.selectionId ?? null)
      )
        throw invalidSessionModelHistory();
      if (this.#requests.size >= 16384)
        throw new ConfigError("模型选择恢复记录超过16384项；原历史保留，未恢复选择。");
      this.#requests.set(
        record.selectionId,
        Object.freeze({ request: record, terminal: "pending" }),
      );
      this.#pending = record;
      this.#failure = undefined;
    } else {
      if (this.#pending === undefined || !sameRequest(record, this.#pending))
        throw invalidSessionModelHistory();
      this.#requests.set(
        record.selectionId,
        Object.freeze({ request: this.#pending, terminal: record }),
      );
      if (record.phase === "applied") {
        this.#current = record;
        this.#failure = undefined;
      } else this.#failure = record;
      this.#pending = undefined;
    }
  }
  snapshot(): RecoveredSessionModel | undefined {
    if (this.#requests.size === 0) return undefined;
    return Object.freeze({
      requests: new Map(this.#requests),
      ...(this.#current === undefined ? {} : { current: this.#current }),
      ...(this.#pending === undefined
        ? {}
        : { pending: Object.freeze({ status: "unconfirmed" as const, record: this.#pending }) }),
      ...(this.#failure === undefined ? {} : { failure: this.#failure }),
    });
  }
}
