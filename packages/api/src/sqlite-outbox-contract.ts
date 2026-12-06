import type { QueuedInputBody } from "./session-queue-protocol.js";
import type {
  ClientOutboxAttempt,
  ClientOutboxEnvelope,
  ClientOutboxReceipt,
  ClientOutboxTarget,
} from "./client-outbox-schema.js";

export interface SqliteOutboxSummary {
  readonly operationId: string;
  readonly sessionId: string;
  readonly instanceId: string;
  readonly inputId: string;
  readonly submissionId: string;
  readonly revision: number;
  readonly mode: ClientOutboxEnvelope["mode"];
  readonly target?: ClientOutboxEnvelope["target"];
  readonly preview: string;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly recordedPhase: "saved" | "attempted" | "refused";
  readonly status: "unknown" | "refused";
}
export interface SqliteOutboxRecovery {
  readonly status: "unknown" | "refused";
  readonly recordedPhase: "saved" | "attempted" | "refused";
  readonly envelope: ClientOutboxEnvelope;
  readonly attempt?: ClientOutboxAttempt;
  readonly refusal?: "not_sent" | "rejected";
}

export type SqliteOutboxCommand =
  | { readonly kind: "save"; readonly envelope: ClientOutboxEnvelope }
  | {
      readonly kind: "attempt";
      readonly operationId: string;
      readonly target: ClientOutboxTarget;
      readonly body: QueuedInputBody;
    }
  | {
      readonly kind: "confirm";
      readonly operationId: string;
      readonly receipt: ClientOutboxReceipt;
    }
  | {
      readonly kind: "confirm-exact";
      readonly operationId: string;
      readonly receipt: ClientOutboxReceipt;
      readonly fingerprint: string;
    }
  | { readonly kind: "not-sent"; readonly operationId: string }
  | { readonly kind: "discard-refused"; readonly operationId: string }
  | {
      readonly kind: "refuse";
      readonly operationId: string;
      readonly reason: "not_sent" | "rejected";
    }
  | {
      readonly kind: "refuse-exact";
      readonly operationId: string;
      readonly reason: "not_sent" | "rejected";
      readonly fingerprint: string;
    }
  | { readonly kind: "list"; readonly sessionId?: string }
  | { readonly kind: "read"; readonly operationId: string }
  | { readonly kind: "close" };

export type SqliteOutboxErrorKind = "capacity" | "conflict" | "invalid" | "storage" | "unknown";
export class SqliteOutboxError extends Error {
  constructor(
    readonly kind: SqliteOutboxErrorKind,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SqliteOutboxError";
  }
}

/** This failure occurs before any outbox path or submission has been opened. */
export class SqliteOutboxRuntimeError extends SqliteOutboxError {
  constructor(
    readonly reason: "outdated" | "unverified",
    cause?: unknown,
  ) {
    super(
      "storage",
      reason === "outdated"
        ? "本地 SQLite 版本过旧，保稿需要 3.53.4 或更新。请升级 Node.js 至 22.23.4+ 或 24.20.0+，或更新 Codant 安装包后重启。"
        : "本地 SQLite 安全检查未确认，未打开保稿库；请更新 Codant 安装包或 Node.js 后重启。",
      cause,
    );
    this.name = "SqliteOutboxRuntimeError";
  }
}
