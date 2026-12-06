import {
  attemptFor,
  outboxOriginalFingerprint,
  verifyOutboxReceipt,
} from "@codant/api/sqlite-outbox";
import type {
  ClientOutboxEnvelope,
  SqliteOutboxRecovery,
  SqliteOutboxSummary,
} from "@codant/api/sqlite-outbox";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { QueueOutbox } from "../../src/tui/queue-outbox.js";

/** Explicit test storage: only RAM records. No worker, filesystem, model, native IO or cleanup. */
export class RamOutbox implements QueueOutbox {
  readonly events: string[] = [];
  constructor(readonly rows = new Map<string, SqliteOutboxRecovery>()) {}
  create(envelope: ClientOutboxEnvelope): ReturnType<QueueOutbox["create"]> {
    this.events.push("save:" + envelope.operationId);
    const row: SqliteOutboxRecovery = {
      envelope: structuredClone(envelope),
      status: "unknown",
      recordedPhase: "saved",
    };
    this.rows.set(envelope.operationId, row);
    const refused = async (error: unknown, fingerprint?: string) => {
      const current = this.rows.get(envelope.operationId);
      if (
        !(error instanceof SessionQueueClientError) ||
        error.kind === "unknown" ||
        current?.recordedPhase !== "attempted" ||
        error.identity.operationId !== envelope.operationId ||
        error.identity.inputId !== envelope.inputId ||
        error.identity.sessionId !== envelope.sessionId ||
        (fingerprint !== undefined && outboxOriginalFingerprint(current) !== fingerprint)
      )
        throw new Error("RAM refusal lacks original evidence");
      this.rows.set(envelope.operationId, {
        ...current,
        recordedPhase: "refused",
        status: "refused",
        refusal: error.kind,
      });
    };
    return {
      ready: Promise.resolve(),
      attempted: async (target, body) => {
        this.events.push("attempt:" + envelope.operationId);
        this.rows.set(envelope.operationId, {
          ...row,
          recordedPhase: "attempted",
          attempt: attemptFor(envelope, target, body),
        });
      },
      confirmed: (receipt) => this.confirm(envelope.operationId, receipt),
      notSent: async () => {
        const current = this.rows.get(envelope.operationId);
        if (current?.recordedPhase !== "saved") throw new Error("RAM original save phase changed");
        this.rows.set(envelope.operationId, {
          ...current,
          recordedPhase: "refused",
          status: "refused",
          refusal: "not_sent",
        });
      },
      refused: (error) => refused(error),
      refusedExact: (error, fingerprint) => refused(error, fingerprint),
    };
  }
  async list(sessionId?: string): Promise<SqliteOutboxSummary[]> {
    return [...this.rows.values()]
      .filter((row) => sessionId === undefined || row.envelope.sessionId === sessionId)
      .map((row) => {
        const e = row.envelope;
        return {
          operationId: e.operationId,
          sessionId: e.sessionId,
          instanceId: e.instanceId,
          inputId: e.inputId,
          submissionId: e.submissionId,
          revision: e.revision,
          mode: e.mode,
          ...(e.target === undefined ? {} : { target: e.target }),
          preview: e.body.text.slice(0, 200),
          imageCount: e.body.images?.length ?? 0,
          fileCount: e.body.files?.length ?? 0,
          recordedPhase: row.recordedPhase,
          status: row.status,
        };
      });
  }
  async read(operationId: string): Promise<SqliteOutboxRecovery | null> {
    return structuredClone(this.rows.get(operationId) ?? null);
  }
  async confirm(
    operationId: string,
    receipt: Parameters<QueueOutbox["confirm"]>[1],
  ): Promise<void> {
    const row = this.rows.get(operationId);
    if (!row?.attempt) throw new Error("RAM original attempt missing");
    verifyOutboxReceipt(row.envelope, row.attempt, receipt);
    this.events.push("confirm:" + operationId);
    this.rows.delete(operationId);
  }
  async confirmExact(
    operationId: string,
    receipt: Parameters<QueueOutbox["confirmExact"]>[1],
    fingerprint: string,
  ): Promise<void> {
    const row = this.rows.get(operationId);
    if (!row || outboxOriginalFingerprint(row) !== fingerprint)
      throw new Error("RAM original row changed");
    await this.confirm(operationId, receipt);
  }
  async discardRefused(operationId: string): Promise<void> {
    if (this.rows.get(operationId)?.status !== "refused")
      throw new Error("RAM original not refused");
    this.rows.delete(operationId);
  }
  async close(): Promise<void> {
    this.events.push("close");
  }
}
