// DDD34 S1a only: actual HTTP/classifier/error-body sources in a closed VM.
// Installed TypeScript and four fixed source files are read-only. No config,
// credentials, adapter, model, socket, database, process or filesystem cleanup.
// Native Response/ReadableStream are RAM-backed; explicit non-cooperating reader
// ports below test physical ownership, not an actual network implementation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const { z } = require("zod");
assert.equal(ts.version, "5.9.3");
const model = (name) => new URL(`../src/model/${name}.ts`, import.meta.url).href;
const allowed = new Set(
  [
    "http",
    "types",
    "failure",
    "error-body",
    "request-budget",
    "../context/estimate",
    "tool-continuation",
    "../context/session-guidance-schema",
    "../context/user-file-projection",
    "../context/user-file-history",
    "../context/file-attachment-schema",
    "budget-usage",
    "capacity-body",
    "json-body",
    "capacity-owner",
    "capacity-admission",
    "capacity-registry",
    "capacity-window",
    "capacity-adaptive",
    "capacity-state",
    "capacity-probe",
    "capacity-view",
    "capacity-config",
    "model-endpoint",
    "request-log-observer",
    "request-log",
    "usage-tokens",
    "capacity-request-state",
  ].map(model),
);
const epoch = Date.UTC(2040, 0, 1);
const encoder = new TextEncoder();
const flush = async () => {
  for (let index = 0; index < 80; index += 1) await Promise.resolve();
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function observed(promise) {
  const value = { settled: false, result: undefined, error: undefined };
  value.promise = promise.then(
    (result) => {
      value.settled = true;
      value.result = result;
    },
    (error) => {
      value.settled = true;
      value.error = error;
    },
  );
  return value;
}
function clock(startAt) {
  let elapsed = 0,
    sequence = 0;
  const timers = new Map(),
    delays = [];
  const setTimeout = (callback, ms, ...args) => {
    assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 30_000, `Unbounded sleep: ${ms}`);
    assert.ok(timers.size < 8);
    const id = ++sequence;
    delays.push(ms);
    timers.set(id, { at: elapsed + ms, run: () => callback(...args) });
    return id;
  };
  const clearTimeout = (id) => timers.delete(id);
  const delay = (ms, value, options = {}) =>
    new Promise((resolve, reject) => {
      const signal = options.signal;
      const abortError = () => {
        const error = new Error("RAM timer aborted", { cause: signal.reason });
        error.name = "AbortError";
        return error;
      };
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const finish = () => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      const id = setTimeout(finish, ms);
      const abort = () => {
        clearTimeout(id);
        signal.removeEventListener("abort", abort);
        reject(abortError());
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
  return {
    now: () => startAt + elapsed,
    monotonic: () => elapsed,
    setTimeout,
    clearTimeout,
    delay,
    delays,
    get pending() {
      return timers.size;
    },
    async advance(ms) {
      const target = elapsed + ms;
      await flush();
      for (let step = 0; step < 100; step += 1) {
        const next = [...timers].sort((left, right) => left[1].at - right[1].at)[0];
        if (next === undefined || next[1].at > target) {
          elapsed = target;
          await flush();
          return;
        }
        elapsed = next[1].at;
        timers.delete(next[0]);
        next[1].run();
        await flush();
      }
      assert.fail("RAM timer callback bound exceeded");
    },
  };
}
async function fixture(startAt = epoch) {
  const time = clock(startAt);
  class FixtureDate extends Date {
    static now() {
      return time.now();
    }
  }
  const math = Object.create(Math);
  math.random = () => 0.5;
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      DOMException,
      AbortController,
      AbortSignal,
      Headers,
      Response,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      URL,
      Buffer,
      queueMicrotask,
      Date: FixtureDate,
      Math: math,
      performance: Object.freeze({ now: time.monotonic }),
      setTimeout: time.setTimeout,
      clearTimeout: time.clearTimeout,
      fetch() {
        assert.fail("Uninjected network dispatch");
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const cache = new Map();
  cache.set(
    "node:timers/promises",
    new SyntheticModule(
      ["setTimeout"],
      function () {
        this.setExport("setTimeout", time.delay);
      },
      { context, identifier: "node:timers/promises" },
    ),
  );
  let continuationKeyInitialized = false;
  for (const [name, values] of [
    ["node:util", { types: require("node:util").types }],
    [
      "node:crypto",
      {
        createHash: require("node:crypto").createHash,
        createHmac: () => assert.fail("Private continuation replay is outside the HTTP fixture"),
        randomBytes: (size) => {
          assert.equal(size, 32);
          assert.equal(continuationKeyInitialized, false);
          continuationKeyInitialized = true;
          return Buffer.alloc(size);
        },
        randomUUID: () => assert.fail("No persistent state in old fixture"),
      },
    ],
    [
      "node:fs/promises",
      {
        open: () => assert.fail("No filesystem state in old fixture"),
        rename: () => assert.fail("No filesystem state in old fixture"),
      },
    ],
    ["zod", { z }],
  ])
    cache.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unapproved S1a import: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      {
        context,
        identifier: url,
        importModuleDynamically() {
          assert.fail("S1a dynamic imports are forbidden");
        },
      },
    );
    cache.set(url, module);
    return module;
  };
  const entry = new SourceTextModule(
    [
      "http",
      "types",
      "failure",
      "error-body",
      "request-budget",
      "capacity-owner",
      "capacity-config",
    ]
      .map((name) => `export * from ${JSON.stringify(model(name))};`)
      .join("\n"),
    { context, identifier: "fixture:S1a" },
  );
  await entry.link((name, parent) =>
    load(
      name.startsWith(".") ? new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href : name,
    ),
  );
  await entry.evaluate({ timeout: 1000 });
  assert.equal(context.process, undefined);
  return { ...entry.namespace, time };
}
const bound = Object.freeze({
  alias: "RAM",
  provider: "RAM",
  model: "RAM",
  wire: "openai-chat-completions",
  baseUrl: "https://ram.invalid",
  apiKey: "RAM-NOT-A-CREDENTIAL",
  contextWindow: 4096,
  retry: Object.freeze({ maxRetries: 2, initialDelayMs: 1000, maxDelayMs: 2000 }),
});
const glmBound = Object.freeze({
  ...bound,
  provider: "zai",
  baseUrl: "https://api.z.ai/api/paas/v4",
});
const quota = { error: { code: "insufficient_quota", message: "SECRET_RESPONSE_TEXT" } };
const jsonResponse = (payload, status = 429, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers });
function capacityReference(f, model, maxWaitMs = 120_000) {
  const owner = new f.ModelCapacityOwner();
  const config = f.resolveCapacityConfig(
    undefined,
    { [model.provider]: { base_url: model.baseUrl } },
    { [model.alias]: { provider: model.provider } },
  );
  owner.apply(1, { ...config, maxWaitMs });
  return Object.freeze({
    owner,
    binding: owner.bind({ kind: "model", name: model.alias }),
    configRevision: 1,
    context: Object.freeze({ purpose: "conversation" }),
  });
}

function attempts(f, response, options = {}) {
  const calls = [];
  const fetch = async () => {
    calls.push(f.time.now());
    assert.ok(calls.length <= 3, "Only the original bounded attempts are permitted");
    return typeof response === "function" ? response(calls.length) : response;
  };
  const original = options.bound ?? bound;
  const budget = new f.ModelRequestBudget(
    original,
    { messages: [{ role: "user", content: "RAM request" }] },
    "max_tokens",
    options.capacity ?? capacityReference(f, original, 3_600_000),
    options.signal,
  );
  const outcome = observed(
    (async () => {
      try {
        const result = await f.fetchWithRetry(
          original,
          (send, signal) => send("https://ram.invalid", { signal }),
          fetch,
          options.signal,
          budget,
        );
        // The HTTP-only fixture consumes its original successful RAM text before confirmation.
        const text = await result.text();
        budget.physicalDone();
        return new Response(text, { status: result.status, headers: result.headers });
      } finally {
        budget.endLogical("transport-failed");
      }
    })(),
  );
  return { calls, outcome };
}

test(
  "DDD34 S1a classifies only complete bounded structured errors and preserves cooldown lower bounds",
  { timeout: 5000 },
  async () => {
    const f = await fixture();
    for (const [status, payload, code] of [
      [429, quota, "QUOTA"],
      [429, { error: { type: "authentication_error" } }, "AUTH"],
      [429, { error: { message: "per minute quota exceeded SECRET_RESPONSE_TEXT" } }, "RATE_LIMIT"],
      [401, quota, "AUTH"],
      [402, { error: { code: "insufficient_balance" } }, "QUOTA"],
      [503, {}, "SERVER"],
      [529, {}, "SERVER"],
    ]) {
      const failure = await f.classifyResponse(jsonResponse(payload, status));
      assert.ok(failure instanceof f.ModelFailure);
      assert.equal(failure.code, code);
      assert.ok(!failure.message.includes("SECRET_RESPONSE_TEXT"));
    }
    // Official table opened 2026-10-11: https://docs.z.ai/api-reference/api-code
    // 1312 is absent from that table, so it must not acquire an invented hard-block meaning.
    for (const [businessCode, code, reason] of [
      [1113, "QUOTA", "balance"],
      [1302, "RATE_LIMIT", "rate-limit"],
      [1305, "SERVER", "overloaded"],
      [1308, "QUOTA", "quota"],
      [1309, "QUOTA", "expired"],
      [1310, "QUOTA", "quota"],
      [1311, "AUTH", "authentication"],
      [1312, "RATE_LIMIT", "rate-limit"],
      [1313, "AUTH", "authentication"],
      [1314, "QUOTA", "expired"],
      [1315, "AUTH", "authentication"],
      [1316, "QUOTA", "quota"],
      [1317, "QUOTA", "quota"],
      [1318, "QUOTA", "quota"],
      [1319, "QUOTA", "quota"],
      [1320, "QUOTA", "quota"],
      [1321, "QUOTA", "quota"],
    ]) {
      const failure = await f.classifyResponse(
        jsonResponse({ error: { code: String(businessCode) } }),
        undefined,
        glmBound,
      );
      assert.equal(failure.code, code, `GLM ${businessCode}`);
      assert.equal(failure.reason, reason, `GLM ${businessCode}`);
    }
    for (const [source, code] of [
      [bound, "RATE_LIMIT"],
      [{ ...bound, baseUrl: "https://open.bigmodel.cn/api/paas/v4" }, "QUOTA"],
    ]) {
      const failure = await f.classifyResponse(
        jsonResponse({ error: { code: 1308 } }),
        undefined,
        source,
      );
      assert.equal(failure.code, code, "Numeric business codes require the original known dialect");
    }
    // https://platform.claude.com/docs/en/api/rate-limits#reaching-your-spend-cap
    for (const [payload, code, reason] of [
      [
        {
          error: {
            type: "rate_limit_error",
            details: { error_code: "enforced_spend_limit_reached" },
          },
        },
        "QUOTA",
        "quota",
      ],
      [{ error: { code: "usage_not_included" } }, "AUTH", "authentication"],
    ]) {
      const failure = await f.classifyResponse(jsonResponse(payload));
      assert.equal(failure.code, code);
      assert.equal(failure.reason, reason);
    }
    const prefix = '{"error":{"code":"insufficient_quota"},"pad":"',
      suffix = '"}';
    const fragmentedBytes = encoder.encode(prefix + "x".repeat(1500) + suffix);
    let chunks = 0;
    assert.ok(fragmentedBytes.byteLength > 1024 && fragmentedBytes.byteLength < 2048);
    const fragmented = new ReadableStream({
      pull(controller) {
        controller.enqueue(fragmentedBytes.subarray(chunks, chunks + 1));
        chunks += 1;
        if (chunks === fragmentedBytes.byteLength) controller.close();
      },
      cancel() {
        assert.fail("Complete bounded one-byte JSON must reach its original EOF");
      },
    });
    const fragmentedFailure = await f.classifyResponse(new Response(fragmented, { status: 429 }));
    assert.equal(fragmentedFailure.code, "QUOTA");
    assert.equal(chunks, fragmentedBytes.byteLength);
    assert.equal(fragmented.locked, false);
    const exact = prefix + "x".repeat(65_536 - encoder.encode(prefix + suffix).byteLength) + suffix;
    assert.equal(encoder.encode(exact).byteLength, 65_536);
    assert.equal((await f.classifyResponse(new Response(exact, { status: 429 }))).code, "QUOTA");
    let cancelled = 0;
    const oversized = prefix + "界".repeat(22_000) + suffix;
    assert.ok(oversized.length < 65_536 && encoder.encode(oversized).byteLength > 65_536);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(oversized));
      },
      cancel() {
        cancelled += 1;
      },
    });
    assert.equal(
      (await f.classifyResponse(new Response(body, { status: 429 }))).code,
      "RATE_LIMIT",
    );
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
    for (const invalid of [
      JSON.stringify(quota).slice(0, -1),
      new Uint8Array([
        ...encoder.encode('{"error":{"code":"insufficient_quota"},"x":"'),
        255,
        ...encoder.encode('"}'),
      ]),
    ]) {
      assert.equal(
        (await f.classifyResponse(new Response(invalid, { status: 429 }))).code,
        "RATE_LIMIT",
      );
    }
    assert.equal(f.parseRetryAfter("601"), 601_000);
    assert.equal(f.parseRetryAfter(new Date(epoch + 601_000).toUTCString()), 601_000);
    for (const invalid of [null, "", " ", "-1", "1.5", "1e3", "not-a-date"])
      assert.equal(f.parseRetryAfter(invalid), undefined);
    const unbounded = await f.classifyResponse(
      jsonResponse({}, 429, { "retry-after": "9007199254740992" }),
    );
    assert.equal(unbounded.retryAfterUnbounded, true);
    assert.equal(unbounded.retryAfterMs, undefined);
    assert.equal(f.time.pending, 0);
  },
);

