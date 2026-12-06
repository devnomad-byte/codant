import type { DesktopTurnTools } from "../desktop/turn.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { BusStorageError } from "../bus/command-draft.js";

/** A failed close remains on the same Worker as its original sandbox/read resource owners. */
export class WorkerDesktopResources {
  #current: DesktopTurnTools | undefined;
  get current(): DesktopTurnTools | undefined {
    return this.#current;
  }
  bind(tools: DesktopTurnTools | undefined): void {
    this.assertSettled();
    this.#current = tools;
  }
  async run<T>(tools: DesktopTurnTools | undefined, operation: () => Promise<T>): Promise<T> {
    this.bind(tools);
    let failure: unknown;
    try {
      return await operation();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.finish();
      } catch (close) {
        if (failure === undefined) throw close;
        const combined = new AggregateError([failure, close], "原模型轮次与宿主资源收束均未确认", {
          cause: failure,
        });
        throw failure instanceof BusStorageError || close instanceof BusStorageError
          ? new BusStorageError(combined)
          : combined;
      }
    }
  }
  stop(sandbox?: SandboxManager): void {
    const errors: unknown[] = [];
    try {
      this.#current?.stop();
    } catch (error) {
      errors.push(error);
    }
    try {
      sandbox?.dispose();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, "原执行资源停止未确认");
  }
  async finish(): Promise<void> {
    const original = this.#current;
    if (original === undefined) return;
    await original.finish();
    original.assertSettled();
    if (this.#current === original) this.#current = undefined;
  }
  async drain(sandbox?: SandboxManager): Promise<void> {
    const results = await Promise.allSettled([this.#drainDesktop(), sandbox?.drain()]);
    const errors = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (errors.length) throw new AggregateError(errors, "原执行资源关闭未确认");
  }
  async #drainDesktop(): Promise<void> {
    const original = this.#current;
    if (original === undefined) return;
    await original.drain();
    original.assertSettled();
    if (this.#current === original) this.#current = undefined;
  }
  assertSettled(sandbox?: SandboxManager): void {
    this.#current?.assertSettled();
    sandbox?.assertSettled();
  }
}
