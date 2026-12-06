import type { ModelBudgetScope } from "../model/token-budget.js";
import type { CompactionAttempt } from "./compaction-attempt-schema.js";

/** Observe original reserve returns only; reservation, settlement and admission remain with the same owner. */
export class CompactionBudgetObservation {
  readonly scope: ModelBudgetScope | undefined;
  #tickets: string[] = [];
  #complete = true;
  constructor(original?: ModelBudgetScope) {
    this.scope =
      original === undefined
        ? undefined
        : Object.freeze({
            rootId: original.rootId,
            taskId: original.taskId,
            purpose: original.purpose,
            reserve: (bound, request) => {
              const ticket = original.reserve(bound, request);
              if (this.#tickets.length < 64) this.#tickets.push(ticket.id);
              else this.#complete = false;
              return ticket;
            },
            reserveSearch: (bound) => original.reserveSearch(bound),
          } satisfies ModelBudgetScope);
  }
  begin(): void {
    this.#tickets = [];
    this.#complete = true;
  }
  source(): CompactionAttempt["requests"] {
    const scope = this.scope;
    return scope === undefined
      ? undefined
      : {
          source: "root-token-budget",
          version: 1,
          rootTaskId: scope.rootId,
          taskId: scope.taskId,
          ticketIds: [...this.#tickets],
          complete: this.#complete,
        };
  }
}
