import type * as FilesApi from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatCompletionsAdapter } from "../src/model/chat.js";
import { AnthropicMessagesAdapter } from "../src/model/anthropic.js";
import { OpenAIResponsesAdapter } from "../src/model/responses.js";
import { safeMcpModelFailure } from "../src/ant/mcp-output-guard.js";
import type { FetchLike } from "../src/model/http.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelErrorBodyFailure } from "../src/model/error-body.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";
import { ModelFailure } from "../src/model/types.js";
import type { BoundModel, WireAdapter } from "../src/model/types.js";

const adapters = [
  { name: "chat", Adapter: ChatCompletionsAdapter },
  { name: "anthropic", Adapter: AnthropicMessagesAdapter },
  { name: "responses", Adapter: OpenAIResponsesAdapter },
];
type OriginalWork = { settled: boolean; rejected: boolean; reason: unknown };
type RetainedFailure = {
  reference: ModelCapacityReference;
  response: Response;
  body: ReadableStream<Uint8Array>;
  request: Promise<unknown>;
  cancelling: Promise<void>;
  reason: unknown;
  requestId: string;
  locked: boolean;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  closing?: Promise<void>;
  originalWork?: ReadonlyMap<Promise<unknown>, OriginalWork>;
};
const originals = new Map<Promise<unknown>, OriginalWork>();
const expected = new Map<Promise<unknown>, unknown>();
const references = new Set<ModelCapacityReference>();
const models = new Map<WireAdapter, BoundModel>();
const intentional = new Map<ModelCapacityReference["owner"], RetainedFailure>();
// These are failed RAM entities, never closed receipts or OS resources.
const retainedFailures: RetainedFailure[] = [];
let retainedUnknown: AggregateError | undefined;
let cleanupStarted = false;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in retry cancellation fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof FilesApi>()),
  open: io.denied,
  readFile: io.denied,
  writeFile: io.denied,
  mkdir: io.denied,
  rename: io.denied,
  unlink: io.denied,
  rm: io.denied,
}));
function own<T>(promise: Promise<T>): Promise<T> {
  if (!originals.has(promise)) {
    const record: OriginalWork = { settled: false, rejected: false, reason: undefined };
    originals.set(promise, record);
    void promise.then(
      () => {
        record.settled = true;
      },
      (reason: unknown) => {
        record.settled = true;
        record.rejected = true;
        record.reason = reason;
      },
    );
  }
  return promise;
}
function prepared(Adapter: (typeof adapters)[number]["Adapter"], fetch: FetchLike) {
  const capacity = fixtureCapacity();
  const adapter = new Adapter(
    (input, init) => {
      if (
        typeof input !== "string" ||
        ![
          "http://unused.invalid/chat/completions",
          "http://unused.invalid/v1/messages",
          "http://unused.invalid/responses",
        ].includes(input) ||
        init?.method !== "POST" ||
        init.signal == null
      )
        return io.denied();
      return own(fetch(input, init));
    },
    (model) => {
      const reference = capacity(model);
      references.add(reference);
      return reference;
    },
  );
  const model = bound(adapter),
    reference = capacity(model);
  references.add(reference);
  models.set(adapter, model);
  return { adapter, model, reference };
}
async function enteredOrFailure(entered: Promise<undefined>, original: Promise<unknown>) {
  await Promise.race([
    entered,
    original.then(
      () => {
        throw new Error("Original request completed before the target gate");
      },
      (reason: unknown) => {
        throw reason;
      },
    ),
  ]);
}
function bound(adapter: WireAdapter): BoundModel {
  return {
    alias: "fixture",
    provider: "fixture",
    wire: adapter.wire,
    baseUrl: "http://unused.invalid",
    model: "fixture",
    apiKey: "fixture",
    contextWindow: 128_000,
    retry: { maxRetries: 2, initialDelayMs: 60_000, maxDelayMs: 60_000 },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = own(
    new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  return { promise, resolve, reject };
}
function request(adapter: WireAdapter, signal: AbortSignal, streaming = false): Promise<unknown> {
  const input = {
    messages: [{ role: "user" as const, content: "safe question" }],
    tools: [],
    signal,
  };
  const model = models.get(adapter) ?? bound(adapter);
  if (!streaming) {
    const original = adapter.complete(model, input);
    return models.has(adapter) ? own(original) : original;
  }
  return (async () => {
    for await (const event of adapter.stream(model, input)) void event;
  })();
}
beforeEach(() => {
  if (retainedUnknown !== undefined) throw retainedUnknown;
  expect(cleanupStarted).toBe(false);
  expect(originals.size + expected.size + references.size + models.size + intentional.size).toBe(0);
  vi.useFakeTimers();
  io.denied.mockClear();
  vi.stubGlobal("fetch", io.denied);
  const root = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  vi.stubEnv("CODANT_DATA_DIR", join(root, "ram-unused-data"));
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "ram-unused-config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "ram-unused-auth.json"));
});
afterEach(async () => {
  if (retainedUnknown !== undefined) throw retainedUnknown;
  if (cleanupStarted) throw new Error("Original cleanup already started");
  cleanupStarted = true;
  try {
    const failures: unknown[] = [];
    for (const [promise, work] of originals) {
      if (!work.settled) failures.push(new Error("Original RAM work pending", { cause: promise }));
      else if (work.rejected && (!expected.has(promise) || expected.get(promise) !== work.reason))
        failures.push(work.reason);
    }
    for (const [promise, reason] of expected) {
      const work = originals.get(promise);
      if (!work?.settled || !work.rejected || work.reason !== reason)
        failures.push(new Error("Expected original rejection missing", { cause: reason }));
    }
    if (failures.length) throw new AggregateError(failures, "Original retry work retained");
    for (const owner of new Set([...references].map((reference) => reference.owner))) {
      const failed = intentional.get(owner);
      if (failed !== undefined) {
        expect(failed.reference.owner).toBe(owner);
        expect(owner.hasActiveWork).toBe(true);
        owner.close();
        const snapshot = owner.snapshot();
        expect(snapshot.status).toBe("closing");
        expect(snapshot.requests).toHaveLength(1);
        expect(snapshot.requests[0]).toMatchObject({
          requestId: failed.requestId,
          phase: "closing",
        });
        expect(snapshot.bodies.count).toBe(1);
        expect(failed.body.locked).toBe(failed.locked);
        failed.originalWork = new Map(originals);
        retainedFailures.push(failed);
      } else {
        expect(owner.hasActiveWork).toBe(false);
        owner.close();
        await own(owner.drain());
        expect(owner.snapshot()).toMatchObject({
          status: "closed",
          requests: [],
          bodies: { count: 0, bytes: 0 },
        });
        expect(owner.hasActiveWork).toBe(false);
      }
      expect(owner.requestLog.failures).toBe(0);
    }
    expect(io.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } catch (cause) {
    retainedUnknown = new AggregateError([cause], "Original retry fixture graph retained", {
      cause,
    });
    throw retainedUnknown;
  }
  originals.clear();
  expected.clear();
  references.clear();
  models.clear();
  intentional.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  cleanupStarted = false;
});

describe.each(adapters)("actual adapter transport cancellation: $name", ({ Adapter }) => {
  it.each([false, true])(
    "rejects pre-aborted calls without dispatch: streaming=%s",
    async (streaming) => {
      const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response("{}"));
      const adapter = new Adapter(fetch),
        controller = new AbortController(),
        reason = new Error("owner stopped");
      controller.abort(reason);
      await expect(request(adapter, controller.signal, streaming)).rejects.toBe(reason);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("preserves the exact fetch abort reason without retrying", async () => {
    const entered = deferred<undefined>(),
      controller = new AbortController(),
      reason = new Error("owner stopped");
    let physical: AbortSignal | undefined, originalFetch: Promise<Response> | undefined;
    const fetch = vi.fn<FetchLike>().mockImplementation((_input, init) => {
      const signal = init?.signal;
      if (signal == null) throw new Error("Original fetch signal missing");
      physical = signal;
      originalFetch = own(
        new Promise<Response>((done, fail) => {
          void done;
          if (signal.aborted) fail(signal.reason);
          else signal.addEventListener("abort", () => fail(signal.reason), { once: true });
        }),
      );
      entered.resolve(undefined);
      return originalFetch;
    });
    const f = prepared(Adapter, fetch),
      outgoing = request(f.adapter, controller.signal);
    await enteredOrFailure(entered.promise, outgoing);
    controller.abort(reason);
    if (physical === undefined || originalFetch === undefined)
      throw new Error("Original physical fetch not observed");
    expect(physical.aborted).toBe(true);
    const physicalReason: unknown = physical.reason;
    expect(physicalReason).not.toBeUndefined();
    await expect(originalFetch).rejects.toBe(physicalReason);
    await expect(outgoing).rejects.toBe(physicalReason);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
    expected.set(originalFetch, physicalReason);
    expected.set(outgoing, physicalReason);
  });

  it("still waits for an abort-ignoring fetch and retains its genuine late failure", async () => {
    const entered = deferred<undefined>(),
      gate = deferred<Response>(),
      controller = new AbortController(),
      failure = new Error("actual late fetch failure");
    const fetch = vi.fn<FetchLike>().mockImplementation(() => {
      entered.resolve(undefined);
      return gate.promise;
    });
    const f = prepared(Adapter, fetch),
      outgoing = request(f.adapter, controller.signal);
    await enteredOrFailure(entered.promise, outgoing);
    controller.abort(new Error("owner stopped"));
    await vi.advanceTimersByTimeAsync(0);
    expect(originals.get(outgoing)?.settled).toBe(false);
    gate.reject(failure);
    await expect(gate.promise).rejects.toBe(failure);
    await expect(outgoing).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledOnce();
    expected.set(gate.promise, failure);
    expected.set(outgoing, failure);
  });

  it.each(["transport", "retry-after"])(
    "stops the owned %s backoff before another dispatch",
    async (kind) => {
      const controller = new AbortController(),
        reason = new Error("owner stopped"),
        entered = deferred<undefined>(),
        failure = new Error("ordinary network failure");
      const response =
        kind === "retry-after"
          ? new Response("rate limited", { status: 429, headers: { "retry-after": "60" } })
          : undefined;
      const first = own(
        response === undefined ? Promise.reject<Response>(failure) : Promise.resolve(response),
      );
      const fetch = vi.fn<FetchLike>().mockImplementation(() => io.denied());
      fetch.mockImplementationOnce(() => {
        entered.resolve(undefined);
        return first;
      });
      const f = prepared(Adapter, fetch),
        outgoing = request(f.adapter, controller.signal);
      await enteredOrFailure(entered.promise, outgoing);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(originals.get(outgoing)?.settled).toBe(false);
      expect(f.reference.owner.snapshot()).toMatchObject({ requests: [], bodies: { count: 1 } });
      if (response !== undefined) {
        expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked).toBe(false);
      }
      controller.abort(reason);
      await expect(outgoing).rejects.toBe(reason);
      expect(controller.signal.reason).toBe(reason);
      expect(fetch).toHaveBeenCalledOnce();
      if (response === undefined) {
        await expect(first).rejects.toBe(failure);
        expected.set(first, failure);
      }
      expected.set(outgoing, reason);
    },
  );

  it("does not swallow an aborted error-response body failure", async () => {
    const entered = deferred<undefined>(),
      late = deferred<undefined>(),
      controller = new AbortController(),
      reason = new Error("owner stopped"),
      failure = new Error("actual late body failure");
    const cancel = vi.fn(() => late.promise);
    const body = new ReadableStream<Uint8Array>({ cancel });
    const actualGetReader = body.getReader.bind(body);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const reads: Promise<unknown>[] = [],
      cancellations: Promise<void>[] = [];
    const getReader = vi.spyOn(body, "getReader").mockImplementation(() => {
      const original = actualGetReader();
      reader = original;
      own(original.closed);
      const read = original.read.bind(original),
        cancelReader = original.cancel.bind(original);
      vi.spyOn(original, "read").mockImplementation(() => {
        const pending = own(read());
        reads.push(pending);
        entered.resolve(undefined);
        return pending;
      });
      vi.spyOn(original, "cancel").mockImplementation((cause) => {
        const pending = own(cancelReader(cause));
        cancellations.push(pending);
        return pending;
      });
      return original;
    });
    const response = new Response(body, { status: 429 });
    const fetch = vi.fn<FetchLike>().mockReturnValue(own(Promise.resolve(response)));
    const f = prepared(Adapter, fetch),
      outgoing = request(f.adapter, controller.signal);
    await enteredOrFailure(entered.promise, outgoing);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(originals.get(outgoing)?.settled).toBe(false);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(cancellations).toHaveLength(1);
    const cancelling = cancellations[0];
    if (cancelling === undefined || reader === undefined)
      throw new Error("Original error-body reader cancellation missing");
    expect(originals.get(cancelling)?.settled).toBe(false);
    late.reject(failure);
    await expect(late.promise).rejects.toBe(failure);
    await expect(cancelling).rejects.toBe(failure);
    let projected: unknown;
    try {
      await outgoing;
    } catch (cause) {
      projected = cause;
    }
    expect(projected).toBeInstanceOf(ModelErrorBodyFailure);
    if (!(projected instanceof ModelErrorBodyFailure))
      throw new Error("Original error-body owner missing");
    expect(projected.code).toBe("TRANSPORT");
    expect(projected.message).toBe("模型错误响应读取或收束未确认");
    await expect(outgoing).rejects.toBe(projected);
    // settle exposes the cached first close; it never repeats reader.cancel or IO.
    const closing = own(projected.settle());
    let closeFailure: unknown;
    try {
      await closing;
    } catch (cause) {
      closeFailure = cause;
    }
    expect(closeFailure).toBeInstanceOf(Error);
    if (!(closeFailure instanceof Error))
      throw new Error("Original error-body close failure missing");
    expect(closeFailure.message).toBe("模型错误响应实体未确认");
    await expect(closing).rejects.toBe(closeFailure);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(cancellations).toHaveLength(1);
    expect(getReader).toHaveBeenCalledExactlyOnceWith();
    expect(reads).toHaveLength(1);
    await expect(reads[0]).resolves.toEqual({ value: undefined, done: true });
    expect(body.locked).toBe(true);
    expect(response.bodyUsed).toBe(true);
    expect(controller.signal.reason).toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
    const snapshot = f.reference.owner.snapshot(),
      requestId = snapshot.requests[0]?.requestId;
    if (requestId === undefined) throw new Error("Original retained error-body request missing");
    expect(snapshot.requests).toHaveLength(1);
    expect(snapshot.requests[0]?.phase).toBe("closing");
    expect(snapshot.bodies.count).toBe(1);
    expect(f.reference.owner.hasActiveWork).toBe(true);
    expected.set(late.promise, failure);
    expected.set(cancelling, failure);
    expected.set(outgoing, projected);
    expected.set(closing, closeFailure);
    intentional.set(f.reference.owner, {
      reference: f.reference,
      response,
      body,
      request: outgoing,
      cancelling,
      reason: failure,
      requestId,
      locked: true,
      reader,
      closing,
    });
  });

  it("waits for an abort-ignoring successful response body to actually cancel", async () => {
    const entered = deferred<undefined>(),
      fetched = deferred<Response>(),
      released = deferred<undefined>();
    const controller = new AbortController(),
      reason = new Error("owner stopped");
    const cancel = vi.fn(() => released.promise);
    const body = new ReadableStream<Uint8Array>({ cancel });
    const actualCancel = body.cancel.bind(body);
    let cancelling: Promise<void> | undefined;
    vi.spyOn(body, "cancel").mockImplementation((cause) => {
      cancelling = own(actualCancel(cause));
      return cancelling;
    });
    const response = new Response(body);
    const fetch = vi.fn<FetchLike>().mockImplementation(() => {
      entered.resolve(undefined);
      return fetched.promise;
    });
    const f = prepared(Adapter, fetch),
      outgoing = request(f.adapter, controller.signal);
    await enteredOrFailure(entered.promise, outgoing);
    controller.abort(reason);
    fetched.resolve(response);
    await vi.advanceTimersByTimeAsync(0);
    expect(originals.get(outgoing)?.settled).toBe(false);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    if (cancelling === undefined) throw new Error("Original response cancellation missing");
    expect(originals.get(cancelling)?.settled).toBe(false);
    expect(f.reference.owner.snapshot()).toMatchObject({
      requests: [expect.objectContaining({ phase: "closing" })],
      bodies: { count: 1 },
    });
    released.resolve(undefined);
    await expect(cancelling).resolves.toBeUndefined();
    await expect(outgoing).rejects.toBe(reason);
    expect(body.locked).toBe(false);
    expect(controller.signal.reason).toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
    expected.set(outgoing, reason);
  });

  it("preserves ordinary transport retry and standalone AbortError classification", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const controller = new AbortController(),
      failure = new Error("ordinary network failure");
    const attempts: Promise<Response>[] = [];
    const dispatches = [
      deferred<undefined>(),
      deferred<undefined>(),
      deferred<undefined>(),
    ] as const;
    const fetch = vi.fn<FetchLike>().mockImplementation(() => {
      const entry = dispatches[attempts.length];
      if (entry === undefined) throw new Error("Unexpected original retry dispatch");
      const original = own(Promise.reject<Response>(failure));
      attempts.push(original);
      entry.resolve(undefined);
      return original;
    });
    const f = prepared(Adapter, fetch);
    const outgoing = own(
      f.adapter.complete(
        { ...f.model, retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 2 } },
        {
          messages: [{ role: "user", content: "safe question" }],
          tools: [],
          signal: controller.signal,
        },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    await enteredOrFailure(dispatches[0].promise, outgoing);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await enteredOrFailure(dispatches[1].promise, outgoing);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2);
    await enteredOrFailure(dispatches[2].promise, outgoing);
    let classified: unknown;
    try {
      await outgoing;
    } catch (cause) {
      classified = cause;
    }
    expect(classified).toBeInstanceOf(ModelFailure);
    if (!(classified instanceof ModelFailure)) throw new Error("Original retry failure missing");
    expect(classified.code).toBe("TRANSPORT");
    await expect(outgoing).rejects.toBe(classified);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(attempts).toHaveLength(3);
    fetch.mockClear();
    const timeout = new DOMException("external timeout", "AbortError");
    let originalTimeout: Promise<Response> | undefined;
    fetch.mockImplementation(() => {
      originalTimeout = own(Promise.reject<Response>(timeout));
      return originalTimeout;
    });
    const second = prepared(Adapter, fetch),
      timed = request(second.adapter, controller.signal);
    let timeoutFailure: unknown;
    try {
      await timed;
    } catch (cause) {
      timeoutFailure = cause;
    }
    expect(timeoutFailure).toBeInstanceOf(ModelFailure);
    if (!(timeoutFailure instanceof ModelFailure))
      throw new Error("Original timeout failure missing");
    expect(timeoutFailure.code).toBe("TIMEOUT");
    await expect(timed).rejects.toBe(timeoutFailure);
    expect(controller.signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    if (originalTimeout === undefined) throw new Error("Original timeout transport missing");
    await expect(originalTimeout).rejects.toBe(timeout);
    for (const original of attempts) {
      await expect(original).rejects.toBe(failure);
      expected.set(original, failure);
    }
    expected.set(originalTimeout, timeout);
    expected.set(outgoing, classified);
    expected.set(timed, timeoutFailure);
  });

  it.each([false, true])(
    "only tolerates the exact own reason from response-body cancellation: %s",
    async (genuine) => {
      const controller = new AbortController(),
        reason = new Error("owner stopped"),
        failure = new Error("actual body cancellation failure");
      const rejected = genuine ? failure : reason;
      let underlying: Promise<void> | undefined, cancelling: Promise<void> | undefined;
      const cancel = vi.fn(() => {
        underlying = own(Promise.reject<undefined>(rejected));
        return underlying;
      });
      const body = new ReadableStream<Uint8Array>({ cancel });
      const actualCancel = body.cancel.bind(body);
      vi.spyOn(body, "cancel").mockImplementation((cause) => {
        cancelling = own(actualCancel(cause));
        return cancelling;
      });
      const response = new Response(body);
      const fetch = vi.fn<FetchLike>().mockImplementationOnce(() => {
        controller.abort(reason);
        return own(Promise.resolve(response));
      });
      const f = prepared(Adapter, fetch),
        outgoing = request(f.adapter, controller.signal);
      await expect(outgoing).rejects.toBe(rejected);
      if (underlying === undefined || cancelling === undefined)
        throw new Error("Original failed body cancellation missing");
      await expect(underlying).rejects.toBe(rejected);
      await expect(cancelling).rejects.toBe(rejected);
      expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
      expect(body.locked).toBe(false);
      expect(response.bodyUsed).toBe(true);
      expect(controller.signal.reason).toBe(reason);
      expect(fetch).toHaveBeenCalledOnce();
      const snapshot = f.reference.owner.snapshot(),
        requestId = snapshot.requests[0]?.requestId;
      if (requestId === undefined) throw new Error("Original retained response request missing");
      expect(snapshot.requests).toHaveLength(1);
      expect(snapshot.requests[0]?.phase).toBe("closing");
      expect(snapshot.bodies.count).toBe(1);
      expect(f.reference.owner.hasActiveWork).toBe(true);
      expected.set(underlying, rejected);
      expected.set(cancelling, rejected);
      expected.set(outgoing, rejected);
      intentional.set(f.reference.owner, {
        reference: f.reference,
        response,
        body,
        request: outgoing,
        cancelling,
        reason: rejected,
        requestId,
        locked: false,
      });
    },
  );
});

it("retains the original failed hosted-search error body and its cached settlement", async () => {
  const entered = deferred<undefined>();
  const controller = new AbortController();
  const readFailure = new Error("RAM error response read failed");
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.error(readFailure);
    },
  });
  const actualGetReader = body.getReader.bind(body);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed: Promise<void> | undefined;
  const reads: Promise<unknown>[] = [];
  const cancellations: Promise<void>[] = [];
  const getReader = vi.spyOn(body, "getReader").mockImplementation(() => {
    const original = actualGetReader();
    reader = original;
    closed = own(original.closed);
    const read = original.read.bind(original);
    const cancel = original.cancel.bind(original);
    vi.spyOn(original, "read").mockImplementation(() => {
      const pending = own(read());
      reads.push(pending);
      entered.resolve(undefined);
      return pending;
    });
    vi.spyOn(original, "cancel").mockImplementation((reason) => {
      const pending = own(cancel(reason));
      cancellations.push(pending);
      return pending;
    });
    return original;
  });
  const response = new Response(body, { status: 429 });
  const fetch = vi.fn<FetchLike>().mockReturnValue(own(Promise.resolve(response)));
  const f = prepared(ChatCompletionsAdapter, fetch);
  const outgoing = own(
    f.adapter.complete(f.model, {
      messages: [{ role: "user", content: "safe question" }],
      tools: [{ type: "web_search", vendor: "zhipu", settings: { engine: "search_std" } }],
      signal: controller.signal,
    }),
  );
  await enteredOrFailure(entered.promise, outgoing);
  let projected: unknown;
  try {
    await outgoing;
  } catch (cause) {
    projected = cause;
  }
  const read = reads[0],
    cancelling = cancellations[0];
  if (
    read === undefined ||
    cancelling === undefined ||
    reader === undefined ||
    closed === undefined
  )
    throw new Error("Original RAM error-body operations were not captured");
  const snapshot = f.reference.owner.snapshot();
  const requestId = snapshot.requests[0]?.requestId;
  if (requestId === undefined) throw new Error("Original retained error-body request missing");
  // Register the existing failed owner before assertions; never await its unconfirmed drain.
  expected.set(read, readFailure);
  expected.set(cancelling, readFailure);
  expected.set(closed, readFailure);
  expected.set(outgoing, projected);
  const retained: RetainedFailure = {
    reference: f.reference,
    response,
    body,
    request: outgoing,
    cancelling,
    reason: readFailure,
    requestId,
    locked: true,
    reader,
  };
  intentional.set(f.reference.owner, retained);

  expect(projected).toBeInstanceOf(ModelErrorBodyFailure);
  if (!(projected instanceof ModelErrorBodyFailure))
    throw new Error("Original error-body failure and settle owner missing");
  await expect(outgoing).rejects.toBe(projected);
  expect(projected.code).toBe("TRANSPORT");
  expect(projected.message).toContain("搜索");
  expect(projected.message).toContain("未确认");
  expect(projected.message).toMatch(/(?:不|未)自动重试/u);
  const safe = safeMcpModelFailure(projected);
  expect(safe.hostedSearchUnconfirmed).toBe(true);
  expect(safe.message).toContain("搜索");
  expect(safe.message).toContain("未确认");
  expect(safe.message).toMatch(/(?:不|未)自动重试/u);
  expect(safe.message).not.toContain(readFailure.message);
  const first = own(projected.settle());
  const second = own(projected.settle());
  expect(second).toBe(first);
  let closeFailure: unknown;
  try {
    await first;
  } catch (cause) {
    closeFailure = cause;
  }
  expected.set(first, closeFailure);
  retained.closing = first;
  expect(closeFailure).toBeInstanceOf(Error);
  await expect(first).rejects.toBe(closeFailure);
  await expect(second).rejects.toBe(closeFailure);
  await expect(read).rejects.toBe(readFailure);
  await expect(cancelling).rejects.toBe(readFailure);
  await expect(closed).rejects.toBe(readFailure);
  expect(getReader).toHaveBeenCalledExactlyOnceWith();
  expect(reads).toHaveLength(1);
  expect(cancellations).toHaveLength(1);
  expect(controller.signal.aborted).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
  const sent = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  expect(sent["tools"]).toContainEqual(expect.objectContaining({ type: "web_search" }));
  expect(response.bodyUsed).toBe(true);
  expect(body.locked).toBe(true);
  expect(snapshot.requests).toHaveLength(1);
  expect(snapshot.requests[0]?.phase).toBe("closing");
  expect(snapshot.bodies.count).toBe(1);
  expect(f.reference.owner.hasActiveWork).toBe(true);
});
