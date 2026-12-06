import { z } from "zod";

import { WIRES } from "./types.js";
import { numericUsage } from "./budget-usage.js";

const OPAQUE_RESERVATION = 16_384;
const source = "root-token-budget";
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const identity = z.string().min(1).max(1024);
const purpose = z.enum(["task", "message", "compact", "review", "kimi"]);
type BudgetPurpose = z.infer<typeof purpose>;
const unknownReason = z.enum([
  "transport-failed",
  "http-failed",
  "response-incomplete",
  "usage-incomplete",
  "cancelled",
  "recovered-unconfirmed",
  "kimi-token-unknown",
  "stream-abandoned",
]);
type UnknownReason = z.infer<typeof unknownReason>;

const usage = z.custom<Record<string, unknown>>((value) => numericUsage(value));
const base = {
  source: z.literal(source),
  version: z.literal(1),
  rootId: identity,
  taskId: identity,
};
const init = z.strictObject({
  ...base,
  kind: z.literal("init"),
  limit: amount.min(1).max(1_000_000_000),
  coverage: z.enum(["from-init", "legacy-unmeasured"]),
  effectiveAt: amount,
});
const reservation = z.strictObject({
  ...base,
  kind: z.literal("reserve"),
  ticketId: z.uuid(),
  purpose,
  provider: identity,
  model: identity,
  wire: z.enum(WIRES),
  request: z.enum(["model", "kimi-search"]),
  inputEstimate: amount,
  reservedInput: amount,
  reservedOutput: amount,
  opaqueReserved: amount,
  policy: z.enum(["local-2x-plus-1024", "kimi-opaque-16384"]),
});
const settled = z.strictObject({
  ...base,
  kind: z.literal("settle"),
  ticketId: z.uuid(),
  inputTokens: amount,
  outputTokens: amount,
  rawUsage: usage,
});
const unknown = z.strictObject({
  ...base,
  kind: z.literal("unknown"),
  ticketId: z.uuid(),
  reason: unknownReason,
  rawUsage: usage.optional(),
});
const factSchema = z.discriminatedUnion("kind", [init, reservation, settled, unknown]);
type Fact = z.infer<typeof factSchema>;
type Reservation = z.infer<typeof reservation>;
type Settlement = z.infer<typeof settled>;
interface TicketState {
  readonly reservation: Reservation;
  outcome?: Settlement | z.infer<typeof unknown>;
}
interface Pool {
  readonly init: z.infer<typeof init>;
  readonly tickets: Map<string, TicketState>;
  overrun: boolean;
}

export interface ModelBudgetSnapshot {
  readonly rootId: string;
  readonly limit: number;
  readonly coverage: "from-init" | "legacy-unmeasured";
  readonly effectiveAt: number;
  readonly confirmedTokens: number;
  readonly activeReserved: number;
  readonly unknownReserved: number;
  readonly availableTokens: number;
  readonly admissionClosed: boolean;
}
export {
  source as MODEL_BUDGET_SOURCE,
  OPAQUE_RESERVATION,
  amount as budgetAmountSchema,
  purpose as budgetPurposeSchema,
  init as budgetInitSchema,
  reservation as budgetReservationSchema,
  settled as budgetSettlementSchema,
  unknown as budgetUnknownSchema,
  factSchema as budgetFactSchema,
};
export type {
  BudgetPurpose,
  UnknownReason as BudgetUnknownReason,
  Fact as BudgetFact,
  Reservation as BudgetReservation,
  Settlement as BudgetSettlement,
  Pool as BudgetPool,
};
