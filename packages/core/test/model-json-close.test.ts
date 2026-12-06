import type { ReadableStreamReadResult, UnderlyingSource } from "node:stream/web";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AnthropicMessagesAdapter } from "../src/model/anthropic.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { ChatCompletionsAdapter } from "../src/model/chat.js";
import { readJsonBody } from "../src/model/json-body.js";
import { OpenAIResponsesAdapter } from "../src/model/responses.js";
import type { BoundModel, WireType } from "../src/model/types.js";
import { ModelFailure } from "../src/model/types.js";

interface Resource {
  original: Promise<unknown>;
  role: string;
  status: "pending" | "fulfilled" | "rejected";
  reason?: unknown;
}
interface Fixture {
  body: ReadableStream<Uint8Array>;
  response: Response;
  caller: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  closed: Promise<void> | undefined;
  read: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  cancel: Promise<void> | undefined;
  outcome: Promise<unknown> | undefined;
  owner: ModelCapacityOwner | undefined;
  timers: Set<() => void>;
  resources: Resource[];
  retained: Map<string, object>;
  causes: unknown[];
  released: number;
  physical: ReturnType<typeof vi.fn<() => void>>;
  expectedUnknown: boolean;
}
const fixtures = new Set<Fixture>();
// Intentionally unconfirmed native response/reader/promises/cause/owner graphs remain strongly held.
const unknownGraphs = new Set<Fixture>();
let unexpected: Fixture | undefined;
const wires: WireType[] = ["openai-chat-completions", "anthropic-messages", "openai-responses"];

beforeEach(() => {
  expect(unexpected).toBeUndefined();
  vi.stubGlobal("fetch", () => {
    throw new Error("Real HTTP is forbidden in JSON close tests");
  });
});
afterEach(() => {
  for (const f of fixtures) {
    if (f.expectedUnknown) {
      unknownGraphs.add(f);
    } else if (
      f.body.locked ||
      f.owner?.hasActiveWork ||
      f.timers.size > 0 ||
      f.resources.some((resource) => resource.status === "pending")
    ) {
      unexpected ??= f;
      unknownGraphs.add(f);
    } else {
      f.owner?.close(); // Never call close/drain/finish/release on an unknown graph.
    }
  }
  fixtures.clear();
  vi.unstubAllGlobals();
  expect(unexpected).toBeUndefined();
});

