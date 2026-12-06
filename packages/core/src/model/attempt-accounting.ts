import type { ModelBudgetTicket } from "./token-budget.js";
import type { WireType } from "./types.js";

/** Host-only durable accounting. It is never serialized into BoundModel or a wire body. */
export interface ModelAttemptAccounting {
  readonly source: Readonly<{
    jobId: string;
    runId: string;
    requestId: string;
    phase: "extract" | "consolidate";
  }>;
  /** Original memory-owner shutdown, never a provider or model-controlled signal. */
  readonly shutdownSignal?: AbortSignal;
  begin(
    input: Readonly<{
      attempt: number;
      provider: string;
      model: string;
      wire: WireType;
      inputEstimate: number;
      outputLimit: number;
    }>,
  ): ModelBudgetTicket;
}
