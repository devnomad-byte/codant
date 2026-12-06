import { expect, it, vi } from "vitest";

import type { PlanIdentityWire, SessionEventWire } from "@codant/api/protocol";
import type { SessionPlanResponse } from "@codant/api/session-plan-protocol";
import { applyTuiEvent, appendMessage } from "../../src/tui/messages.js";
import { PlanProjection } from "../../src/tui/plan-projection.js";
import type { Message } from "../../src/tui/view.js";

// Real projection and message reducer; all queries and displayed output stay in memory.
const sessionId = "session-plan-fixture";
const noticeKey = JSON.stringify(["session", sessionId, "notice"]);
const fingerprint = "a".repeat(64);
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const identity: PlanIdentityWire = {
  schemaVersion: 1,
  revision: 1,
  taskId: "task-fixture",
  rootTaskId: "task-fixture",
  attempt: 0,
  agentId: "worker-fixture",
  generation: 1,
  sourceRecord: {
    recordId: "00000000-0000-4000-8000-000000000001",
    toolCallId: "plan-call",
  },
};
const base = {
  status: "found" as const,
  sessionId,
  source: "task-store-journal" as const,
  version: 1 as const,
  throughSeq: 1,
  fingerprint,
  rawBytes: 10,
};
const unavailable: SessionPlanResponse = {
  ...base,
  state: "unavailable",
  reason: "原来源尚未确认",
};
const none: SessionPlanResponse = { ...base, state: "none" };
const notFound: SessionPlanResponse = {
  status: "not-found",
  sessionId,
  throughSeq: 1,
  fingerprint,
};
const pending: SessionPlanResponse = {
  ...base,
  state: "pending",
  pending: {
    identity,
    source: "unconfirmed-raw-tool-result",
    reason: "原工具结果尚未确认",
  },
};

function confirmedPage(second: boolean): SessionPlanResponse {
  return {
    ...base,
    state: "confirmed",
    taskId: identity.taskId,
    rootTaskId: identity.rootTaskId,
    confirmed: {
      identity,
      factSHA256: "b".repeat(64),
      relation: "historical",
      event: { turnId: "turn-1", seq: 1, at: 1 },
      data: [{ step: second ? "second step" : "first step", status: "pending" }],
      offset: second ? 1 : 0,
      endOffset: second ? 2 : 1,
      totalSteps: 2,
      explanation: {
        text: second ? "b" : "a",
        offset: second ? 1 : 0,
        endOffset: second ? 2 : 1,
        totalLength: 2,
        complete: second,
      },
      redacted: false,
      ...(second ? {} : { nextCursor: "next-page" }),
    },
  };
}
const notification: SessionEventWire = {
  sessionId,
  turnId: "turn-1",
  seq: 1,
  at: 1,
  type: "plan/updated",
  antId: identity.agentId,
  planIdentity: identity,
  plan: [{ step: "live step", status: "pending" }],
};

function fixture() {
  let messages: Message[] = appendMessage([], "question", "user");
  messages = appendMessage(messages, "answer", "assistant");
  messages = applyTuiEvent(messages, {
    kind: "plan-update",
    key: "other-owner",
    text: "existing unrelated plan",
  });
  const original = [...messages];
  const read = vi.fn<(cursor?: string) => Promise<SessionPlanResponse>>();
  const clearNotice = vi.fn((key: string) => {
    messages = applyTuiEvent(messages, { kind: "plan-clear", key });
  });
  const projection = new PlanProjection(
    { kind: "session", id: sessionId },
    { current: () => true, read },
    (value) => {
      messages = applyTuiEvent(messages, {
        kind: "plan-update",
        key: value.key,
        text: value.text,
      });
    },
    clearNotice,
  );
  return { projection, read, clearNotice, original, messages: () => messages };
}

async function showUnavailable(f: ReturnType<typeof fixture>): Promise<void> {
  f.read.mockResolvedValueOnce(unavailable);
  await f.projection.restore();
  expect(f.messages().find((message) => message.planKey === noticeKey)?.text).toContain(
    "计划来源尚未确认",
  );
}

it("removes only the temporary notice after a verified none result", async () => {
  const f = fixture();
  await showUnavailable(f);
  f.read.mockResolvedValueOnce(none);
  await f.projection.restore();
  expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey);
  expect(f.messages()).toEqual(f.original);
});

it("clears the same session's old notice after a new projection is attached", async () => {
  const f = fixture();
  await showUnavailable(f);
  f.projection.dispose();
  const publish = vi.fn();
  const attached = new PlanProjection(
    { kind: "session", id: sessionId },
    { current: () => true, read: f.read },
    publish,
    f.clearNotice,
  );
  f.read.mockResolvedValueOnce(none);
  await attached.restore();
  expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey);
  expect(publish).not.toHaveBeenCalled();
  expect(f.messages()).toEqual(f.original);
  attached.dispose();
});

it("keeps a temporary notice for unavailable, missing and unconfirmed results", async () => {
  const f = fixture();
  await showUnavailable(f);
  for (const result of [unavailable, notFound, pending]) {
    f.read.mockResolvedValueOnce(result);
    await f.projection.restore();
    expect(f.messages().some((message) => message.planKey === noticeKey)).toBe(true);
  }
  expect(f.clearNotice).not.toHaveBeenCalled();
  expect(f.messages().find((message) => message.planKey === "other-owner")?.text).toBe(
    "existing unrelated plan",
  );
});

it("does not erase an existing confirmed plan when a later query returns none", async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce(confirmedPage(false)).mockResolvedValueOnce(confirmedPage(true));
  await f.projection.restore();
  expect(f.messages().some((message) => message.text.includes("first step"))).toBe(true);
  f.clearNotice.mockClear();
  f.read.mockResolvedValueOnce(none);
  await f.projection.restore();
  expect(f.clearNotice).not.toHaveBeenCalled();
  expect(f.messages().some((message) => message.text.includes("first step"))).toBe(true);
  expect(f.messages().some((message) => message.text.includes("second step"))).toBe(true);
});

