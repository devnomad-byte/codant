import { createSessionQueueClient } from "@codant/api/session-queue-client";
import type { SessionQueueClientConnection } from "@codant/api/session-queue-client";
import { createSessionQueueBodyClient } from "@codant/api/session-queue-body-client";

export type QueueChange = NonNullable<
  ReturnType<ReturnType<typeof createSessionQueueClient>["changed"]>
>;

/** One pair per real socket; all late calls retain that socket's original current check. */
export function createTuiInputQueue(
  connection: SessionQueueClientConnection,
  changed: (value: QueueChange) => void,
  invalid: (error: unknown) => void,
) {
  const client = createSessionQueueClient(connection);
  const body = createSessionQueueBodyClient(client);
  return Object.freeze({
    client,
    body,
    receive(value: unknown): void {
      try {
        const event = client.changed(value);
        if (event !== undefined) changed(event);
      } catch (error) {
        invalid(error);
      }
    },
  });
}
export type TuiInputQueue = ReturnType<typeof createTuiInputQueue>;
