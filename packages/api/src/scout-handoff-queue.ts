import { filesystemPathKey } from "@codant/core/platform";
import type { HuntExecutionRoot } from "@codant/core/ant";

type HandoffQueue = {
  root: HuntExecutionRoot;
  tail: Promise<void>;
  blocked?: { error: Error; assertSettled: () => void };
};

/** One integration at a time per actual parent tree, while child execution remains independent. */
export class ScoutHandoffQueue {
  readonly #queues = new Map<string, HandoffQueue>();

  async acquire(input: {
    root: HuntExecutionRoot;
    signal: AbortSignal;
    assertCurrent: () => void;
    assertSettled: () => void;
  }): Promise<() => void> {
    const { root, signal, assertCurrent, assertSettled } = input;
    signal.throwIfAborted();
    assertCurrent();
    const key = filesystemPathKey(root.executionRoot);
    let existing = this.#queues.get(key);
    if (existing?.blocked !== undefined) {
      try {
        existing.blocked.assertSettled();
      } catch {
        throw existing.blocked.error;
      }
      // Pending entries of the retired queue still observe its original failure.
      this.#queues.delete(key);
      existing = undefined;
    }
    if (existing !== undefined && existing.root !== root)
      throw new Error("原父执行根已占用交接队列，未接受另一现场身份");
    const queue = existing ?? { root, tail: Promise.resolve() };
    const previous = queue.tail;
    let resolveSlot!: () => void;
    const slot = new Promise<void>((resolve) => {
      resolveSlot = resolve;
    });
    const tail = previous.then(() => slot);
    queue.tail = tail;
    this.#queues.set(key, queue);

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      resolveSlot();
      void tail.then(() => {
        if (queue.tail === tail && queue.blocked === undefined) this.#queues.delete(key);
      });
    };
    try {
      if (existing !== undefined) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void previous.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        });
      }
      signal.throwIfAborted();
      assertCurrent();
      if (queue.blocked !== undefined) throw queue.blocked.error;
    } catch (error) {
      release();
      throw error;
    }
    return () => {
      if (released) return;
      try {
        assertSettled();
      } catch (cause) {
        queue.blocked = {
          error: new Error("原父交接的工件、写入或检查关闭未确认，后续成果保留", { cause }),
          assertSettled,
        };
      } finally {
        release();
      }
    };
  }
}