function observe<T>(f: Fixture, original: Promise<T>, role: string): Promise<T> {
  const resource: Resource = { original, role, status: "pending" };
  f.resources.push(resource);
  void original.then(
    () => {
      resource.status = "fulfilled";
    },
    (reason: unknown) => {
      resource.status = "rejected";
      resource.reason = reason;
    },
  );
  return original;
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function fixture(source: UnderlyingSource<Uint8Array>): Fixture {
  const body = new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
  const f: Fixture = {
    body,
    response: new Response(body),
    caller: new AbortController(),
    reader: undefined,
    closed: undefined,
    read: undefined,
    cancel: undefined,
    outcome: undefined,
    owner: undefined,
    timers: new Set(),
    resources: [],
    retained: new Map(),
    causes: [],
    released: 0,
    physical: vi.fn<() => void>(),
    expectedUnknown: false,
  };
  fixtures.add(f);
  const getReader = body.getReader.bind(body);
  Object.defineProperty(body, "getReader", {
    value() {
      expect(f.reader).toBeUndefined();
      const reader = getReader();
      f.reader = reader;
      // Capture and observe this native promise before releaseLock changes subsequent closed getters.
      f.closed = observe(f, reader.closed, "original reader.closed");
      const read = reader.read.bind(reader);
      reader.read = () => {
        const original = read();
        f.read = original;
        return observe(f, original, "original reader.read");
      };
      const cancel = reader.cancel.bind(reader);
      reader.cancel = (reason?: unknown) => {
        const original = cancel(reason);
        f.cancel = original;
        return observe(f, original, "original reader.cancel");
      };
      const release = reader.releaseLock.bind(reader);
      reader.releaseLock = () => {
        release();
        f.released++;
      };
      return reader;
    },
  });
  return f;
}
function read(f: Fixture) {
  const original = readJsonBody(f.response, f.caller.signal, f.physical, (role, value) => {
    f.retained.set(role, value);
  });
  f.outcome = observe(f, original, "original readJsonBody");
  return original;
}
function complete(f: Fixture, wire: WireType) {
  const owner = new ModelCapacityOwner({
    now: () => 0,
    schedule(callback, delay) {
      if (!Number.isFinite(delay) || delay <= 0 || f.timers.size >= 4)
        throw new Error("Unexpected RAM capacity clock registration");
      f.timers.add(callback);
      return () => {
        f.timers.delete(callback);
      };
    },
  });
  f.owner = owner;
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire,
    baseUrl: "https://fixture.invalid/v1",
    model: "fixture",
    apiKey: "",
    contextWindow: 8192,
    maxOutputTokens: 16,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { fixture: { provider: "fixture" } },
    ),
  );
  const reference = {
    owner,
    binding: owner.bind({ kind: "model", name: "fixture" }),
    configRevision: 1,
    context: { purpose: "conversation" as const },
  };
  const fetch = vi.fn(() => observe(f, Promise.resolve(f.response), "original RAM fetch"));
  const Adapter =
    wire === "openai-chat-completions"
      ? ChatCompletionsAdapter
      : wire === "anthropic-messages"
        ? AnthropicMessagesAdapter
        : OpenAIResponsesAdapter;
  const adapter = new Adapter(fetch, () => reference);
  const original = adapter.complete(bound, {
    messages: [{ role: "user", content: "JSON close fixture" }],
    signal: f.caller.signal,
  });
  f.outcome = observe(f, original, "original adapter.complete");
  return { original, fetch };
}
function released(f: Fixture) {
  expect(f.body.locked).toBe(false);
  expect(f.released).toBe(1);
  if (f.owner) {
    expect(f.owner.hasActiveWork).toBe(false);
    expect(f.owner.snapshot().requests).toHaveLength(0);
    expect(f.owner.snapshot().bodies).toMatchObject({ count: 0, bytes: 0 });
  }
  expect(f.timers.size).toBe(0);
}
function occupied(f: Fixture) {
  expect(f.body.locked).toBe(true);
  expect(f.released).toBe(0);
  expect(f.owner?.hasActiveWork).toBe(true);
  expect(f.owner?.snapshot().requests).toHaveLength(1);
  expect(f.owner?.snapshot().requests[0]?.phase).toBe("closing");
  expect(f.owner?.snapshot().bodies.count).toBe(1);
  expect(f.owner?.snapshot().bodies.bytes).toBeGreaterThan(0);
}

