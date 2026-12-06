/** Event pump (DDD08 §3.6): batch drain + frame rate limit + backlog detection. */
export class EventPump<T> {
  #queue: T[] = [];
  #timer: NodeJS.Timeout | undefined;
  #paused = false;
  #capacity: number;
  #intervalMs: number;
  #onBatch: (batch: T[]) => void;

  constructor(onBatch: (batch: T[]) => void, intervalMs = 32, capacity = 1024) {
    this.#onBatch = onBatch;
    this.#intervalMs = intervalMs;
    this.#capacity = capacity;
  }

  get backlog(): number {
    return this.#queue.length;
  }

  push(event: T): void {
    if (this.#queue.length >= this.#capacity) this.#queue.shift();
    this.#queue.push(event);
    this.#schedule();
  }

  #schedule(): void {
    if (!this.#paused && this.#queue.length > 0 && this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.flush();
      }, this.#intervalMs);
    }
  }

  flush(): void {
    if (this.#paused) return;
    const batch = this.#queue.splice(0);
    if (batch.length > 0) this.#onBatch(batch);
  }

  pause(): void {
    this.#paused = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  resume(): void {
    this.#paused = false;
    this.#schedule();
  }

  clear(): void {
    this.#queue = [];
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  destroy(): void {
    this.clear();
  }
}
