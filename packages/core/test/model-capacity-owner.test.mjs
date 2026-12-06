// DDD34 S2 owner: real configuration, registry, ledger and admission owner.
// Only fixed source/compiler/Zod reads. Time and scheduling are bounded RAM values;
// real AbortController is used, with no fetch, tool, daemon, product IO or cleanup.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sourceNames = [
  "capacity-owner",
  "capacity-admission",
  "capacity-registry",
  "capacity-window",
  "capacity-config",
  "model-endpoint",
  "types",
  "capacity-adaptive",
  "capacity-body",
  "capacity-state",
  "capacity-probe",
  "capacity-view",
  "request-log-observer",
  "request-log",
  "usage-tokens",
  "budget-usage",
  "capacity-request-state",
];
const sourceUrl = (name) => new URL(`../src/model/${name}.ts`, import.meta.url).href;
const allowed = new Set(sourceNames.map(sourceUrl));
const deny = () =>
  assert.fail("S2 owner attempted unreviewed import, real timing or external work");
const context = createContext(
  {
    Error,
    TypeError,
    RangeError,
    URL,
    AbortController,
    AbortSignal,
    DOMException,
    performance: Object.freeze({ now: deny }),
    fetch: deny,
    setTimeout: deny,
    clearTimeout: deny,
    setInterval: deny,
  },
  { codeGeneration: { strings: false, wasm: false } },
);
const cache = new Map([
  [
    "zod",
    new SyntheticModule(
      ["z"],
      function () {
        this.setExport("z", z);
      },
      { context, identifier: "zod" },
    ),
  ],
]);
for (const [name, values] of [
  ["node:crypto", { createHash, randomUUID: deny }],
  ["node:fs/promises", { open: deny, rename: deny }],
  ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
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
  assert.ok(allowed.has(url), `Unreviewed S2 owner source: ${url}`);
  const source = readFileSync(new URL(url), "utf8");
  assert.ok(source.length < 64 * 1024, "bounded source input");
  const module = new SourceTextModule(
    ts.transpileModule(source, {
      fileName: url,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
    { context, identifier: url, importModuleDynamically: deny },
  );
  cache.set(url, module);
  return module;
};
const entry = new SourceTextModule(
  [
    `export { ModelCapacityOwner } from "${sourceUrl("capacity-owner")}";`,
    `export { resolveCapacityConfig } from "${sourceUrl("capacity-config")}";`,
    `export { ModelFailure } from "${sourceUrl("types")}";`,
  ].join("\n"),
  { context, identifier: "ram:///capacity-owner-entry.js", importModuleDynamically: deny },
);
await entry.link((specifier, parent) =>
  load(
    specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
      : specifier,
  ),
);
await entry.evaluate({ timeout: 1_000 });
assert.equal(cache.size, sourceNames.length + 4, "actual fixed production closure plus Zod");
assert.equal(context.process, undefined);
const { ModelCapacityOwner, resolveCapacityConfig, ModelFailure } = entry.namespace;
const flush = async () => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};
function observe(promise) {
  const result = { status: "pending" };
  promise.then(
    (value) => {
      result.status = "fulfilled";
      result.value = value;
    },
    (error) => {
      result.status = "rejected";
      result.error = error;
    },
  );
  return result;
}
function rejected(result, code) {
  assert.equal(result.status, "rejected");
  assert.ok(result.error instanceof ModelFailure);
  assert.equal(result.error.code, code);
}
function fulfilled(result) {
  assert.equal(result.status, "fulfilled");
  return result.value;
}
function ramClock() {
  let current = 0,
    nextId = 0,
    callbacks = 0,
    invalid = false;
  const pending = new Map(),
    delays = [];
  return {
    now: () => (invalid ? NaN : current),
    invalidate: (value) => {
      invalid = value;
    },
    schedule(callback, delay) {
      assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 30_000, "bounded timer slice");
      assert.ok(delays.length < 128, "finite scheduling budget");
      assert.equal(pending.size, 0, "owner has at most one scheduled wake");
      const id = ++nextId;
      pending.set(id, { at: current + delay, callback });
      delays.push(delay);
      return () => {
        pending.delete(id);
      };
    },
    async advance(target) {
      assert.ok(target >= current && target <= 180_000, "finite monotonic RAM clock");
      for (;;) {
        const due = [...pending].find(([, value]) => value.at <= target);
        if (due === undefined) break;
        assert.ok(++callbacks <= 128, "finite timer callback budget");
        const [id, value] = due;
        pending.delete(id);
        current = value.at;
        value.callback();
        await flush();
      }
      current = target;
      await flush();
    },
    pending,
    delays,
  };
}
const group = (patch = {}) => ({
  scope: "account",
  max_concurrency: 1,
  source_kind: "user",
  source: "Declared test account capacity",
  observed_at: "2026-10-11",
  ...patch,
});
function config(groups, options = {}, extraModels = {}) {
  const names = Object.keys(groups);
  return resolveCapacityConfig(
    { groups, ...options },
    Object.fromEntries(
      names.map((name) => [
        name,
        {
          base_url: "https://capacity.example/v1",
          capacity_groups: [name],
        },
      ]),
    ),
    { ...Object.fromEntries(names.map((name) => [name, { provider: name }])), ...extraModels },
  );
}
function fixture(groups, options = {}, extraModels = {}) {
  const clock = ramClock(),
    owner = new ModelCapacityOwner(clock);
  owner.apply(1, config(groups, options, extraModels));
  return { owner, clock };
}
const directory = Object.freeze({ kind: "token-free" });
const request = (owner, name, options = {}) =>
  owner.createRequest(owner.bind({ kind: "model", name }), {
    demand: directory,
    purpose: "conversation",
    ...options,
  });

test("S2 owner preserves overlapping FIFO, permits independent progress and atomically respects the global 64 limit", async () => {
  const { owner, clock } = fixture(
    { a: group(), b: group(), c: group() },
    {},
    {
      ab: { provider: "a", capacity_groups: ["b"] },
    },
  );
  const holdingB = await owner.acquire(request(owner, "b"));
  assert.equal(owner.markSent(holdingB), true);
  const ab = observe(owner.acquire(request(owner, "ab")));
  const laterA = observe(owner.acquire(request(owner, "a")));
  const independentC = observe(owner.acquire(request(owner, "c")));
  await flush();
  assert.equal(ab.status, "pending");
  assert.equal(laterA.status, "pending", "later shared A cannot bypass the earlier AB request");
  const c = fulfilled(independentC);
  assert.equal(owner.refundUnsent(c), true);
  assert.equal(owner.finish(holdingB), true);
  await flush();
  const both = fulfilled(ab);
  assert.equal(laterA.status, "pending", "the AB grant owns both groups together");
  assert.equal(owner.markSent(both), true);
  assert.throws(() => owner.finish(both, { input: -1, output: 0 }), RangeError);
  await flush();
  assert.equal(laterA.status, "pending", "invalid usage must not partially settle groups");
  assert.equal(owner.finish(both, { input: 0, output: 0 }), true);
  await flush();
  assert.equal(owner.refundUnsent(fulfilled(laterA)), true);
  assert.equal(owner.hasActiveWork, false);
  owner.close();
  await owner.drain();
  assert.equal(clock.pending.size, 0);

  const many = fixture(
    { a: group(), b: group(), c: group(), d: group({ max_concurrency: 64 }), e: group() },
    {},
    {
      ab: { provider: "a", capacity_groups: ["b"] },
    },
  );
  const held = [];
  for (let i = 0; i < 62; i += 1) held.push(await many.owner.acquire(request(many.owner, "d")));
  const b = await many.owner.acquire(request(many.owner, "b"));
  const cancelAB = new AbortController();
  const blockedAB = observe(
    many.owner.acquire(request(many.owner, "ab", { signal: cancelAB.signal })),
  );
  const sixtyFourth = observe(many.owner.acquire(request(many.owner, "c")));
  await flush();
  const c64 = fulfilled(sixtyFourth);
  assert.equal(
    blockedAB.status,
    "pending",
    "blocked multi-group request does not reserve a global slot",
  );
  const sixtyFifth = observe(many.owner.acquire(request(many.owner, "e")));
  await flush();
  assert.equal(sixtyFifth.status, "pending", "independent groups still share the global cap");
  assert.equal(many.owner.refundUnsent(c64), true);
  await flush();
  const e = fulfilled(sixtyFifth);
  cancelAB.abort();
  await flush();
  rejected(blockedAB, "TIMEOUT");
  assert.equal(many.owner.refundUnsent(e), true);
  const a = await many.owner.acquire(request(many.owner, "a"));
  assert.equal(many.owner.refundUnsent(a), true, "cancelled AB leaves no partial A hold");
  for (const attempt of [...held, b]) assert.equal(many.owner.refundUnsent(attempt), true);
  many.owner.close();
  await many.owner.drain();
  assert.equal(many.owner.hasActiveWork, false);
  assert.equal(many.clock.pending.size, 0);
});

test("S2 owner bounds total waiters and attributes child requests to their original root before session fallback", async () => {
  const { owner, clock } = fixture(
    { a: group() },
    { max_pending: 4, max_pending_per_principal: 2 },
  );
  const holder = await owner.acquire(request(owner, "a"));
  assert.equal(owner.markSent(holder), true);
  const queued = ["s1", "s2"].map((sessionId) =>
    observe(
      owner.acquire(
        request(owner, "a", {
          purpose: "subtask",
          rootTaskId: "root-1",
          sessionId,
        }),
      ),
    ),
  );
  const sameRoot = observe(
    owner.acquire(
      request(owner, "a", { purpose: "subtask", rootTaskId: "root-1", sessionId: "s3" }),
    ),
  );
  const otherRoot = observe(
    owner.acquire(request(owner, "a", { rootTaskId: "root-2", sessionId: "s1" })),
  );
  const sessionOnly = observe(owner.acquire(request(owner, "a", { sessionId: "s1" })));
  const totalFull = observe(owner.acquire(request(owner, "a", { rootTaskId: "root-3" })));
  await flush();
  rejected(sameRoot, "RATE_LIMIT");
  rejected(totalFull, "RATE_LIMIT");
  for (const item of [...queued, otherRoot, sessionOnly]) assert.equal(item.status, "pending");
  owner.close();
  await flush();
  for (const item of [...queued, otherRoot, sessionOnly]) rejected(item, "INVALID");
  assert.equal(holder.signal.aborted, true);
  assert.equal(owner.hasActiveWork, true);
  assert.equal(owner.finish(holder), true);
  await owner.drain();
  assert.equal(owner.hasActiveWork, false);
  assert.equal(clock.pending.size, 0);
});

test("S2 owner cancellation and close preserve sent physical ownership until the original finish", async () => {
  const { owner, clock } = fixture({ a: group(), b: group() });
  const holder = await owner.acquire(request(owner, "a"));
  assert.equal(owner.markSent(holder), true);
  const queuedSignal = new AbortController();
  const queued = observe(owner.acquire(request(owner, "a", { signal: queuedSignal.signal })));
  queuedSignal.abort();
  await flush();
  rejected(queued, "TIMEOUT");
  assert.equal(owner.finish(holder), true);

  const beforeSend = new AbortController();
  const unsent = await owner.acquire(request(owner, "a", { signal: beforeSend.signal }));
  beforeSend.abort();
  await flush();
  assert.equal(unsent.signal.aborted, true);
  assert.equal(owner.markSent(unsent), false);
  assert.equal(owner.refundUnsent(unsent), false, "cancel already refunded this unsent grant");
  assert.equal(owner.hasActiveWork, false);

  const afterSend = new AbortController();
  const originalRequest = request(owner, "a", { signal: afterSend.signal });
  const sent = await owner.acquire(originalRequest);
  assert.equal(owner.markSent(sent), true);
  const duplicate = observe(owner.acquire(originalRequest));
  afterSend.abort();
  await flush();
  rejected(duplicate, "INVALID");
  assert.equal(sent.signal.aborted, true);
  assert.equal(
    owner.hasActiveWork,
    true,
    "business cancellation cannot release a physical request",
  );
  const follower = observe(owner.acquire(request(owner, "a")));
  const b = await owner.acquire(request(owner, "b"));
  const drain = observe(owner.drain());
  await flush();
  assert.equal(follower.status, "pending");
  assert.equal(drain.status, "pending");
  assert.equal(owner.markSent({ ...sent }), false);
  assert.equal(owner.finish({ ...sent }), false);
  owner.close();
  owner.close();
  await flush();
  rejected(follower, "INVALID");
  assert.equal(b.signal.aborted, true);
  assert.equal(owner.refundUnsent(b), false);
  assert.equal(owner.hasActiveWork, true);
  assert.equal(drain.status, "pending", "close does not fake physical completion");
  assert.throws(() => request(owner, "a"), ModelFailure);
  const closedAcquire = observe(owner.acquire(originalRequest));
  await flush();
  rejected(closedAcquire, "INVALID");
  assert.equal(owner.finish(sent), true);
  assert.equal(owner.finish(sent), false);
  await flush();
  fulfilled(drain);
  assert.equal(owner.hasActiveWork, false);
  assert.equal(clock.pending.size, 0);
});

test("S2 owner retains the original admission deadline, slices long waits and invalidates removed-group queues without dropping active work", async () => {
  const first = fixture({ a: group({ rpm: 2 }) }, { max_wait_ms: 1_000 });
  const retryRequest = request(first.owner, "a", { deadline: 4_000 });
  const initial = await first.owner.acquire(retryRequest);
  assert.equal(first.owner.markSent(initial), true);
  assert.equal(first.owner.finish(initial), true);
  await first.clock.advance(700);
  const retry = observe(first.owner.acquire(retryRequest));
  await flush();
  assert.equal(retry.status, "pending");
  await first.clock.advance(999);
  assert.equal(retry.status, "pending");
  await first.clock.advance(1_000);
  rejected(retry, "TIMEOUT");
  first.owner.close();
  await first.owner.drain();
  assert.equal(first.clock.pending.size, 0);

  const long = fixture({ a: group({ rpm: 1 }) });
  const paced = request(long.owner, "a", { deadline: 90_000 });
  const attempt = await long.owner.acquire(paced);
  assert.equal(long.owner.markSent(attempt), true);
  assert.equal(long.owner.finish(attempt), true);
  const wait = observe(long.owner.acquire(paced));
  await long.clock.advance(60_999);
  assert.equal(wait.status, "pending");
  await long.clock.advance(61_000);
  assert.equal(long.owner.refundUnsent(fulfilled(wait)), true);
  assert.ok(long.clock.delays.includes(30_000), "long waits use bounded slices");
  assert.ok(long.clock.delays.length <= 5, "no busy polling while awaiting the rate window");
  long.owner.close();
  await long.owner.drain();
  assert.equal(long.clock.pending.size, 0);

  const changed = fixture({ a: group() });
  const oldRequest = request(changed.owner, "a");
  const oldActive = await changed.owner.acquire(oldRequest);
  assert.equal(changed.owner.markSent(oldActive), true);
  const waitingOld = observe(changed.owner.acquire(request(changed.owner, "a")));
  changed.owner.apply(2, config({ b: group() }));
  await flush();
  rejected(waitingOld, "INVALID");
  const stale = observe(changed.owner.acquire(oldRequest));
  await flush();
  rejected(stale, "INVALID");
  assert.equal(oldActive.signal.aborted, false, "configuration removal does not cancel sent work");
  assert.equal(changed.owner.hasActiveWork, true);
  const current = await changed.owner.acquire(request(changed.owner, "b"));
  assert.equal(changed.owner.refundUnsent(current), true);
  assert.equal(changed.owner.finish(oldActive), true);
  changed.owner.close();
  await changed.owner.drain();
  assert.equal(changed.owner.hasActiveWork, false);
  assert.equal(changed.clock.pending.size, 0);
});

test("WIKI117 foreground interest preserves group order and bounded memory fairness", async () => {
  const mixed = fixture(
    { a: group(), b: group() },
    {},
    {
      ab: { provider: "a", capacity_groups: ["b"] },
    },
  );
  const bHolder = await mixed.owner.acquire(request(mixed.owner, "b"));
  assert.equal(mixed.owner.markSent(bHolder), true);
  const memoryAB = observe(
    mixed.owner.acquire(
      request(mixed.owner, "ab", {
        purpose: "memory",
        taskId: "old-task",
        rootTaskId: "old-root",
      }),
    ),
  );
  const memoryB = observe(mixed.owner.acquire(request(mixed.owner, "b", { purpose: "memory" })));
  const interest = mixed.owner.beginForeground();
  interest.attach("user-task");
  mixed.owner.noteForegroundBinding("user-task", mixed.owner.bind({ kind: "model", name: "a" }));
  const user = observe(
    mixed.owner.acquire(
      request(mixed.owner, "a", {
        purpose: "conversation",
        taskId: "user-task",
        rootTaskId: "user-task",
      }),
    ),
  );
  await flush();
  assert.equal(memoryAB.status, "pending");
  assert.equal(memoryB.status, "pending", "later background cannot pass an older overlapping job");
  const userAttempt = fulfilled(user);
  assert.equal(mixed.owner.markSent(userAttempt), true);
  assert.equal(mixed.owner.finish(userAttempt), true);
  assert.equal(mixed.owner.finish(bHolder), true);
  await flush();
  assert.equal(memoryAB.status, "pending", "the original task still has interest during tool work");
  assert.equal(memoryB.status, "pending");
  interest.release();
  await flush();
  assert.equal(mixed.owner.refundUnsent(fulfilled(memoryAB)), true);
  await flush();
  assert.equal(mixed.owner.refundUnsent(fulfilled(memoryB)), true);
  mixed.owner.close();
  await mixed.owner.drain();
  assert.equal(mixed.clock.pending.size, 0);

  const bounded = fixture({ a: group(), b: group() });
  const foreground = bounded.owner.beginForeground();
  foreground.attach("active");
  bounded.owner.noteForegroundBinding("active", bounded.owner.bind({ kind: "model", name: "a" }));
  const waiting = observe(
    bounded.owner.acquire(request(bounded.owner, "a", { purpose: "memory" })),
  );
  const snapshot = bounded.owner.snapshot();
  assert.equal(snapshot.status, "ready");
  assert.equal(snapshot.requests.length, 1);
  assert.equal(snapshot.requests[0].phase, "queued");
  assert.equal(snapshot.requests[0].context.purpose, "memory");
  const other = await bounded.owner.acquire(request(bounded.owner, "b", { purpose: "memory" }));
  assert.equal(bounded.owner.refundUnsent(other), true, "unrelated known group is not paused");
  for (let i = 0; i < 8; i += 1) {
    const next = await bounded.owner.acquire(
      request(bounded.owner, "a", {
        purpose: "conversation",
        taskId: "active",
        rootTaskId: "active",
      }),
    );
    assert.equal(bounded.owner.markSent(next), true);
    assert.equal(bounded.owner.finish(next), true);
  }
  await flush();
  assert.equal(
    bounded.owner.refundUnsent(fulfilled(waiting)),
    true,
    "eight grants bound bypasses even with a frozen clock",
  );
  foreground.release();
  bounded.owner.close();
  await bounded.owner.drain();
  assert.equal(bounded.clock.pending.size, 0);

  const timed = fixture({ a: group() });
  const active = timed.owner.beginForeground();
  active.attach("active");
  timed.owner.noteForegroundBinding("active", timed.owner.bind({ kind: "model", name: "a" }));
  const expires = observe(
    timed.owner.acquire(
      request(timed.owner, "a", {
        purpose: "memory",
        deadline: 5_000,
      }),
    ),
  );
  await timed.clock.advance(5_000);
  rejected(expires, "TIMEOUT");
  active.release();
  timed.owner.close();
  await timed.owner.drain();
  assert.equal(timed.clock.pending.size, 0);

  const held = fixture({ a: group() });
  const original = request(held.owner, "a", { purpose: "memory" });
  const unsent = await held.owner.acquire(original);
  const later = held.owner.beginForeground();
  later.attach("user");
  held.owner.noteForegroundBinding("user", held.owner.bind({ kind: "model", name: "a" }));
  assert.equal(unsent.signal.aborted, true);
  assert.equal(held.owner.markSent(unsent), false);
  const again = observe(held.owner.acquire(original));
  await flush();
  assert.equal(again.status, "pending");
  later.release();
  await flush();
  const sent = fulfilled(again);
  assert.equal(held.owner.markSent(sent), true);
  const lateInterest = held.owner.beginForeground();
  assert.equal(sent.signal.aborted, false, "already-sent work is not preempted");
  assert.equal(held.owner.finish(sent), true);
  lateInterest.release();
  held.owner.close();
  await held.owner.drain();
  assert.equal(held.clock.pending.size, 0);
});

test("WIKI117 concurrent bindings remain unknown and overflow falls back to FIFO", async () => {
  const concurrent = fixture({ a: group(), b: group(), c: group() });
  const user = concurrent.owner.beginForeground();
  user.attach("active");
  concurrent.owner.noteForegroundBinding(
    "active",
    concurrent.owner.bind({ kind: "model", name: "a" }),
  );
  const first = concurrent.owner.beginForegroundBinding("active");
  const second = concurrent.owner.beginForegroundBinding("active");
  assert.ok(first);
  assert.ok(second);
  const other = observe(
    concurrent.owner.acquire(request(concurrent.owner, "c", { purpose: "memory" })),
  );
  concurrent.owner.noteForegroundBinding(
    "active",
    concurrent.owner.bind({ kind: "model", name: "b" }),
  );
  first.release();
  await flush();
  assert.equal(other.status, "pending", "the second bind still has unknown capacity");
  second.release();
  await flush();
  assert.equal(concurrent.owner.refundUnsent(fulfilled(other)), true);
  user.release();
  concurrent.owner.close();
  await concurrent.owner.drain();
  assert.equal(concurrent.clock.pending.size, 0);

  const overflow = fixture({ a: group() });
  const interests = Array.from({ length: 1088 }, () => overflow.owner.beginForeground());
  const extra = overflow.owner.beginForeground();
  extra.attach("extra");
  const holding = await overflow.owner.acquire(request(overflow.owner, "a", { purpose: "memory" }));
  assert.equal(overflow.owner.markSent(holding), true);
  const memory = observe(
    overflow.owner.acquire(request(overflow.owner, "a", { purpose: "memory" })),
  );
  const foreground = observe(
    overflow.owner.acquire(request(overflow.owner, "a", { taskId: "extra" })),
  );
  assert.equal(overflow.owner.finish(holding), true);
  await flush();
  assert.equal(foreground.status, "pending", "FIFO remains intact during overflow");
  assert.equal(overflow.owner.refundUnsent(fulfilled(memory)), true);
  await flush();
  assert.equal(overflow.owner.refundUnsent(fulfilled(foreground)), true);
  extra.release();
  extra.release();
  for (const interest of interests) interest.release();
  overflow.owner.close();
  await overflow.owner.drain();
  assert.equal(overflow.clock.pending.size, 0);
});

test("WIKI117 a failed clock retires unsent holds without claiming sent work", async () => {
  const bad = fixture({ a: group(), b: group() });
  const held = await bad.owner.acquire(request(bad.owner, "a", { purpose: "memory" }));
  const waiting = observe(bad.owner.acquire(request(bad.owner, "a", { purpose: "memory" })));
  const sent = await bad.owner.acquire(request(bad.owner, "b"));
  assert.equal(bad.owner.markSent(sent), true);
  bad.clock.invalidate(true);
  assert.throws(() => bad.owner.snapshot(), RangeError);
  const interest = bad.owner.beginForeground();
  await flush();
  rejected(waiting, "INVALID");
  assert.equal(held.signal.aborted, true);
  assert.equal(bad.owner.markSent(held), false);
  assert.equal(sent.signal.aborted, false, "sent physical work stays owned");
  bad.clock.invalidate(false);
  interest.release();
  assert.equal(bad.owner.finish(sent), true);
  bad.owner.close();
  await bad.owner.drain();
  assert.equal(bad.clock.pending.size, 0);
});
