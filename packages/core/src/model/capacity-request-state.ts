import type {
  CapacityAttempt,
  CapacityRequestOptions,
  ModelCapacityContext,
} from "./capacity-owner.js";
import type {
  CapacityBinding,
  CapacityGroupLease,
  CapacityGroupReference,
} from "./capacity-registry.js";
import type { CapacityDemand, CapacityTokens, CapacityWindowTicket } from "./capacity-window.js";
import type { CapacityFeedbackTicket } from "./capacity-adaptive.js";
import type { CapacityProbePermit } from "./capacity-probe.js";
import type { ModelFailure } from "./types.js";
import type { ModelAttemptAccounting } from "./attempt-accounting.js";

export interface RequestState {
  readonly probe: CapacityProbePermit | undefined;
  readonly id: string;
  readonly binding: CapacityBinding;
  readonly demand: CapacityDemand;
  readonly context: ModelCapacityContext;
  readonly principal: string;
  deadline: number;
  readonly hardDeadline: number;
  priorityRemaining: number;
  priorityBypasses: number;
  prioritySince: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly accounting: ModelAttemptAccounting | undefined;
  busy: boolean;
}
export function createCapacityRequestState(
  id: string,
  probe: CapacityProbePermit | undefined,
  binding: CapacityBinding,
  demand: CapacityDemand,
  options: CapacityRequestOptions,
  now: number,
  maxWaitMs: number,
): RequestState {
  return {
    id,
    probe,
    binding,
    demand,
    context: Object.freeze({
      purpose: options.purpose,
      ...(options.rootTaskId === undefined ? {} : { rootTaskId: options.rootTaskId }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    }),
    principal:
      options.rootTaskId !== undefined
        ? `root:${options.rootTaskId}`
        : options.sessionId !== undefined
          ? `session:${options.sessionId}`
          : `purpose:${options.purpose}`,
    deadline: Math.min(options.deadline ?? Infinity, now + maxWaitMs),
    hardDeadline: options.deadline ?? Infinity,
    priorityRemaining: Math.min(maxWaitMs, 60_000),
    priorityBypasses: 8,
    prioritySince: undefined,
    signal: options.signal,
    accounting: options.accounting,
    busy: false,
  };
}
export interface CapacityEntry {
  readonly request: RequestState;
  readonly lease: CapacityGroupLease;
  readonly groups: readonly CapacityGroupReference[];
  readonly attempt: CapacityAttempt;
  readonly controller: AbortController;
  readonly resolve: (attempt: CapacityAttempt) => void;
  readonly reject: (error: ModelFailure) => void;
  readonly tickets: {
    readonly group: CapacityGroupReference;
    readonly ticket: CapacityWindowTicket;
    readonly feedback: CapacityFeedbackTicket;
  }[];
  physicalOwner: object | undefined;
  detach: () => void;
  phase: "waiting" | "held" | "sent" | "done";
  closing: boolean;
}
export function validateCapacityTokens(value: CapacityTokens): void {
  if (
    !Number.isSafeInteger(value.input) ||
    value.input < 0 ||
    !Number.isSafeInteger(value.output) ||
    value.output < 0
  )
    throw new RangeError("容量token用量须为非负安全整数");
}