test("DDD34 S1a resolves HTTP dates at the full RFC850 cutoff and across centuries", async () => {
  const startAt = Date.UTC(2026, 11, 2, 14, 30);
  const f = await fixture(startAt);
  const cutoff = Date.UTC(2076, 11, 2, 14, 30);
  assert.equal(f.parseRetryAfter("Wednesday, 02-Dec-76 14:29:59 GMT"), cutoff - startAt - 1000);
  assert.equal(f.parseRetryAfter("Wednesday, 02-Dec-76 14:30:00 GMT"), cutoff - startAt);
  assert.equal(f.parseRetryAfter("Thursday, 02-Dec-76 14:30:01 GMT"), 0);

  await f.time.advance(Date.UTC(2099, 11, 31, 23, 59, 59) - startAt);
  assert.equal(f.parseRetryAfter("Friday, 01-Jan-00 00:00:00 GMT"), 1000);
  assert.equal(f.parseRetryAfter("Fri, 01 Jan 2100 00:00:00 GMT"), 1000);
  assert.equal(f.parseRetryAfter("Fri Jan  1 00:00:00 2100"), 1000);
  assert.equal(f.parseRetryAfter("1"), 1000);
  assert.equal(f.time.pending, 0);
});

test(
  "DDD34 S1a retries transient responses but never shortens long or unbounded server cooldown",
  { timeout: 5000 },
  async () => {
    const f = await fixture();
    for (const [businessCode, code, reason] of [
      [1308, "QUOTA", "quota"],
      [1309, "QUOTA", "expired"],
      [1311, "AUTH", "authentication"],
    ]) {
      const run = attempts(f, jsonResponse({ error: { code: businessCode } }), { bound: glmBound });
      await run.outcome.promise;
      assert.equal(run.calls.length, 1);
      assert.equal(run.outcome.error.code, code);
      assert.equal(run.outcome.error.reason, reason);
      assert.equal(f.time.pending, 0);
    }
    const transient = attempts(
      f,
      (count) =>
        count === 1
          ? jsonResponse({ error: { code: "1302" } }, 429, { "retry-after": "1" })
          : count === 2
            ? jsonResponse({ error: { code: "1305" } }, 503, { "retry-after": "2" })
            : new Response("RAM OK"),
      { bound: glmBound },
    );
    await f.time.advance(999);
    assert.equal(transient.calls.length, 1);
    await f.time.advance(1);
    assert.equal(transient.calls.length, 2);
    await f.time.advance(1999);
    assert.equal(transient.calls.length, 2);
    await f.time.advance(1);
    await transient.outcome.promise;
    assert.equal(transient.calls.length, 3);
    assert.equal(transient.outcome.error, undefined);
    assert.equal(await transient.outcome.result.text(), "RAM OK");
    const started = f.time.now();
    const long = attempts(f, (count) =>
      count === 1 ? jsonResponse({}, 429, { "retry-after": "601" }) : new Response("done"),
    );
    await f.time.advance(300_000);
    assert.equal(long.calls.length, 1);
    await f.time.advance(300_999);
    assert.equal(long.calls.length, 1);
    await f.time.advance(1);
    await long.outcome.promise;
    assert.equal(long.calls[1] - started, 601_000);
    assert.equal(await long.outcome.result.text(), "done");
    assert.ok(f.time.delays.every((ms) => ms <= 30_000));
    const huge = attempts(f, jsonResponse({}, 503, { "retry-after": "9007199254740992" }));
    await huge.outcome.promise;
    assert.equal(huge.calls.length, 1);
    assert.equal(huge.outcome.error.retryAfterUnbounded, true);
    const owner = new AbortController(),
      reason = new Error("RAM cancellation during long cooldown");
    const cancelled = attempts(f, jsonResponse({}, 429, { "retry-after": "601" }), {
      signal: owner.signal,
    });
    await f.time.advance(30_000);
    owner.abort(reason);
    await cancelled.outcome.promise;
    assert.equal(cancelled.outcome.error, reason);
    assert.equal(cancelled.calls.length, 1);
    assert.equal(f.time.pending, 0);
  },
);

