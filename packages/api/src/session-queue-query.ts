import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { MAX_FRAME_BYTES } from "./framing.js";
import { pageQueueContent } from "./session-queue-content.js";
import type { SessionQueueObservation } from "./session-queue-observation.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import { readSavedQueueItem, readSavedQueuePage } from "./session-queue-saved.js";
import {
  sessionInputGetParamsSchema,
  sessionInputGetResponseSchema,
  sessionInputListParamsSchema,
  sessionInputListResponseSchema,
  sessionInputSavedParamsSchema,
  sessionInputSavedResponseSchema,
} from "./session-queue-protocol.js";

type ContentQuery = Extract<z.infer<typeof sessionInputGetParamsSchema>, { view: "content" }>;

/** Small, explicitly authorized views of original durable input facts. Caller owns frame budget. */
export class SessionQueueQuery {
  constructor(
    private readonly runtime: SessionQueueRuntime,
    private readonly assertAccess: (sessionId: string) => void,
  ) {}

  list(
    params: unknown,
    envelope: (result: unknown) => unknown,
  ): z.infer<typeof sessionInputListResponseSchema> {
    const input = sessionInputListParamsSchema.parse(params);
    this.assertAccess(input.sessionId);
    let limit = input.limit;
    for (;;) {
      const page = this.runtime.admission.journal.list(input.sessionId, limit, input.cursor);
      const result = sessionInputListResponseSchema.parse(page);
      if (Buffer.byteLength(JSON.stringify(envelope(result)) + "\n") < MAX_FRAME_BYTES)
        return result;
      if (limit === 1) throw new Error("原输入元数据超过帧限制，原数据未改动。");
      limit = Math.max(1, Math.floor(limit / 2));
    }
  }

  get(params: unknown): z.infer<typeof sessionInputGetResponseSchema> {
    const input = sessionInputGetParamsSchema.parse(params);
    this.assertAccess(input.sessionId);
    const journal = this.runtime.admission.journal;
    if (input.view === "operation") {
      const receipt = journal.operation(input.sessionId, input.operationId);
      return sessionInputGetResponseSchema.parse({
        view: "operation",
        sessionId: input.sessionId,
        operationId: input.operationId,
        result: receipt === undefined ? { status: "unknown" } : { status: "recorded", receipt },
      });
    }
    if (input.view === "metadata") {
      const item = journal.metadata(input.sessionId, input.inputId, input.revision);
      if (item === undefined) throw new Error("未找到指定原输入修订；不能据此推断请求未受理。");
      return sessionInputGetResponseSchema.parse({
        view: "metadata",
        queueVersion: journal.version(input.sessionId),
        input: item,
      });
    }
    return sessionInputGetResponseSchema.parse(this.#content(input));
  }

  saved(
    params: unknown,
    observation: SessionQueueObservation,
    instanceId: string,
  ): z.infer<typeof sessionInputSavedResponseSchema> {
    const input = sessionInputSavedParamsSchema.parse(params);
    const { scopeSessionId, subscriptionId } = input;
    const scope = observation.savedScope(scopeSessionId, subscriptionId);
    const db = this.runtime.database.database;
    if (db.isTransaction) throw new Error("The saved queue is busy; try the same read again");
    const identity = { scopeSessionId, subscriptionId, instanceId };
    let result: unknown;
    if (input.view === "list") {
      const after = input.cursor === undefined ? 0 : scope.cursors.get(input.cursor);
      if (after === undefined)
        throw new Error("The saved queue page belongs to another observation");
      const page = readSavedQueuePage(db, scope.root, after);
      const entries = page.entries.map(
        ({
          sessionId,
          inputId,
          revision,
          delivery,
          taskOutcome,
          physicalState,
          adoption,
          preview,
          contentSha256,
          contentBytes,
        }) => ({
          sessionId,
          inputId,
          revision,
          delivery,
          taskOutcome,
          physicalState,
          adoption,
          preview,
          contentSha256,
          contentBytes,
        }),
      );
      let nextCursor: string | undefined;
      if (page.nextAfter !== undefined) {
        nextCursor = [...scope.cursors].find(([, position]) => position === page.nextAfter)?.[0];
        if (nextCursor === undefined) {
          if (scope.cursors.size >= 32) {
            const oldest = scope.cursors.keys().next().value;
            if (oldest !== undefined) scope.cursors.delete(oldest);
          }
          nextCursor = randomUUID();
          scope.cursors.set(nextCursor, page.nextAfter);
        }
      }
      result = { ...identity, view: "list", cursor: input.cursor, nextCursor, entries };
    } else {
      const entry = readSavedQueueItem(db, scope.root, input.sessionId, input.inputId);
      if (entry?.revision !== input.revision || entry.contentSha256 !== input.sha256)
        throw new Error("The original input's workspace or saved revision is unconfirmed");
      const page = this.#content(input);
      if (page.totalBytes !== entry.contentBytes)
        throw new Error("The original saved input length changed");
      result = { ...identity, ...page };
    }
    observation.savedScope(scopeSessionId, subscriptionId);
    return sessionInputSavedResponseSchema.parse(result);
  }

  #content(input: ContentQuery) {
    const page = pageQueueContent(
      this.runtime.database.database,
      input.sessionId,
      input.inputId,
      input.revision,
      input.sha256,
      input.offset,
      input.limit,
    );
    return {
      view: "content" as const,
      sessionId: input.sessionId,
      inputId: input.inputId,
      revision: input.revision,
      sha256: input.sha256,
      encoding: "base64" as const,
      offset: input.offset,
      totalBytes: page.totalBytes,
      ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
      data: page.data.toString("base64"),
    };
  }
}
