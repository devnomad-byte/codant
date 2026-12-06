import { performance } from "node:perf_hooks";
import { requestTaskQuery } from "./task-query-client.js";
import type { TaskQueryRecord } from "./scheduler-protocol.js";

// A response remains available in the original history when these display budgets are exceeded.
const MAX_RECORD_UNITS = 2 * 1024 * 1024;
const MAX_RESULT_UNITS = 8 * 1024 * 1024;
const MAX_SCAN_UNITS = 32 * 1024 * 1024;
const MAX_PAGES = 2048;
const QUERY_BUDGET_MS = 30_000;

type ObjectValue = Record<string, unknown>;
type WorkerResult = { sequence: number; agentId: string; generation: number; reply: string };
type Delivery = {
  sequence: number;
  agentId: string;
  generation: number;
  artifactId: string;
  candidateSHA256: string;
  checkPlanSHA256: string;
};
type Completion = {
  accepted?: {
    generation: number;
    artifactId: string;
    candidateSHA256: string;
    checkPlanSHA256: string;
  };
  completed?: true;
};
type PartialRecord = { first: TaskQueryRecord; text: string; end: number };
type ChunkedFact = { total: number; next: number; text: string; generation: number };

function unavailable(): never {
  throw new Error("原任务答案来源未能完整确认");
}
function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
}
function parse(text: string): ObjectValue | undefined {
  try {
    return object(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function generation(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
function deliveryFields(
  value: ObjectValue,
): { artifactId: string; candidateSHA256: string; checkPlanSHA256: string } | undefined {
  if (
    !nonempty(value.artifactId) ||
    typeof value.candidateSHA256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.candidateSHA256) ||
    typeof value.checkPlanSHA256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.checkPlanSHA256)
  )
    return undefined;
  return {
    artifactId: value.artifactId,
    candidateSHA256: value.candidateSHA256,
    checkPlanSHA256: value.checkPlanSHA256,
  };
}

/** Read the accepted result, not an 8 KiB task preview or an intermediate assistant message. */
export async function readHuntAnswer(
  taskId: string,
  rootTaskId: string,
  signal?: AbortSignal,
): Promise<string> {
  const results: WorkerResult[] = [];
  const exhausted: number[] = [];
  const deliveries: Delivery[] = [];
  const completions = new Map<number, Completion>();
  const chunks = new Map<string, ChunkedFact>();
  let pending: PartialRecord | undefined;
  let throughSeq: number | undefined;
  let fingerprint: string | undefined;
  let cursor: string | undefined;
  const cursors = new Set<string>();
  let scanned = 0;
  let lastSequence = -1;
  let lastFactIndex = -1;
  const deadline = performance.now() + QUERY_BUDGET_MS;

  function payload(value: ObjectValue, record: TaskQueryRecord): void {
    if (value.source === "worker-task-result") {
      if (
        value.version !== 1 ||
        !nonempty(value.agentId) ||
        !generation(value.generation) ||
        value.generation !== record.observedGeneration
      )
        unavailable();
      if (value.kind === "exhausted" && typeof value.reason === "string") {
        exhausted.push(value.generation);
        return;
      }
      if (
        value.kind !== "answer" ||
        typeof value.reply !== "string" ||
        value.reply.length > MAX_RESULT_UNITS
      )
        unavailable();
      results.push({
        sequence: record.journalSeq,
        agentId: value.agentId,
        generation: value.generation,
        reply: value.reply,
      });
    } else if (value.source === "hunt-delivery-confirmed") {
      const fields = deliveryFields(value);
      if (
        value.version !== 1 ||
        value.taskId !== taskId ||
        value.rootTaskId !== rootTaskId ||
        value.parentTaskId !== null ||
        value.deliverable !== "answer" ||
        !nonempty(value.agentId) ||
        !generation(value.generation) ||
        value.generation !== record.observedGeneration ||
        fields === undefined
      )
        unavailable();
      deliveries.push({
        sequence: record.journalSeq,
        agentId: value.agentId,
        generation: value.generation,
        ...fields,
      });
    }
  }

  function evidence(text: string, record: TaskQueryRecord): void {
    const value = parse(text);
    if (value === undefined) {
      if (
        /^\s*\{"version":1,"source":"(?:worker-task-result|hunt-delivery-confirmed|scout-evidence-chunk)"/u.test(
          text,
        )
      )
        unavailable();
      return;
    }
    if (value.source !== "scout-evidence-chunk") {
      payload(value, record);
      return;
    }
    if (
      value.version !== 1 ||
      !nonempty(value.factId) ||
      !Number.isSafeInteger(value.offset) ||
      !Number.isSafeInteger(value.totalCodeUnits) ||
      typeof value.text !== "string" ||
      !generation(record.observedGeneration)
    )
      unavailable();
    const offset = value.offset as number;
    const total = value.totalCodeUnits as number;
    if (total < 1 || total > MAX_RESULT_UNITS || offset < 0 || offset + value.text.length > total)
      unavailable();
    let fact = chunks.get(value.factId);
    if (fact === undefined) {
      if (offset !== 0) unavailable();
      fact = { total, next: 0, text: "", generation: record.observedGeneration };
      chunks.set(value.factId, fact);
    }
    if (
      fact.total !== total ||
      fact.next !== offset ||
      fact.generation !== record.observedGeneration
    )
      unavailable();
    fact.text += value.text;
    fact.next += value.text.length;
    if (fact.next === fact.total) {
      chunks.delete(value.factId);
      const reconstructed = parse(fact.text);
      if (reconstructed === undefined) unavailable();
      payload(reconstructed, record);
    }
  }

  function completedRecord(record: TaskQueryRecord, text: string): void {
    if (record.source === "appendEvidence" && record.command === "task.appendEvidence") {
      evidence(text, record);
      return;
    }
    if (record.source !== "task.patch" || record.command !== "task.complete") return;
    const value = parse(text);
    const set = object(value?.set);
    if (value?.kind !== "task.patch" || value.id !== taskId || set === undefined) unavailable();
    const current = completions.get(record.journalSeq) ?? {};
    if (set.status === "completed") {
      if (current.completed) unavailable();
      current.completed = true;
    }
    if (set.acceptanceMet === true) {
      const accepted =
        typeof set.acceptanceEvidence === "string" ? parse(set.acceptanceEvidence) : undefined;
      const fields = accepted === undefined ? undefined : deliveryFields(accepted);
      if (
        current.accepted !== undefined ||
        !generation(set.acceptanceGeneration) ||
        accepted?.source !== "hunt-delivery-confirmed" ||
        accepted.deliverable !== "answer" ||
        fields === undefined
      )
        unavailable();
      current.accepted = { generation: set.acceptanceGeneration, ...fields };
    }
    completions.set(record.journalSeq, current);
  }

  function fragment(record: TaskQueryRecord): void {
    const relevant =
      record.ownerTaskId === taskId &&
      ((record.source === "appendEvidence" && record.command === "task.appendEvidence") ||
        (record.source === "task.patch" && record.command === "task.complete"));
    if (!relevant) {
      if (pending !== undefined) unavailable();
      return;
    }
    scanned += record.text.length;
    if (
      scanned > MAX_SCAN_UNITS ||
      record.version !== 1 ||
      !record.complete ||
      record.recordLength > MAX_RECORD_UNITS ||
      record.endOffset !== record.offset + record.text.length ||
      record.endOffset > record.recordLength ||
      record.fragmentComplete !== (record.endOffset === record.recordLength)
    )
      unavailable();
    if (pending === undefined) {
      if (
        record.offset !== 0 ||
        record.journalSeq < lastSequence ||
        (record.journalSeq === lastSequence && record.factIndex <= lastFactIndex)
      )
        unavailable();
      pending = { first: record, text: "", end: 0 };
    } else if (
      record.journalSeq !== pending.first.journalSeq ||
      record.factIndex !== pending.first.factIndex ||
      record.source !== pending.first.source ||
      record.recordDigest !== pending.first.recordDigest ||
      record.recordLength !== pending.first.recordLength ||
      record.observedGeneration !== pending.first.observedGeneration ||
      record.offset !== pending.end
    )
      unavailable();
    pending.text += record.text;
    pending.end = record.endOffset;
    if (record.fragmentComplete) {
      completedRecord(pending.first, pending.text);
      lastSequence = record.journalSeq;
      lastFactIndex = record.factIndex;
      pending = undefined;
    }
  }

  for (let pageCount = 0; pageCount < MAX_PAGES; pageCount++) {
    signal?.throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) unavailable();
    const page = await requestTaskQuery(
      "task/evidence",
      { taskId, limit: 50, ...(cursor === undefined ? {} : { cursor }) },
      undefined,
      { timeoutMs: remaining, ...(signal === undefined ? {} : { signal }) },
    );
    signal?.throwIfAborted();
    if (
      page.status !== "found" ||
      page.taskId !== taskId ||
      page.rootId !== rootTaskId ||
      (throughSeq !== undefined && page.throughSeq !== throughSeq) ||
      (fingerprint !== undefined && page.fingerprint !== fingerprint)
    )
      unavailable();
    throughSeq = page.throughSeq;
    fingerprint = page.fingerprint;
    for (const record of page.data) {
      if (record.journalSeq > throughSeq) unavailable();
      fragment(record);
    }
    if (page.completePage) {
      if (page.nextCursor !== undefined || pending !== undefined || chunks.size !== 0)
        unavailable();
      const accepted = [...completions.entries()].filter(
        ([, value]) => value.completed && value.accepted,
      );
      if (accepted.length !== 1) unavailable();
      const [sequence, completion] = accepted[0] ?? unavailable();
      const required = completion.accepted ?? unavailable();
      const matching = deliveries.filter(
        (item) =>
          item.sequence < sequence &&
          item.generation === required.generation &&
          item.artifactId === required.artifactId &&
          item.candidateSHA256 === required.candidateSHA256 &&
          item.checkPlanSHA256 === required.checkPlanSHA256,
      );
      if (matching.length !== 1) unavailable();
      const delivery = matching[0] ?? unavailable();
      if (exhausted.includes(delivery.generation)) unavailable();
      const answers = results.filter(
        (item) =>
          item.sequence < delivery.sequence &&
          item.generation === delivery.generation &&
          item.agentId === delivery.agentId,
      );
      if (answers.length !== 1) unavailable();
      return (answers[0] ?? unavailable()).reply;
    }
    if (page.nextCursor === undefined || cursors.has(page.nextCursor)) unavailable();
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return unavailable();
}