test("DDD34 provider retry reaches the original capacity deadline without shortening group cooldown", async () => {
  const f = await fixture();
  const capacity = capacityReference(f, bound);
  const run = attempts(f, jsonResponse({}, 429, { "retry-after": "601" }), { capacity });
  await f.time.advance(0);
  const waiting = capacity.owner.snapshot();
  assert.equal(waiting.requests.length, 1);
  assert.equal(waiting.requests[0].phase, "queued");
  assert.equal(waiting.requests[0].deadlineMonoMs, 120_000);
  assert.equal(waiting.groups[0].cooldown.notBeforeMonoMs, 601_000);
  assert.equal(waiting.bodies.count, 1);
  await f.time.advance(119_999);
  assert.equal(run.outcome.settled, false);
  await f.time.advance(1);
  await run.outcome.promise;
  assert.equal(run.outcome.error.code, "TIMEOUT");
  assert.deepEqual(run.calls, [f.time.now() - 120_000]);
  const expired = capacity.owner.snapshot();
  assert.equal(expired.requests.length, 0);
  assert.equal(expired.groups[0].cooldown.notBeforeMonoMs, 601_000);
  assert.equal(expired.bodies.count, 0);
  assert.equal(f.time.pending, 0);
});

test("DDD34 provider retry measures delay-seconds from headers across a slow error body", async () => {
  for (const status of [503, 500]) {
    const f = await fixture();
    let writer;
    const body = new ReadableStream({ start: (controller) => (writer = controller) });
    const started = f.time.now();
    const run = attempts(f, (count) =>
      count === 1
        ? new Response(body, { status, headers: { "retry-after": "3" } })
        : new Response("RAM OK"),
    );
    await f.time.advance(2_000);
    assert.deepEqual(run.calls, [started]);
    writer.enqueue(encoder.encode("{}"));
    writer.close();
    await f.time.advance(999);
    assert.deepEqual(run.calls, [started]);
    await f.time.advance(1);
    await run.outcome.promise;
    assert.deepEqual(run.calls, [started, started + 3_000]);
    assert.equal(await run.outcome.result.text(), "RAM OK");
    assert.equal(f.time.pending, 0);
  }
});

