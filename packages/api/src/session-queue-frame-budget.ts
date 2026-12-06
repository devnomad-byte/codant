import { INPUT_QUEUE_WORKING_BYTES } from "./session-queue-protocol.js";

// One bounded request/page plus transient UTF-16, JSON and original socket-write copies.
const REQUEST_BYTES = 1024 * 1024;

/** Same daemon-wide working allowance for queue uploads, pages and response writes. Not RSS. */
export class SessionQueueFrameBudget {
  #reservedBytes = 0;

  get reservedBytes(): number {
    return this.#reservedBytes;
  }

  acquire(): () => void {
    if (this.#reservedBytes + REQUEST_BYTES > INPUT_QUEUE_WORKING_BYTES)
      throw new Error("输入传输繁忙，请保留原操作ID并稍后查询或重试。");
    this.#reservedBytes += REQUEST_BYTES;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#reservedBytes -= REQUEST_BYTES;
    };
  }
}
