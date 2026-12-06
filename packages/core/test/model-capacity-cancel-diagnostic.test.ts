import { describe, expect, it } from "vitest";

import { modelCapacitySchema, resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { CapacityAttempt, CapacityClock } from "../src/model/capacity-owner.js";
import type { ModelRequestLogEvent } from "../src/model/request-log.js";
import type { ModelAttemptAccounting } from "../src/model/attempt-accounting.js";
import { ModelFailure } from "../src/model/types.js";

/** Actual admission/ledger; no persistent initialization, network, native IO or real timers. */
function fixture() {
  const scheduled = new Set<() => void>();
  let now = 0;
  const clock: CapacityClock = {
    now: () => now,
    schedule(callback, delayMs) {
      expect(delayMs).toBeGreaterThanOrEqual(0);
      expect(delayMs).toBeLessThanOrEqual(30_000);
      scheduled.add(callback);
      return () => scheduled.delete(callback);
    },
  };
  const events: ModelRequestLogEvent[] = [];
  const owner = new ModelCapacityOwner(clock, {
    runtimeId: "00000000-0000-4000-8000-000000000001",
    emit(event) {
      expect(events.length).toBeLessThan(64);
      events.push(event);
    },
  });
  const config = resolveCapacityConfig(
    modelCapacitySchema.parse({
      groups: {
        fixture: {
          scope: "account",
          max_concurrency: 1,
          source_kind: "user",
          source: "RAM fixture",
          observed_at: "2026-10-14",
        },
      },
    }),
    { fixture: { base_url: "https://fixture.invalid", capacity_groups: ["fixture"] } },
    { fixture: { provider: "fixture" } },
  );
  owner.apply(1, config);
  const binding = owner.bind({ kind: "model", name: "fixture" });
  const create = (signal?: AbortSignal, deadline?: number) =>
    owner.createRequest(binding, {
      purpose: "conversation",
      demand: { kind: "tokens", input: 1, output: 1 },
      ...(signal === undefined ? {} : { signal }),
      ...(deadline === undefined ? {} : { deadline }),
    });
  const request = (signal?: AbortSignal) => owner.acquire(create(signal));
  const memoryRequest = (signal: AbortSignal, accounting: ModelAttemptAccounting) =>
    owner.createRequest(binding, {
      purpose: "memory",
      demand: { kind: "tokens", input: 1, output: 1 },
      signal,
      accounting,
    });
  return {
    owner,
    events,
    create,
    request,
    memoryRequest,
    setNow(value: number) {
      now = value;
    },
    fireScheduled() {
      for (const callback of [...scheduled]) {
        scheduled.delete(callback);
        callback();
      }
    },
    async cleanup(original?: CapacityAttempt) {
      // This fixture's sent entity is a settled RAM object, never an external operation.
      if (original !== undefined) owner.finish(original);
      owner.close();
      await owner.drain();
      expect(scheduled.size).toBe(0);
      expect(owner.hasActiveWork).toBe(false);
      expect(owner.requestLog.failures).toBe(0);
    },
  };
}

describe("DDD34 original capacity cancellation diagnostics", () => {
  it("proves only the original shutdown-cancelled unsent accounting after its capacity is released", async () => {
    const f = fixture(),
      shutdown = new AbortController(),
      other = new AbortController();
    const accounting: ModelAttemptAccounting = {
      source: { jobId: "job", runId: "run", requestId: "request", phase: "extract" },
      shutdownSignal: shutdown.signal,
      begin: () => {
        throw new Error("no request may be sent");
      },
    };
    try {
      await f.request();
      const waiting = f.owner
        .acquire(f.memoryRequest(shutdown.signal, accounting))
        .catch((error: unknown) => error);
      expect(f.owner.snapshot().requests.some((item) => item.phase === "queued")).toBe(true);
      shutdown.abort(new Error("original shutdown"));
      await waiting;
      expect(f.owner.confirmsShutdownUnsent(accounting, shutdown.signal)).toBe(true);
      expect(f.owner.confirmsShutdownUnsent({ ...accounting }, shutdown.signal)).toBe(false);
      other.abort(shutdown.signal.reason);
      expect(f.owner.confirmsShutdownUnsent(accounting, other.signal)).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("never proves a request cancelled by another signal or already sent", async () => {
    const f = fixture(),
      shutdown = new AbortController(),
      other = new AbortController();
    const accounting: ModelAttemptAccounting = {
      source: { jobId: "job", runId: "run", requestId: "request", phase: "extract" },
      shutdownSignal: shutdown.signal,
      begin: () => {
        throw new Error("not used");
      },
    };
    let sent: CapacityAttempt | undefined;
    try {
      const cancelled = await f.owner.acquire(
        f.memoryRequest(AbortSignal.any([shutdown.signal, other.signal]), accounting),
      );
      other.abort(new Error("not shutdown"));
      expect(cancelled.signal.aborted).toBe(true);
      shutdown.abort(other.signal.reason);
      expect(f.owner.confirmsShutdownUnsent(accounting, shutdown.signal)).toBe(false);
      const second = new AbortController();
      const sentAccounting = { ...accounting, shutdownSignal: second.signal };
      sent = await f.owner.acquire(f.memoryRequest(second.signal, sentAccounting));
      expect(f.owner.markSent(sent, {})).toBe(true);
      second.abort(new Error("shutdown after send"));
      expect(f.owner.confirmsShutdownUnsent(sentAccounting, second.signal)).toBe(false);
    } finally {
      await f.cleanup(sent);
    }
  });
  it("reports local waiting without claiming a sent request or retaining a cancelled waiter", async () => {
    const f = fixture();
    try {
      await f.request(); // One unsent holder occupies this fixture's sole capacity slot.
      const controller = new AbortController();
      const waiting = f.request(controller.signal).catch((error: unknown) => error);
      expect(f.owner.snapshot().requests[0]?.phase).toBe("queued");
      controller.abort();
      const error: unknown = await waiting;
      expect(error).toBeInstanceOf(ModelFailure);
      expect(error).toMatchObject({
        code: "TIMEOUT",
        message:
          "模型请求在本地容量队列中中止，未发送请求；可运行 codant model capacity 查看等待原因",
      });
      expect(f.events.at(-1)).toMatchObject({
        phase: "cancelled",
        sent: false,
        resourcesClosed: true,
        outcome: "cancelled",
      });
      expect(f.events.at(-1)?.failureCode).toBeUndefined();
      expect(f.events.some((event) => event.phase === "sent")).toBe(false);
      expect(f.owner.snapshot().requests).toHaveLength(1);
      expect(f.owner.snapshot().groups[0]?.counts.queued).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it("reports held cancellation before sending and refunds the unsent reservation", async () => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const original = await f.request(controller.signal);
      expect(f.owner.snapshot().requests[0]?.phase).toBe("held");
      controller.abort();
      expect(original.signal.reason).toMatchObject({
        code: "TIMEOUT",
        message: "模型请求在发送前中止，未发送请求",
      });
      expect(f.events.at(-1)).toMatchObject({
        phase: "cancelled",
        sent: false,
        resourcesClosed: true,
      });
      expect(f.events.at(-1)?.failureCode).toBeUndefined();
      const snapshot = f.owner.snapshot();
      expect(snapshot.requests).toHaveLength(0);
      expect(snapshot.groups[0]?.window).toMatchObject({
        rpmUsed: "0",
        inputTokens: "0",
        outputTokens: "0",
      });
      expect(f.owner.hasActiveWork).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("preserves the sent diagnostic and original ownership until the RAM entity closes", async () => {
    const f = fixture();
    let original: CapacityAttempt | undefined;
    try {
      const controller = new AbortController();
      original = await f.request(controller.signal);
      expect(f.owner.markSent(original, {})).toBe(true);
      controller.abort();
      expect(original.signal.reason).toMatchObject({
        code: "TIMEOUT",
        message: "模型请求已中止",
      });
      expect(f.events.at(-1)).toMatchObject({
        phase: "cancelled",
        sent: true,
        resourcesClosed: false,
      });
      expect(f.events.at(-1)?.failureCode).toBeUndefined();
      expect(f.owner.snapshot().groups[0]?.counts.sent).toBe(1);
      let drained = false;
      const draining = f.owner.drain().then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      expect(f.owner.hasActiveWork).toBe(true);
      expect(f.owner.finish(original)).toBe(true); // Original RAM entity has now settled.
      await draining;
      expect(f.events.at(-1)).toMatchObject({
        phase: "finished",
        sent: true,
        resourcesClosed: true,
        outcome: "cancelled",
      });
      expect(f.owner.finish(original)).toBe(false);
    } finally {
      await f.cleanup(original);
    }
  });

  it("records a pre-aborted retry once without denying earlier physical sends", async () => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const request = f.create(controller.signal);
      const previous = await f.owner.acquire(request);
      expect(f.owner.markSent(previous, {})).toBe(true);
      expect(f.owner.finish(previous)).toBe(true);
      controller.abort(new Error("private cancellation text"));
      await expect(f.owner.acquire(request)).rejects.toMatchObject({ code: "TIMEOUT" });
      const cancelled = f.events.filter((event) => event.phase === "cancelled");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({
        outcome: "cancelled",
        sent: true,
        resourcesClosed: true,
      });
      expect(cancelled[0]?.failureCode).toBeUndefined();
      f.owner.requestLog.end(request, true);
      expect(f.events.filter((event) => event.phase === "cancelled")).toHaveLength(1);
      expect(JSON.stringify(f.events)).not.toContain("private cancellation text");
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    ["ordinary error", () => new Error("private cancellation text"), undefined],
    [
      "native timeout",
      () => new DOMException("private cancellation text", "TimeoutError"),
      "TIMEOUT",
    ],
    [
      "model timeout",
      () =>
        new ModelFailure("TIMEOUT", "private cancellation text", { status: 429, reason: "quota" }),
      "TIMEOUT",
    ],
    [
      "hostile proxy",
      () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error("private proxy");
            },
          },
        ),
      undefined,
    ],
  ])("projects %s safely without changing the synthetic signal", async (_name, reason, code) => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const attempt = await f.request(controller.signal);
      controller.abort(reason());
      expect(attempt.signal.reason).toMatchObject({
        code: "TIMEOUT",
        message: "模型请求在发送前中止，未发送请求",
      });
      const event = f.events.at(-1);
      expect(event).toMatchObject({ phase: "cancelled", outcome: "cancelled" });
      expect(event?.failureCode).toBe(code);
      expect(event?.status).toBeUndefined();
      expect(event?.failureReason).toBeUndefined();
      expect(JSON.stringify(f.events)).not.toContain("private");
    } finally {
      await f.cleanup();
    }
  });

  it("cannot let a throwing signal reason getter interfere with cancellation", async () => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const attempt = await f.request(controller.signal);
      Object.defineProperty(controller.signal, "reason", {
        get() {
          throw new Error("private getter");
        },
      });
      expect(() => controller.abort()).not.toThrow();
      expect(attempt.signal.reason).toMatchObject({ code: "TIMEOUT" });
      expect(f.events.at(-1)).toMatchObject({ phase: "cancelled", outcome: "cancelled" });
      expect(f.events.at(-1)?.failureCode).toBeUndefined();
      expect(JSON.stringify(f.events)).not.toContain("private");
    } finally {
      await f.cleanup();
    }
  });

  it.each(["throws", "returns false"])(
    "refunds the original hold when a real signal aborted getter %s",
    async (behavior) => {
      const f = fixture();
      const controller = new AbortController();
      const listeners: EventListener[] = [];
      const signal = controller.signal;
      // Hold the real owner's callback so the fixture can invoke it synchronously after abort.
      Object.defineProperty(signal, "addEventListener", {
        configurable: true,
        value(type: string, listener: EventListener) {
          if (type === "abort") listeners.push(listener);
        },
      });
      try {
        const attempt = await f.request(signal);
        Object.defineProperty(signal, "aborted", {
          configurable: true,
          get() {
            if (behavior === "throws") throw new Error("private aborted getter");
            return false;
          },
        });
        controller.abort();
        const listener = listeners[0];
        if (listener === undefined) throw new Error("Original abort listener is missing");
        expect(() => listener.call(signal, new Event("abort"))).not.toThrow();
        expect(attempt.signal.reason).toMatchObject({ code: "TIMEOUT" });
        expect(f.events.at(-1)).toMatchObject({ phase: "cancelled", outcome: "cancelled" });
        expect(f.events.at(-1)?.failureCode).toBeUndefined();
        expect(f.owner.snapshot().requests).toHaveLength(0);
        expect(f.owner.snapshot().groups[0]?.window).toMatchObject({ rpmUsed: "0" });
      } finally {
        Reflect.deleteProperty(signal, "aborted");
        await f.cleanup();
      }
    },
  );

  it("keeps actual capacity waiting deadlines and provider failures as their original facts", async () => {
    const f = fixture();
    let original: CapacityAttempt | undefined;
    try {
      original = await f.request();
      const waiting = f.owner.acquire(f.create(undefined, 1)).catch((error: unknown) => error);
      f.setNow(1);
      f.fireScheduled();
      await expect(waiting).resolves.toMatchObject({ code: "TIMEOUT" });
      expect(f.events.at(-1)).toMatchObject({ phase: "cancelled", failureCode: "TIMEOUT" });
      expect(f.owner.markSent(original, {})).toBe(true);
      f.owner.failure(
        original,
        new ModelFailure("RATE_LIMIT", "private provider", { status: 429, reason: "rate-limit" }),
        10,
      );
      expect(f.events.at(-1)).toMatchObject({
        phase: "failure",
        failureCode: "RATE_LIMIT",
        status: 429,
        failureReason: "rate-limit",
      });
      expect(JSON.stringify(f.events)).not.toContain("private provider");
    } finally {
      await f.cleanup(original);
    }
  });

  it("does not relabel an already sealed owner failure as caller cancellation", async () => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const request = f.create(controller.signal);
      f.setNow(-1);
      const foreground = f.owner.beginForeground();
      f.setNow(0);
      controller.abort();
      await expect(f.owner.acquire(request)).rejects.toMatchObject({ code: "INVALID" });
      expect(f.events.filter((event) => event.phase === "cancelled")).toHaveLength(0);
      foreground.release();
    } finally {
      await f.cleanup();
    }
  });
});