test("DDD34 ordinary retry delay respects the deadline and leaves the shared queue available", async () => {
  const f = await fixture();
  const capacity = capacityReference(f, bound);
  const ordinary = attempts(f, jsonResponse({}, 500, { "retry-after": "601" }), { capacity });
  await f.time.advance(0);
  assert.equal(capacity.owner.snapshot().requests.length, 0);
  await f.time.advance(10);
  const now = f.time.now();
  const sibling = attempts(f, new Response("RAM sibling"), { capacity });
  await f.time.advance(0);
  await sibling.outcome.promise;
  assert.deepEqual(sibling.calls, [now]);
  assert.equal(await sibling.outcome.result.text(), "RAM sibling");
  assert.equal(ordinary.outcome.settled, false);
  await f.time.advance(119_990);
  await ordinary.outcome.promise;
  assert.equal(ordinary.outcome.error.code, "TIMEOUT");
  assert.deepEqual(ordinary.calls, [now - 10]);
  assert.equal(capacity.owner.snapshot().bodies.count, 0);
  assert.equal(f.time.pending, 0);
});

test(
  "DDD34 S1a retains original delayed read and cancel responsibility and never retries unknown closure",
  { timeout: 5000 },
  async () => {
    const f = await fixture();
    const read = deferred(),
      close = deferred(),
      entered = deferred();
    let cancelled = 0,
      released = 0;
    // Deliberately non-cooperating RAM reader: abort does not resolve its original read.
    const response = {
      ok: false,
      status: 429,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read() {
            entered.resolve();
            return read.promise;
          },
          cancel() {
            cancelled += 1;
            return close.promise;
          },
          releaseLock() {
            released += 1;
          },
        }),
      },
    };
    const controller = new AbortController(),
      reason = new Error("RAM original abort reason");
    const run = attempts(f, response, { signal: controller.signal });
    await entered.promise;
    controller.abort(reason);
    await flush();
    assert.equal(cancelled, 1);
    assert.equal(run.outcome.settled, false);
    close.resolve();
    await flush();
    assert.equal(
      run.outcome.settled,
      false,
      "Confirmed cancel cannot invent completion of original pending read",
    );
    read.resolve({ done: true, value: undefined });
    await run.outcome.promise;
    assert.equal(run.outcome.error, reason);
    assert.equal(released, 1);
    assert.equal(run.calls.length, 1);

    const cancelGate = deferred(),
      cancelEntered = deferred();
    let rawRead = 0,
      cancelCalls = 0,
      unlocks = 0;
    const overflow = {
      ok: false,
      status: 429,
      headers: new Headers(),
      body: {
        getReader: () => ({
          async read() {
            rawRead += 1;
            return { done: false, value: new Uint8Array(65_537) };
          },
          cancel() {
            cancelCalls += 1;
            cancelEntered.resolve();
            return cancelGate.promise;
          },
          releaseLock() {
            unlocks += 1;
          },
        }),
      },
    };
    const unknown = attempts(f, overflow);
    await cancelEntered.promise;
    await flush();
    assert.equal(unknown.outcome.settled, false);
    assert.equal(unknown.calls.length, 1);
    const originalFailure = new Error("SECRET_READER_CLOSE_FAILURE");
    cancelGate.reject(originalFailure);
    await unknown.outcome.promise;
    assert.ok(unknown.outcome.error instanceof f.ModelErrorBodyFailure);
    assert.equal(unknown.outcome.error.code, "TRANSPORT");
    assert.ok(!unknown.outcome.error.message.includes("SECRET_READER_CLOSE_FAILURE"));
    const settlement = unknown.outcome.error.settle();
    assert.equal(unknown.outcome.error.settle(), settlement);
    await settlement.catch(() => undefined);
    assert.equal(unknown.calls.length, 1);
    assert.equal(cancelCalls, 1);
    assert.equal(rawRead, 1);
    assert.ok(unlocks <= 1);

    const brokenBody = new ReadableStream({
      start(source) {
        source.error(new Error("SECRET_ORIGINAL_READ_FAILURE"));
      },
    });
    const broken = attempts(f, new Response(brokenBody, { status: 503 }));
    await broken.outcome.promise;
    assert.ok(broken.outcome.error instanceof f.ModelErrorBodyFailure);
    assert.ok(!broken.outcome.error.message.includes("SECRET_ORIGINAL_READ_FAILURE"));
    assert.equal(broken.calls.length, 1);
    await broken.outcome.error.settle().catch(() => undefined);
    assert.equal(f.time.pending, 0);
  },
);
