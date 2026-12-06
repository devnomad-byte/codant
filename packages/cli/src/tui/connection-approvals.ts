import type { CommandRuleNotice } from "@codant/api/command-rule-protocol";
import type { ApprovalClosedNotification } from "@codant/api/approval-notice-protocol";
import type { ApprovalRequest } from "./connection-types.js";

const APPROVAL_TYPING_IDLE_MS = 1000;

/** Original socket's approval FIFO, including delayed request enrichment. */
export class TuiApprovals {
  #lastKeystrokeAt = 0;
  #delayed: ApprovalRequest[] = [];
  #active: ApprovalRequest | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly ready: () => boolean,
    private readonly show: (request: ApprovalRequest) => void,
    private readonly retired: (notice: ApprovalClosedNotification) => void,
  ) {}

  noteKeystroke(): void {
    this.#lastKeystrokeAt = Date.now();
  }

  receive(request: ApprovalRequest): void {
    if (
      !this.ready() ||
      this.#active?.approvalId === request.approvalId ||
      this.#delayed.some((item) => item.approvalId === request.approvalId)
    )
      return;
    this.#delayed.push(request);
    this.#promote();
  }

  commandRule(notice: CommandRuleNotice): void {
    if (!this.ready()) return;
    if (this.#active?.approvalId === notice.approvalId) {
      this.#active = { ...this.#active, commandRule: notice };
      this.show(this.#active);
      return;
    }
    const index = this.#delayed.findIndex((item) => item.approvalId === notice.approvalId);
    const request = this.#delayed[index];
    if (request !== undefined) this.#delayed[index] = { ...request, commandRule: notice };
    // No independent notice cache: an unmatched/stale ID cannot create an approval.
  }

  complete(approvalId: string): void {
    this.#delayed = this.#delayed.filter((item) => item.approvalId !== approvalId);
    if (this.#active?.approvalId !== approvalId) return;
    this.#active = undefined;
    this.#promote();
  }

  closed(notice: ApprovalClosedNotification): void {
    if (!this.ready()) return;
    const active = this.#active?.approvalId === notice.approvalId;
    const delayed = this.#delayed.some((item) => item.approvalId === notice.approvalId);
    if (!active && !delayed) return;
    this.#delayed = this.#delayed.filter((item) => item.approvalId !== notice.approvalId);
    if (active) this.#active = undefined;
    // Retire the old hook's response token before presenting the next queued card.
    this.retired(notice);
    this.#promote();
  }

  reset(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#active = undefined;
    this.#delayed = [];
  }

  #promote(): void {
    if (!this.ready() || this.#active) return;
    if (this.#delayed.length === 0) {
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    const remaining = APPROVAL_TYPING_IDLE_MS - (Date.now() - this.#lastKeystrokeAt);
    if (remaining > 0) {
      this.#timer ??= setTimeout(() => {
        this.#timer = undefined;
        this.#promote();
      }, remaining + 100);
      return;
    }
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#active = this.#delayed.shift();
    if (this.#active !== undefined) this.show(this.#active);
  }
}
