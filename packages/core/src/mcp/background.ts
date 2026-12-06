/** Connection-owned callbacks/replies: real completion and original failures survive drain. */
export class McpConnectionBackground {
  readonly #active = new Set<Promise<void>>();
  readonly #failures: unknown[] = [];
  constructor(readonly failed: (error: unknown) => void) {}
  run(work: () => void | Promise<void>): Promise<void> {
    if (this.#active.size >= 128) {
      const error = new Error("MCP background ownership exceeds limit");
      this.#remember(error);
      this.failed(error);
      const rejected = Promise.reject<void>(error);
      void rejected.catch(() => undefined);
      return rejected;
    }
    let operation: Promise<void>;
    try {
      operation = Promise.resolve(work());
    } catch (error) {
      operation = Promise.reject(error);
    }
    this.#active.add(operation);
    void operation.then(
      () => {
        this.#active.delete(operation);
      },
      (error: unknown) => {
        this.#active.delete(operation);
        this.#remember(error);
        this.failed(error);
      },
    );
    return operation;
  }
  #remember(error: unknown): void {
    if (this.#failures.length < 256) this.#failures.push(error);
  }
  async drain(transportDrain: () => Promise<void>): Promise<void> {
    const failures: unknown[] = [];
    try {
      await transportDrain();
    } catch (error) {
      failures.push(error);
    }
    // A failed physical drain must report promptly; original unsettled work stays owned.
    if (failures.length === 0)
      while (this.#active.size > 0) await Promise.allSettled([...this.#active]);
    failures.push(...this.#failures);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "MCP connection background or transport drain failed", {
        cause: failures[0],
      });
  }
}
