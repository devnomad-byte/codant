import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ModelAttemptAccounting } from "../model/attempt-accounting.js";
import type { ModelBudgetTicket } from "../model/token-budget.js";
import { projectUsageTokens } from "../model/usage-tokens.js";
import {
  memoryUsageStartSchema,
  memoryUsageOutcomeSchema,
  memoryUsageSourceSchema,
} from "../context/memory-usage-schema.js";
import type {
  MemoryUsageStart,
  MemoryUsageOutcome,
  MemoryUsagePhase,
  MemoryUsageSource,
} from "../context/memory-usage-schema.js";

/** Accounting failures must never become a fresh automatic model attempt. */
export class MemoryUsageStorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MemoryUsageStorageError";
  }
}
export interface MemoryUsageRun {
  readonly jobId: string;
  readonly runId: string;
  request(phase: MemoryUsagePhase, source: MemoryUsageSource): ModelAttemptAccounting;
}

// Internal identity evidence; consumer-provided properties cannot supply proof.
const runRequests = new WeakMap<MemoryUsageRun, ModelAttemptAccounting[]>();
export function memoryUsageRunRequests(
  run: MemoryUsageRun,
): readonly ModelAttemptAccounting[] | undefined {
  const requests = runRequests.get(run);
  return requests === undefined ? undefined : [...requests];
}

function label(value: string): string {
  return /^[\p{L}\p{N}][\p{L}\p{N}._:@/-]{0,511}$/u.test(value) &&
    !/\/\/|^[a-z]:\//iu.test(value) &&
    !/(?:^sk[-_]|^AIza|bearer|api[-_]?key|password|secret|token[=:])/iu.test(value)
    ? value
    : "omitted";
}
const now = (): number => Math.floor(Date.now() / 1000);

/** Uses the existing queue connection; owns no DB, timers, retries or model requests. */
export class MemoryUsageLedger {
  #failure: MemoryUsageStorageError | undefined;
  constructor(private readonly database: () => DatabaseSync) {}

  assertAvailable(): void {
    if (this.#failure !== undefined) throw this.#failure;
  }

  run(
    kind: string,
    key: string,
    assertCurrent: () => void,
    shutdownSignal?: AbortSignal,
  ): MemoryUsageRun {
    const sourceKind = memoryUsageStartSchema.shape.sourceKind.parse(kind);
    const jobId =
      "sha256-v1:" +
      createHash("sha256")
        .update(JSON.stringify([1, kind, key]))
        .digest("hex");
    const runId = randomUUID();
    const requests: ModelAttemptAccounting[] = [];
    const run: MemoryUsageRun = Object.freeze({
      jobId,
      runId,
      request: (phase: MemoryUsagePhase, input: MemoryUsageSource): ModelAttemptAccounting => {
        const original = Object.freeze(memoryUsageSourceSchema.parse(input));
        const source = Object.freeze({ jobId, runId, requestId: randomUUID(), phase });
        let previous = 0;
        const accounting = Object.freeze<ModelAttemptAccounting>({
          source,
          ...(shutdownSignal === undefined ? {} : { shutdownSignal }),
          begin: (attempt): ModelBudgetTicket => {
            this.assertAvailable();
            assertCurrent();
            const record = memoryUsageStartSchema.parse({
              version: 1,
              ticketId: randomUUID(),
              ...source,
              sourceKind,
              ...original,
              attempt: attempt.attempt,
              provider: label(attempt.provider),
              model: label(attempt.model),
              wire: attempt.wire,
              startedAt: now(),
              estimate: { inputTokens: attempt.inputEstimate, outputLimit: attempt.outputLimit },
            });
            if (record.attempt <= previous)
              throw new MemoryUsageStorageError("后台用量尝试序号没有前进，未发送请求");
            this.#begin(record, assertCurrent);
            previous = record.attempt;
            return this.#ticket(record);
          },
        });
        requests.push(accounting);
        return accounting;
      },
    });
    runRequests.set(run, requests);
    return run;
  }

  #begin(record: MemoryUsageStart, assertCurrent: () => void): void {
    let db: DatabaseSync | undefined;
    let transaction = false;
    try {
      db = this.database();
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
      assertCurrent();
      const pending = db
        .prepare(
          `
        SELECT s.ticket_id FROM memory_usage_starts s
        WHERE s.job_id=? AND NOT EXISTS
          (SELECT 1 FROM memory_usage_outcomes o WHERE o.ticket_id=s.ticket_id) LIMIT 1
      `,
        )
        .get(record.jobId);
      if (pending !== undefined)
        throw new MemoryUsageStorageError("该后台作业存在未确认用量，未自动再次发送模型请求");
      db.prepare(
        `
        INSERT INTO memory_usage_starts(ticket_id, job_id, run_id, request_id, attempt, record_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      ).run(
        record.ticketId,
        record.jobId,
        record.runId,
        record.requestId,
        record.attempt,
        JSON.stringify(record),
      );
      db.exec("COMMIT");
      transaction = false;
    } catch (error) {
      let cause = error;
      if (transaction && db !== undefined) {
        try {
          db.exec("ROLLBACK");
        } catch (cleanup) {
          cause = new AggregateError([error, cleanup], "后台开始账目与回滚均未确认");
        }
      }
      if (error instanceof MemoryUsageStorageError && cause === error) throw error;
      this.#failure = new MemoryUsageStorageError("后台用量开始未持久确认，未发送请求", { cause });
      throw this.#failure;
    }
  }

  #ticket(start: MemoryUsageStart): ModelBudgetTicket {
    let recorded: string | undefined;
    let failure: MemoryUsageStorageError | undefined;
    const finish = (input: Omit<MemoryUsageOutcome, "ticketId" | "finishedAt">): void => {
      if (failure !== undefined) throw failure;
      // Neither loss of the job lease nor cancellation can erase an already incurred request.
      try {
        const body = JSON.stringify(input);
        if (recorded !== undefined) {
          if (body !== recorded) throw new Error("后台用量结果重复且不一致");
          return;
        }
        const outcome = memoryUsageOutcomeSchema.parse({
          ...input,
          ticketId: start.ticketId,
          finishedAt: now(),
        });
        this.database()
          .prepare("INSERT INTO memory_usage_outcomes(ticket_id, record_json) VALUES (?, ?)")
          .run(start.ticketId, JSON.stringify(outcome));
        recorded = body;
      } catch (cause) {
        failure = new MemoryUsageStorageError("后台已发生用量结算未确认，保留原开始账目", {
          cause,
        });
        this.#failure = failure;
        throw failure;
      }
    };
    return Object.freeze<ModelBudgetTicket>({
      id: start.ticketId,
      settle: (input, output, raw) => {
        const tokens = projectUsageTokens(start.wire, raw);
        if (tokens.inputTokens !== input || tokens.outputTokens !== output) {
          finish({ state: "unknown", reason: "usage-incomplete", tokens });
          return;
        }
        finish({ state: "actual", tokens });
      },
      unknown: (reason, raw) =>
        finish({ state: "unknown", reason, tokens: projectUsageTokens(start.wire, raw) }),
    });
  }
}
