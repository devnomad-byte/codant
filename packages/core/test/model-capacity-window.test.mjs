// DDD34 S2b: real one-group ledger, finite numeric monotonic time, no product IO.
// Fixed source/compiler reads only; no imports, timers, model, daemon or cleanup in the VM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript");
assert.equal(ts.version, "5.9.3");
const source = readFileSync(new URL("../src/model/capacity-window.ts", import.meta.url), "utf8");
assert.ok(source.length < 32 * 1024);
const deny = () => assert.fail("S2b ledger must not import, schedule work or perform IO");
const context = createContext(
  {
    Error,
    TypeError,
    RangeError,
    fetch: deny,
    setTimeout: deny,
    setInterval: deny,
  },
  { codeGeneration: { strings: false, wasm: false } },
);
const module = new SourceTextModule(
  ts.transpileModule(source, {
    fileName: "capacity-window.ts",
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText,
  { context, identifier: "ram:///model/capacity-window.js", importModuleDynamically: deny },
);
await module.link(deny);
await module.evaluate({ timeout: 1_000 });
assert.equal(context.process, undefined);
const { CapacityWindow } = module.namespace;
const tokens = (input, output) => ({ kind: "tokens", input, output });
const directory = Object.freeze({ kind: "token-free" });
const unknown = Object.freeze({ kind: "unknown" });
const plain = (value) => ({ ...value });
const ready = (window, demand, now) =>
  assert.deepEqual(plain(window.query(demand, now)), { status: "ready" });
const waiting = (window, demand, now, retryAt) =>
  assert.deepEqual(plain(window.query(demand, now)), { status: "wait", retryAt });
function hold(window, demand, now) {
  const ticket = window.hold(demand, now);
  assert.ok(ticket, "a ready demand receives its original ticket");
  return ticket;
}

test("S2b RPM reservations refund only before send, pace dispatch and expire bounded second buckets", () => {
  const window = new CapacityWindow({ maxConcurrency: 2, rpm: 2 });
  const unsent = hold(window, tokens(10, 20), 0);
  assert.deepEqual(plain(window.snapshot(0)), {
    held: 1,
    sent: 0,
    rpmUsed: 0n,
    inputTokens: 10n,
    outputTokens: 20n,
    unknownRequests: 0n,
    bucketCount: 0,
    nextChangeMonoMs: null,
  });
  waiting(window, directory, 0, Infinity);
  assert.equal(window.finish(unsent, 0), false, "an unsent hold cannot settle as a response");
  assert.equal(window.refundUnsent(unsent), true);
  assert.equal(window.refundUnsent(unsent), false);
  assert.equal(window.snapshot(0).inputTokens + window.snapshot(0).outputTokens, 0n);
  assert.equal(window.snapshot(0).bucketCount, 0);
  ready(window, directory, 0);
  const first = hold(window, directory, 0);
  assert.equal(window.markSent(first, 0), true);
  assert.equal(window.markSent(first, 0), false);
  assert.equal(window.refundUnsent(first), false, "a sent RPM is not refundable");
  assert.equal(window.finish(first, 0), true);
  assert.equal(
    window.snapshot(0).unknownRequests,
    0n,
    "directory requests are explicitly token-free",
  );
  waiting(window, directory, 29_999, 30_000);
  const second = hold(window, directory, 30_000);
  assert.equal(window.markSent(second, 30_000), true);
  assert.equal(window.finish(second, 30_000), true);
  waiting(window, directory, 60_000, 61_000);
  assert.equal(window.snapshot(60_999).rpmUsed, 2n);
  ready(window, directory, 61_000);
  assert.equal(window.snapshot(61_000).rpmUsed, 1n);

  const buckets = new CapacityWindow({ maxConcurrency: 1 });
  for (let secondIndex = 0; secondIndex <= 60; secondIndex += 1) {
    const now = secondIndex * 1_000,
      ticket = hold(buckets, directory, now);
    assert.equal(buckets.markSent(ticket, now), true);
    assert.equal(buckets.finish(ticket, now), true);
    assert.equal(buckets.snapshot(now).bucketCount, secondIndex + 1);
  }
  assert.equal(buckets.snapshot(60_999).bucketCount, 61);
  assert.equal(buckets.snapshot(60_999).rpmUsed, 61n);
  assert.equal(buckets.snapshot(61_000).bucketCount, 60);
  const nextBucket = hold(buckets, directory, 61_000);
  assert.equal(buckets.markSent(nextBucket, 61_000), true);
  assert.equal(buckets.finish(nextBucket, 61_000), true);
  assert.equal(buckets.snapshot(61_000).bucketCount, 61);
  assert.equal(buckets.snapshot(120_000).rpmUsed, 2n);
  assert.equal(buckets.snapshot(120_999).bucketCount, 2);
  assert.equal(buckets.snapshot(121_000).bucketCount, 1);
  assert.equal(buckets.snapshot(122_000).bucketCount, 0);

  const highRate = new CapacityWindow({ maxConcurrency: 2, rpm: Number.MAX_SAFE_INTEGER });
  const highTicket = hold(highRate, directory, 100_000);
  assert.equal(highRate.markSent(highTicket, 100_000), true);
  assert.equal(highRate.finish(highTicket, 100_000), true);
  const next = highRate.query(directory, 100_000);
  assert.equal(next.status, "wait");
  assert.ok(
    next.retryAt > 100_000 && Number.isFinite(next.retryAt),
    "very high RPM still has a positive finite spacing",
  );
});

test("S2b active tokens survive long streams and complete or unknown usage settles exactly once", () => {
  const window = new CapacityWindow({ maxConcurrency: 4, tpm: 100, inputTpm: 60, outputTpm: 50 });
  const originalDemand = tokens(50, 40);
  const ticket = hold(window, originalDemand, 0);
  originalDemand.input = 0;
  originalDemand.output = 0;
  assert.equal(window.markSent(ticket, 0), true);
  assert.deepEqual(plain(window.snapshot(61_000)), {
    held: 0,
    sent: 1,
    rpmUsed: 0n,
    inputTokens: 50n,
    outputTokens: 40n,
    unknownRequests: 0n,
    bucketCount: 0,
    nextChangeMonoMs: null,
  });
  waiting(window, tokens(11, 0), 61_000, Infinity);
  assert.equal(window.finish(ticket, 70_000, { input: 20, output: 10 }), true);
  assert.deepEqual(plain(window.snapshot(70_000)), {
    held: 0,
    sent: 0,
    rpmUsed: 0n,
    inputTokens: 20n,
    outputTokens: 10n,
    unknownRequests: 0n,
    bucketCount: 1,
    nextChangeMonoMs: 131_000,
  });
  for (const demand of [tokens(41, 0), tokens(0, 41), tokens(40, 40)])
    waiting(window, demand, 70_000, 131_000);
  for (const demand of [tokens(61, 0), tokens(0, 51), tokens(60, 50)]) {
    assert.deepEqual(plain(window.query(demand, 70_000)), {
      status: "reject",
      reason: "request-too-large",
    });
    assert.equal(window.hold(demand, 70_000), undefined);
  }
  assert.equal(
    window.finish(ticket, 70_000, { input: 0, output: 0 }),
    false,
    "late usage cannot refund settled debt",
  );
  assert.equal(window.snapshot(130_999).inputTokens, 20n);
  assert.equal(window.snapshot(131_000).inputTokens, 0n);
  ready(window, tokens(60, 40), 131_000);

  const uncertain = new CapacityWindow({ maxConcurrency: 2, tpm: 800 });
  const incomplete = hold(uncertain, tokens(100, 200), 0);
  assert.equal(uncertain.markSent(incomplete, 0), true);
  assert.equal(uncertain.finish(incomplete, 61_000), true);
  assert.deepEqual(plain(uncertain.snapshot(61_000)), {
    held: 0,
    sent: 0,
    rpmUsed: 0n,
    inputTokens: 100n,
    outputTokens: 200n,
    unknownRequests: 1n,
    bucketCount: 1,
    nextChangeMonoMs: 122_000,
  });
  assert.equal(uncertain.finish(incomplete, 61_000, { input: 0, output: 0 }), false);
  assert.equal(uncertain.refundUnsent(incomplete), false);
  assert.equal(uncertain.snapshot(121_999).unknownRequests, 1n);
  assert.equal(uncertain.snapshot(122_000).unknownRequests, 0n);

  const overrun = new CapacityWindow({ maxConcurrency: 2, tpm: 100 });
  const exceeded = hold(overrun, tokens(10, 10), 0);
  assert.equal(overrun.markSent(exceeded, 0), true);
  assert.equal(overrun.finish(exceeded, 100, { input: 80, output: 70 }), true);
  waiting(overrun, tokens(1, 0), 100, 61_000);
  assert.equal(overrun.snapshot(100).inputTokens + overrun.snapshot(100).outputTokens, 150n);
  ready(overrun, directory, 100);
  assert.equal(overrun.finish(exceeded, 100, { input: 1, output: 1 }), false);
});

test("S2b unknown token demand never becomes zero, counters stay exact and tickets cap at 64", () => {
  for (const dimension of ["tpm", "inputTpm", "outputTpm"]) {
    const window = new CapacityWindow({ maxConcurrency: 1, [dimension]: 10 });
    assert.deepEqual(plain(window.query(unknown, 0)), {
      status: "reject",
      reason: "unknown-tokens",
    });
    assert.equal(window.hold(unknown, 0), undefined);
    const discovery = hold(window, directory, 0);
    assert.equal(window.markSent(discovery, 0), true);
    assert.equal(window.finish(discovery, 0), true);
    assert.equal(window.snapshot(0).unknownRequests, 0n);
    const zeroEstimate = hold(window, tokens(0, 0), 0);
    assert.equal(window.markSent(zeroEstimate, 0), true);
    assert.equal(window.finish(zeroEstimate, 0), true);
    assert.equal(
      window.snapshot(0).unknownRequests,
      1n,
      "missing usage is unknown even for a zero estimate",
    );
  }
  const unmetered = new CapacityWindow({ maxConcurrency: 1 });
  const search = hold(unmetered, unknown, 0);
  assert.equal(unmetered.markSent(search, 0), true);
  assert.equal(unmetered.snapshot(0).unknownRequests, 1n);
  assert.equal(unmetered.finish(search, 0), true);
  assert.equal(unmetered.snapshot(0).unknownRequests, 1n);

  const bounded = new CapacityWindow({ maxConcurrency: 64 });
  const maximum = Number.MAX_SAFE_INTEGER;
  const tickets = Array.from({ length: 64 }, () => hold(bounded, tokens(maximum, maximum), 0));
  assert.equal(bounded.hold(directory, 0), undefined);
  waiting(bounded, directory, 0, Infinity);
  assert.equal(bounded.snapshot(0).inputTokens, BigInt(maximum) * 64n);
  assert.equal(bounded.snapshot(0).outputTokens, BigInt(maximum) * 64n);
  assert.equal(bounded.snapshot(0).rpmUsed, 0n);
  const other = new CapacityWindow({ maxConcurrency: 1 });
  assert.equal(other.markSent(tickets[0], 0), false);
  assert.equal(
    bounded.markSent({ ...tickets[0] }, 0),
    false,
    "matching fields do not replace the original ticket",
  );
  for (const ticket of tickets) assert.equal(bounded.markSent(ticket, 0), true);
  assert.equal(bounded.snapshot(0).sent, 64);
  assert.equal(bounded.snapshot(0).rpmUsed, 64n);
  for (const [index, ticket] of tickets.entries())
    assert.equal(
      bounded.finish(ticket, 0, index % 2 === 0 ? { input: maximum, output: maximum } : undefined),
      true,
    );
  const complete = bounded.snapshot(0);
  assert.equal(complete.sent, 0);
  assert.equal(complete.inputTokens, BigInt(maximum) * 64n);
  assert.equal(complete.outputTokens, BigInt(maximum) * 64n);
  assert.equal(complete.unknownRequests, 32n);
  assert.equal(complete.bucketCount, 1);
  assert.equal(bounded.finish(tickets[0], 0, { input: 0, output: 0 }), false);
  assert.equal(bounded.snapshot(61_000).inputTokens, 0n);
  for (const invalid of [-1, maximum + 1])
    assert.throws(() => bounded.hold(tokens(invalid, 0), 61_000), RangeError);
  assert.throws(() => bounded.snapshot(60_999), RangeError);
  assert.throws(() => bounded.snapshot(Infinity), RangeError);
  assert.equal(bounded.snapshot(61_000).sent, 0);
});
