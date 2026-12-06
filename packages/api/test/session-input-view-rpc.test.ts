import { expect, it, vi } from "vitest";

import { MAX_FRAME_BYTES } from "../src/framing.js";
import { SessionInputViews } from "../src/session-input-view.js";
import { SessionInputViewRequests } from "../src/session-input-view-rpc.js";
import {
  sessionInputViewChangedSchema,
  sessionInputViewReadResponseSchema,
  sessionInputViewSnapshotSchema,
} from "../src/session-input-view-protocol.js";

it("gates a selected session, holds the initial write barrier, and reads only its original text", () => {
  const owner = {},
    views = new SessionInputViews();
  const writes: { value: unknown; complete?: (error?: Error | null) => void }[] = [];
  const fail = vi.fn(),
    close = vi.fn();
  let selected = true;
  let unavailable = (): void => undefined;
  const requests = new SessionInputViewRequests({
    views,
    accepting: true,
    capture: (id) =>
      id === "s" && selected
        ? {
            owner,
            current: () => selected,
            watchUnavailable: (callback) => {
              unavailable = callback;
              return () => {
                unavailable = () => undefined;
              };
            },
          }
        : undefined,
    send: (value, complete) => {
      writes.push({ value, ...(complete ? { complete } : {}) });
      return true;
    },
    fail,
    close,
  });
  requests.handle("wrong", "session/inputViewObserve", { sessionId: "other" });
  expect(fail).toHaveBeenCalledWith("wrong", -32022, expect.any(String));
  requests.handle("observe", "session/inputViewObserve", { sessionId: "s" });
  const response = writes[0]?.value as { result: unknown };
  const snapshot = sessionInputViewSnapshotSchema.parse(response.result);
  const text = `私密正文${"\0".repeat(4096)}😀`;
  views.publish({
    sessionOwner: owner,
    sessionId: "s",
    taskId: "task",
    turnId: "turn",
    generation: 1,
    submissionId: "submission",
    imageCount: 1,
    fileCount: 0,
    text,
  });
  expect(writes).toHaveLength(1);
  writes[0]?.complete?.();
  expect(writes).toHaveLength(2);
  const notice = writes[1]?.value as { params: unknown };
  const change = sessionInputViewChangedSchema.parse(notice.params);
  expect(change.input?.imageCount).toBe(1);
  expect(JSON.stringify(notice)).not.toContain("私密正文");
  writes[1]?.complete?.();
  const input = change.input;
  if (input === undefined) throw new Error("missing input");
  const selector = {
    recordId: input.recordId,
    taskId: input.taskId,
    turnId: input.turnId,
    generation: input.generation,
    submissionId: input.submissionId,
    version: input.version,
  };
  requests.handle("read", "session/inputViewRead", {
    sessionId: "s",
    subscriptionId: snapshot.subscriptionId,
    epoch: change.epoch,
    input: selector,
    offset: 0,
    limit: 4096,
  });
  const pageEnvelope = writes.at(-1)?.value as { result: unknown };
  const page = sessionInputViewReadResponseSchema.parse(pageEnvelope.result);
  expect(page.text).toBe(text.slice(0, 4096));
  expect(Buffer.byteLength(JSON.stringify(pageEnvelope) + "\n", "utf8")).toBeLessThanOrEqual(
    MAX_FRAME_BYTES,
  );
  selected = false;
  requests.handle("stale", "session/inputViewRead", {
    sessionId: "s",
    subscriptionId: snapshot.subscriptionId,
    epoch: change.epoch,
    input: selector,
    offset: 0,
    limit: 5,
  });
  expect(fail).toHaveBeenCalledWith("stale", -32022, expect.any(String));
  unavailable();
  expect(close).toHaveBeenCalledOnce();
});

it("requires the original epoch and snapshot version for subsequent pages", () => {
  const owner = {},
    views = new SessionInputViews();
  for (let index = 0; index < 6; index++)
    views.publish({
      sessionOwner: owner,
      sessionId: "s",
      taskId: `task-${index}`,
      turnId: `turn-${index}`,
      generation: 1,
      imageCount: 0,
      fileCount: 0,
      text: `text-${index}`,
    });
  const writes: { value: unknown; complete?: (error?: Error | null) => void }[] = [];
  const fail = vi.fn();
  const requests = new SessionInputViewRequests({
    views,
    accepting: true,
    capture: () => ({ owner, current: () => true, watchUnavailable: () => () => undefined }),
    send: (value, complete) => {
      writes.push({ value, ...(complete ? { complete } : {}) });
      return true;
    },
    fail,
    close: vi.fn(),
  });
  requests.handle("observe", "session/inputViewObserve", { sessionId: "s" });
  const snapshot = sessionInputViewSnapshotSchema.parse(
    (writes[0]?.value as { result: unknown }).result,
  );
  expect(snapshot.inputs).toHaveLength(4);
  expect(snapshot.nextVersion).toBeDefined();
  writes[0]?.complete?.();
  views.publish({
    sessionOwner: owner,
    sessionId: "s",
    taskId: "new",
    turnId: "new-turn",
    generation: 1,
    imageCount: 0,
    fileCount: 0,
    text: "new",
  });
  requests.handle("stale-page", "session/inputViewList", {
    sessionId: "s",
    subscriptionId: snapshot.subscriptionId,
    epoch: snapshot.epoch,
    version: snapshot.version,
    after: snapshot.nextVersion,
  });
  expect(fail).toHaveBeenCalledWith("stale-page", -32022, expect.any(String));
  requests.handle("refresh", "session/inputViewList", {
    sessionId: "s",
    subscriptionId: snapshot.subscriptionId,
    after: 0,
  });
  const refreshed = sessionInputViewSnapshotSchema.parse(
    (writes.at(-1)?.value as { result: unknown }).result,
  );
  expect(refreshed.version).toBeGreaterThan(snapshot.version);
  requests.dispose();
});