it("ignores an invalidated automatic query and an older query that finishes late", async () => {
  const f = fixture();
  await showUnavailable(f);
  const invalidated = deferred<SessionPlanResponse>();
  f.read.mockReturnValueOnce(invalidated.promise);
  const first = f.projection.restore();
  f.projection.invalidateAutomatic();
  invalidated.resolve(none);
  await first;
  expect(f.clearNotice).not.toHaveBeenCalled();

  const delayed = deferred<SessionPlanResponse>();
  f.read.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(unavailable);
  const old = f.projection.restore();
  await f.projection.restore();
  delayed.resolve(none);
  await old;
  expect(f.clearNotice).not.toHaveBeenCalled();
  expect(f.messages().some((message) => message.planKey === noticeKey)).toBe(true);
});

it("rechecks automatic-query eligibility when a new turn starts and finishes during the read", async () => {
  const f = fixture();
  await showUnavailable(f);
  let busy = false;
  let epoch = 0;
  const captured = epoch;
  const eligible = (): boolean => !busy && epoch === captured;
  const delayed = deferred<SessionPlanResponse>();
  f.read.mockReturnValueOnce(delayed.promise);
  const old = f.projection.restore(eligible);
  busy = true;
  epoch += 1;
  expect(eligible()).toBe(false);
  busy = false;
  expect(eligible()).toBe(false);
  delayed.resolve(none);
  await old;
  expect(f.clearNotice).not.toHaveBeenCalled();
  expect(f.messages().some((message) => message.planKey === noticeKey)).toBe(true);

  const nextEpoch = epoch;
  f.read.mockResolvedValueOnce(none);
  await f.projection.restore(() => !busy && epoch === nextEpoch);
  expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey);
  expect(f.messages()).toEqual(f.original);
});

it("clears a notice only after the entire confirmed plan is available", async () => {
  const f = fixture();
  await showUnavailable(f);
  const requested = deferred<undefined>();
  const finalPage = deferred<SessionPlanResponse>();
  f.read.mockResolvedValueOnce(confirmedPage(false)).mockImplementationOnce(async (cursor) => {
    expect(cursor).toBe("next-page");
    requested.resolve(undefined);
    return finalPage.promise;
  });
  const restoring = f.projection.restore();
  void restoring.then(
    () => requested.reject(new Error("plan query ended before requesting its final page")),
    requested.reject,
  );
  try {
    await requested.promise;
    expect(f.clearNotice).not.toHaveBeenCalled();
    expect(f.messages().some((message) => message.planKey === noticeKey)).toBe(true);
  } finally {
    finalPage.resolve(confirmedPage(true));
    await restoring;
  }
  expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey);
  expect(f.messages().some((message) => message.planKey === noticeKey)).toBe(false);
  const plan = f.messages().find((message) => message.text.includes("first step"));
  expect(plan?.text).toContain("second step");
  expect(plan?.text).toContain("已确认");
  expect(f.messages().find((message) => message.planKey === "other-owner")?.text).toBe(
    "existing unrelated plan",
  );
});

it("does not turn an observed live plan into none during a running task", async () => {
  const f = fixture();
  await showUnavailable(f);
  const response = deferred<SessionPlanResponse>();
  f.read.mockReturnValueOnce(response.promise);
  f.projection.receive(notification);
  expect(f.messages().some((message) => message.text.includes("待确认的实时通知"))).toBe(true);
  response.resolve(none);
  await response.promise;
  await Promise.resolve();
  expect(f.clearNotice).not.toHaveBeenCalled();
  expect(f.messages().some((message) => message.text.includes("live step"))).toBe(true);
});

it("does not invalidate the immediate confirmation of a real plan notification", async () => {
  const f = fixture();
  await showUnavailable(f);
  const firstPage = deferred<SessionPlanResponse>();
  f.read.mockReturnValueOnce(firstPage.promise).mockResolvedValueOnce(confirmedPage(true));
  f.projection.receive(notification);
  f.projection.invalidateAutomatic();
  firstPage.resolve(confirmedPage(false));
  await firstPage.promise;
  await vi.waitFor(() => expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey));
  expect(f.messages().some((message) => message.text.includes("second step"))).toBe(true);
});

it("waits for live plan confirmation before an eligible automatic refresh", async () => {
  for (const remainsEligible of [true, false]) {
    const f = fixture();
    await showUnavailable(f);
    const firstPage = deferred<SessionPlanResponse>();
    f.read
      .mockReturnValueOnce(firstPage.promise)
      .mockResolvedValueOnce(confirmedPage(true))
      .mockResolvedValueOnce(none);
    f.projection.receive(notification);
    let eligible = true;
    const automatic = f.projection.restoreAutomatically(() => eligible);
    try {
      await Promise.resolve();
      // One earlier unavailable query and the in-flight live lookup; no automatic read yet.
      expect(f.read).toHaveBeenCalledTimes(2);
      expect(f.clearNotice).not.toHaveBeenCalled();
      eligible = remainsEligible;
    } finally {
      firstPage.resolve(confirmedPage(false));
      await automatic;
    }
    expect(f.messages().some((message) => message.text.includes("first step"))).toBe(true);
    expect(f.messages().some((message) => message.text.includes("second step"))).toBe(true);
    expect(f.clearNotice).toHaveBeenCalledExactlyOnceWith(noticeKey);
    expect(f.read).toHaveBeenCalledTimes(remainsEligible ? 4 : 3);
  }
});
