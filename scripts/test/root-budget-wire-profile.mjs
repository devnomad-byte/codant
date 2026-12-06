// S4 only: fixed memory HTTP responses for the actual ModelClient/wire/SSE consumers.
// This is neither a network transport nor an authorization or accounting implementation.
import assert from "node:assert/strict";

const urls = new Set([
  "https://memory.invalid/v1/chat/completions",
  "https://memory.invalid/v1/messages",
  "https://memory.invalid/v1/responses",
  "https://memory.invalid/v1/tools/search",
  "https://memory.invalid/v1/tools/search_pro",
  "https://api.moonshot.ai/v1/chat/completions",
  "https://api.moonshot.ai/v1/tools/search",
]);
const copy = (value) => JSON.parse(JSON.stringify(value));

export function budgetWireProfile({ outside, state, timeout, untimer }) {
  const plans = [],
    requests = [],
    readers = new Set(),
    pending = new Set();
  let sends = 0,
    decodeJSON;
  const awaitOwned = async (wait, signal) => {
    if (wait === undefined) return;
    assert.ok(wait && typeof wait.then === "function" && pending.size < 8);
    signal?.throwIfAborted();
    let rejectAbort;
    const aborted = new Promise((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => rejectAbort(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const operation = Promise.race([wait, aborted]);
    pending.add(operation);
    try {
      await operation;
    } finally {
      pending.delete(operation);
      signal?.removeEventListener("abort", abort);
    }
  };
  const fetch = async (url, init) => {
    if (!urls.has(url) || init?.method !== "POST" || typeof init.body !== "string")
      return outside();
    assert.ok(Buffer.byteLength(init.body) <= 64 * 1024);
    assert.ok(init.redirect === undefined || init.redirect === "manual");
    assert.ok(init.signal && typeof init.signal.throwIfAborted === "function");
    init.signal.throwIfAborted();
    assert.ok(sends < 8 && plans.length > 0, "Only eight predeclared memory HTTP attempts");
    const headers = Object.entries(init.headers ?? {});
    for (const [name, value] of headers) {
      assert.ok(
        [
          "content-type",
          "authorization",
          "x-api-key",
          "anthropic-version",
          "anthropic-beta",
          "x-title",
          "http-referer",
          "user-agent",
        ].includes(name.toLowerCase()),
      );
      assert.ok(typeof value === "string" && value.length <= 256);
      if (["authorization", "x-api-key"].includes(name.toLowerCase()))
        assert.ok(["", "Bearer ", "owned-fixture-key", "Bearer owned-fixture-key"].includes(value));
    }
    const plan = plans.shift();
    assert.equal(plan.url, url);
    const request = {
      url,
      body: copy(JSON.parse(init.body)),
      signal: init.signal,
      ordinal: ++sends,
    };
    requests.push(request);
    state.httpRequests.push(request);
    assert.ok(state.httpRequests.length <= 8);
    await plan.observe?.(request);
    await awaitOwned(plan.wait, init.signal);
    init.signal.throwIfAborted();
    if (plan.error !== undefined) throw plan.error;
    const chunks = plan.chunks ?? [JSON.stringify(plan.json ?? {})];
    assert.ok(
      Array.isArray(chunks) &&
        chunks.length <= 16 &&
        chunks.every((value) => typeof value === "string"),
    );
    assert.ok(chunks.reduce((sum, value) => sum + Buffer.byteLength(value), 0) <= 64 * 1024);
    let offset = 0,
      locked = false,
      ended = false,
      cancelled = false;
    const record = { request, reads: 0, cancels: 0, releases: 0 };
    const reader = {
      async read() {
        assert.ok(locked && !ended && record.reads < 18);
        record.reads++;
        await awaitOwned(plan.readWait?.[offset], init.signal);
        init.signal.throwIfAborted();
        if (offset === chunks.length) {
          ended = true;
          return { done: true, value: undefined };
        }
        return { done: false, value: new TextEncoder().encode(chunks[offset++]) };
      },
      async cancel() {
        cancelled = true;
        ended = true;
        record.cancels++;
        assert.ok(record.cancels <= 2);
      },
      releaseLock() {
        assert.ok(locked);
        locked = false;
        record.releases++;
        readers.delete(record);
      },
    };
    const status = plan.status ?? 200;
    assert.ok([200, 429, 500, 503].includes(status));
    const responseHeaders = new Map(Object.entries(plan.headers ?? {}));
    for (const [key, value] of responseHeaders)
      assert.ok(
        ["content-length", "content-type", "retry-after"].includes(key) &&
          typeof value === "string" &&
          value.length < 128,
      );
    return {
      status,
      ok: status === 200,
      headers: { get: (key) => responseHeaders.get(key.toLowerCase()) ?? null },
      async json() {
        assert.ok(!locked && !cancelled && typeof decodeJSON === "function");
        const text = JSON.stringify(plan.json ?? {});
        assert.ok(Buffer.byteLength(text) <= 64 * 1024);
        return decodeJSON(text);
      },
      async text() {
        assert.ok(!locked && !cancelled);
        return plan.text ?? chunks.join("");
      },
      body: {
        getReader() {
          assert.ok(!locked && !cancelled && readers.size < 8);
          locked = true;
          readers.add(record);
          return reader;
        },
        async cancel() {
          assert.equal(locked, false);
          cancelled = true;
          ended = true;
        },
      },
    };
  };
  const delays = new Set();
  const delay = (milliseconds, value, options) => {
    assert.ok(value === undefined && milliseconds === 0 && options?.signal);
    options.signal.throwIfAborted();
    assert.ok(delays.size < 8);
    return new Promise((resolve, reject) => {
      let original;
      const finish = (error) => {
        untimer(original);
        delays.delete(original);
        options.signal.removeEventListener("abort", abort);
        error === undefined ? resolve(undefined) : reject(error);
      };
      const abort = () => finish(options.signal.reason);
      original = timeout(() => finish(), milliseconds);
      delays.add(original);
      options.signal.addEventListener("abort", abort, { once: true });
    });
  };
  return {
    fetch,
    delay,
    plans,
    requests,
    readers,
    setDecoder(decode) {
      assert.equal(decodeJSON, undefined);
      assert.equal(typeof decode, "function");
      decodeJSON = decode;
    },
    advanceDelay(original) {
      assert.ok(delays.has(original) && state.timeouts.has(original));
      original.callback();
    },
    assertSettled() {
      assert.equal(readers.size, 0);
      assert.equal(pending.size, 0);
      assert.equal(delays.size, 0);
      assert.equal(plans.length, 0);
    },
  };
}