describe("WIKI117 JSON original physical closure", () => {
  it("preserves a native stored error shared by read, cancel and original closed", async () => {
    const primary = new Error("PRIVATE native stored error");
    const cancel = vi.fn();
    const f = fixture({
      start(controller) {
        controller.error(primary);
      },
      cancel,
    });
    f.causes.push(primary);
    const original = read(f);
    await expect(original).rejects.toBe(primary);
    await expect(f.read).rejects.toBe(primary);
    await expect(f.cancel).rejects.toBe(primary);
    await expect(f.closed).rejects.toBe(primary);
    expect(f.retained.get("reader")).toBe(f.reader);
    expect(f.retained.get("closed")).toBe(f.closed);
    expect(f.retained.get("cancel")).toBe(f.cancel);
    expect(f.retained.get("close")).toBeInstanceOf(Promise);
    expect(cancel).not.toHaveBeenCalled(); // Native errored-stream cancel never reaches the source.
    expect(f.physical).toHaveBeenCalledTimes(1);
    released(f);
  });

  it.each(wires)(
    "%s retires the actual budget and body after native terminal error",
    async (wire) => {
      const primary = new Error("PRIVATE adapter stored error");
      const cancel = vi.fn();
      const f = fixture({
        start(controller) {
          controller.error(primary);
        },
        cancel,
      });
      f.causes.push(primary);
      const { original, fetch } = complete(f, wire);
      await expect(original).rejects.toBe(primary);
      await expect(f.closed).rejects.toBe(primary);
      await expect(f.cancel).rejects.toBe(primary);
      expect(cancel).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      released(f);
    },
  );

  it.each([false, true])(
    "retains real cancel failure with closed fulfilled, same primary=%s",
    async (same) => {
      const primary = new Error("PRIVATE caller primary");
      const cancellation = same ? primary : new Error("PRIVATE independent cancellation");
      const reading = gate();
      const cancel = vi.fn(() => {
        throw cancellation;
      });
      const f = fixture({
        pull() {
          reading.release();
        },
        cancel,
      });
      f.causes.push(primary, cancellation);
      observe(f, reading.promise, "original native pull notification");
      const { original, fetch } = complete(f, "openai-chat-completions");
      await Promise.race([
        reading.promise,
        original.then(() => {
          throw new Error("Model completed before its native read");
        }),
      ]);
      f.caller.abort(primary);
      const failure: unknown = await original.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ModelFailure);
      if (!(failure instanceof ModelFailure)) throw failure;
      expect(failure.code).toBe("TRANSPORT");
      expect(failure.message).toBe("模型JSON响应原始取消未确认");
      const descriptor = Object.getOwnPropertyDescriptor(failure, "cause");
      expect(descriptor?.enumerable).toBe(false);
      const cause: unknown = descriptor?.value;
      expect(cause).toBeInstanceOf(AggregateError);
      if (!(cause instanceof AggregateError)) throw failure;
      expect(cause.errors).toHaveLength(same ? 1 : 2);
      expect(cause.errors[0]).toBe(primary);
      if (!same) expect(cause.errors[1]).toBe(cancellation);
      expect(JSON.stringify(failure)).not.toContain("PRIVATE");
      await expect(f.closed).resolves.toBeUndefined();
      await expect(f.cancel).rejects.toBe(cancellation);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      occupied(f);
      f.expectedUnknown = true; // Only after all cause/physical ownership assertions succeed.
    },
  );

  it("waits for the original cancel gate before releasing actual capacity", async () => {
    const primary = new Error("PRIVATE delayed caller cancellation");
    const reading = gate(),
      entered = gate(),
      cancellation = gate();
    const f = fixture({
      pull() {
        reading.release();
      },
      cancel() {
        entered.release();
        return cancellation.promise;
      },
    });
    f.causes.push(primary);
    observe(f, reading.promise, "original native pull notification");
    observe(f, entered.promise, "original cancel entry notification");
    observe(f, cancellation.promise, "original source cancel gate");
    const { original, fetch } = complete(f, "openai-chat-completions");
    try {
      await Promise.race([
        reading.promise,
        original.then(() => {
          throw new Error("Model completed before its native read");
        }),
      ]);
      f.caller.abort(primary);
      await Promise.race([
        entered.promise,
        original.then(() => {
          throw new Error("Model completed before its native cancel");
        }),
      ]);
      await expect(f.closed).resolves.toBeUndefined();
      expect(f.resources.find((item) => item.original === original)?.status).toBe("pending");
      expect(f.resources.find((item) => item.original === f.cancel)?.status).toBe("pending");
      occupied(f);
      cancellation.release();
      await expect(original).rejects.toBe(primary);
      expect(fetch).toHaveBeenCalledTimes(1);
      released(f);
    } finally {
      cancellation.release(); // Only this fixture's same underlying cancel gate, never owner finish.
      await Promise.allSettled([original]);
    }
  });

  it.each([false, true])("releases a native EOF body for invalid JSON=%s", async (invalid) => {
    const cancel = vi.fn();
    const f = fixture({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(invalid ? "{" : '{"ok":true}'));
        controller.close();
      },
      cancel,
    });
    const original = read(f);
    if (invalid) await expect(original).rejects.toBeInstanceOf(SyntaxError);
    else await expect(original).resolves.toEqual({ ok: true });
    await expect(f.closed).resolves.toBeUndefined();
    expect(f.physical).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    released(f);
  });
});
