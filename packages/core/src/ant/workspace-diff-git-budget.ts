/** One original workspace-diff query shares native time/output across preflight and raw readers. */
export class WorkspaceDiffGitBudget {
  readonly #deadline = Date.now() + 10_000;
  #remaining = 4 * 1024 * 1024;

  get deadline(): number {
    return this.#deadline;
  }
  get remainingBytes(): number {
    return this.#remaining;
  }

  assertCurrent(): void {
    if (Date.now() >= this.#deadline) throw new GitReadBudgetError("timeout");
  }

  consume(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.#remaining)
      throw new GitReadBudgetError("overflow");
    this.#remaining -= bytes;
  }
}
/** The original shared budget supplies this category, never an upstream error message. */
export class GitReadBudgetError extends RangeError {
  constructor(readonly category: "timeout" | "overflow") {
    super(
      category === "timeout"
        ? "只读差异查询累计10秒Git预算已耗尽，未比较。"
        : "只读差异查询累计4MiB Git原始输出预算已耗尽，未截断。",
    );
  }
}
