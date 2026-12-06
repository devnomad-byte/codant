import { sessionQueueRejectedErrorSchema } from "./session-queue-protocol.js";
import type { SessionQueueRejection } from "./session-queue-protocol.js";
import { QueueOrderUnconfirmedError } from "./session-queue-journal.js";

/** Internal coordinator proof, minted only after its original decision and resources settle. */
export class QueueMutationRejectedError extends Error {
  readonly data: Readonly<SessionQueueRejection>;

  constructor(data: SessionQueueRejection, cause: unknown) {
    super(
      cause instanceof QueueOrderUnconfirmedError
        ? cause.message
        : "输入操作已明确拒绝且未记录，请保留原稿并刷新后明确发起新操作。",
      { cause },
    );
    this.data = Object.freeze(sessionQueueRejectedErrorSchema.parse(data));
  }
}
