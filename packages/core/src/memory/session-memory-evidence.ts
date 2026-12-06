import { isMemoryReadTool } from "../ant/memory-tools.js";

export function isSharedMemoryScope(scope: unknown): scope is string {
  return typeof scope === "string" && /^v3-[a-z0-9_-]{1,24}-[a-f0-9]{64}$/u.test(scope);
}

/** Any unclassified portion of the original input keeps publication in its exact scope. */
export function hasUnprovedMemoryInputs(row: Record<string, unknown>): boolean {
  return (
    row.executionOrigin === "exec" ||
    (Object.hasOwn(row, "compacted") && row.compacted !== false) ||
    Object.hasOwn(row, "antMailOrigin") ||
    Object.hasOwn(row, "nativeSearch") ||
    Object.hasOwn(row, "zhipuSearchObservation") ||
    (Array.isArray(row.searchCalls) && row.searchCalls.length > 0) ||
    (row.role === "tool" && (typeof row.name !== "string" || !isMemoryReadTool(row.name))) ||
    (Array.isArray(row.toolCalls) &&
      row.toolCalls.some(
        (call: unknown) =>
          call === null ||
          typeof call !== "object" ||
          !("name" in call) ||
          typeof call.name !== "string" ||
          !isMemoryReadTool(call.name),
      ))
  );
}

function turnKey(row: Record<string, unknown>, sessionId: string): string | undefined {
  if (
    row.version !== 1 ||
    row.source !== "session-task-history" ||
    row.sessionId !== sessionId ||
    typeof row.taskId !== "string" ||
    row.taskId.length === 0 ||
    typeof row.agentId !== "string" ||
    row.agentId.length === 0 ||
    typeof row.recordId !== "string" ||
    row.recordId.length === 0 ||
    typeof row.generation !== "number" ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 0
  )
    return undefined;
  return JSON.stringify([row.taskId, row.agentId, row.generation]);
}

/** Scan the complete original, including facts beyond the bounded model preview. */
export class SessionMemoryEvidence {
  #ineligible = false;
  #openTurn: string | undefined;
  #lastTurn: string | undefined;
  #scope: string | undefined;

  constructor(private readonly sessionId: string) {}

  accept(row: Record<string, unknown>): void {
    if (this.#ineligible) return;
    if (row.role === "system") {
      // Selection only controls the model destination. Other model views, interrupted
      // steps and borrowed context need affirmative provenance of their own.
      if (row.name !== "codant_session_model") this.#ineligible = true;
      return;
    }
    const key = turnKey(row, this.sessionId);
    if (
      key === undefined ||
      key === this.#lastTurn ||
      (this.#openTurn === undefined ? row.role !== "user" : key !== this.#openTurn) ||
      hasUnprovedMemoryInputs(row)
    ) {
      this.#ineligible = true;
      return;
    }
    this.#openTurn = key;
    if (!Object.hasOwn(row, "sharedMemoryScope")) return;
    const scope = row.sharedMemoryScope;
    if (
      row.role !== "assistant" ||
      typeof row.content !== "string" ||
      row.content.trim().length === 0 ||
      (Array.isArray(row.toolCalls) && row.toolCalls.length !== 0) ||
      !isSharedMemoryScope(scope) ||
      (this.#scope !== undefined && scope !== this.#scope)
    ) {
      this.#ineligible = true;
      return;
    }
    this.#scope = scope;
    this.#openTurn = undefined;
    this.#lastTurn = key;
  }

  get scope(): string | undefined {
    return this.#ineligible || this.#openTurn !== undefined ? undefined : this.#scope;
  }
}
