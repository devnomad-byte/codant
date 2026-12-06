// DDD34 S2 registry: real resolver/registry/window with finite numeric monotonic time.
// Only the fixed source allowlist and installed compiler/Zod are read from disk.
// No product IO, timers, network, model, daemon, worker, cleanup or deletion is provided.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sourceNames = [
  "capacity-registry",
  "capacity-window",
  "capacity-config",
  "model-endpoint",
  "types",
  "capacity-adaptive",
];
const sourceUrl = (name) => new URL(`../src/model/${name}.ts`, import.meta.url).href;
const allowed = new Set(sourceNames.map(sourceUrl));
const deny = () => assert.fail("S2 registry attempted an unreviewed import or external work");
const context = createContext(
  { Error, TypeError, RangeError, URL, fetch: deny, setTimeout: deny, setInterval: deny },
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
for (const [name, values] of [["node:crypto", { createHash, randomUUID: deny }]])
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
  assert.ok(allowed.has(url), `Unreviewed S2 registry source: ${url}`);
  const source = readFileSync(new URL(url), "utf8");
  assert.ok(source.length < 64 * 1024, "bounded production source");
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
    `export { CapacityRegistry } from "${sourceUrl("capacity-registry")}";`,
    `export { resolveCapacityConfig } from "${sourceUrl("capacity-config")}";`,
  ].join("\n"),
  { context, identifier: "ram:///registry-entry.js", importModuleDynamically: deny },
);
await entry.link((specifier, parent) =>
  load(
    specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
      : specifier,
  ),
);
await entry.evaluate({ timeout: 1_000 });
assert.equal(cache.size, sourceNames.length + 2, "actual fixed source closure plus bounded ports");
assert.equal(context.process, undefined);
const { CapacityRegistry, resolveCapacityConfig } = entry.namespace;
const group = (patch = {}) => ({
  scope: "account",
  max_concurrency: 4,
  source_kind: "user",
  source: "Declared account limit",
  observed_at: "2026-10-11",
  ...patch,
});
const config = (groups, name = Object.keys(groups)[0]) =>
  resolveCapacityConfig(
    { groups },
    name === undefined
      ? {}
      : {
          p: { base_url: "https://capacity.example/v1", capacity_groups: [name] },
          q: { base_url: "https://capacity.example/other", capacity_groups: [name] },
        },
    name === undefined ? {} : { m: { provider: "p" }, alias: { provider: "q" } },
  );
const namedGroups = (prefix, count) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, group()]));
const model = Object.freeze({ kind: "model", name: "m" });
const tokens = (input, output) => ({ kind: "tokens", input, output });
const directory = Object.freeze({ kind: "token-free" });
const unknown = Object.freeze({ kind: "unknown" });
const plain = (value) => ({ ...value });
const waiting = (window, demand, now, retryAt) =>
  assert.deepEqual(plain(window.query(demand, now)), { status: "wait", retryAt });
const ready = (window, demand, now) =>
  assert.deepEqual(plain(window.query(demand, now)), { status: "ready" });
function hold(window, demand, now) {
  const ticket = window.hold(demand, now);
  assert.ok(ticket, "a ready demand obtains an original window ticket");
  return ticket;
}
function single(registry, lease) {
  const groups = registry.groups(lease);
  assert.equal(groups.length, 1);
  return groups[0];
}

test("S2 registry applies limits to the same shared ledger without erasing active, completed or unknown debt", () => {
  const registry = new CapacityRegistry();
  assert.equal(registry.revision, 0);
  assert.equal(registry.apply(1, config({ g: group({ rpm: 4, tpm: 100 }) }), 0), true);
  const binding = registry.bind(model),
    lease = registry.pin(binding),
    original = single(registry, lease),
    window = original.window;
  for (const target of [
    { kind: "provider", name: "p" },
    { kind: "model", name: "alias" },
  ]) {
    const shared = registry.pin(registry.bind(target));
    assert.equal(single(registry, shared).window, window, "real aliases share the same group");
    assert.equal(registry.release(shared), true);
  }
  const first = hold(window, tokens(10, 20), 0);
  assert.equal(window.markSent(first, 0), true);
  const second = hold(window, tokens(20, 10), 15_000);
  assert.equal(window.markSent(second, 15_000), true);
  assert.equal(
    registry.apply(2, config({ g: group({ max_concurrency: 1, rpm: 4, tpm: 50 }) }), 15_000),
    true,
  );
  assert.equal(single(registry, lease).window, window);
  assert.equal(single(registry, lease).generation, original.generation);
  assert.equal(window.snapshot(15_000).sent, 2, "lowering concurrency does not revoke grants");
  waiting(window, tokens(1, 0), 15_000, Infinity);
  assert.equal(window.finish(first, 15_000, { input: 20, output: 10 }), true);
  waiting(window, tokens(1, 0), 15_000, Infinity);
  assert.equal(window.finish(second, 15_000, { input: 10, output: 20 }), true);
  waiting(window, tokens(1, 0), 15_000, 76_000);
  assert.equal(
    registry.apply(3, config({ g: group({ max_concurrency: 3, rpm: 4, tpm: 100 }) }), 15_000),
    true,
  );
  assert.equal(window.snapshot(15_000).inputTokens + window.snapshot(15_000).outputTokens, 60n);
  assert.equal(window.snapshot(15_000).rpmUsed, 2n);
  waiting(window, tokens(1, 0), 15_000, 30_000);
  ready(window, tokens(1, 0), 30_000);
  assert.equal(registry.isCurrent(binding), true);
  assert.equal(registry.release(lease), true);

  const unmetered = new CapacityRegistry();
  unmetered.apply(1, config({ g: group() }), 0);
  const searchLease = unmetered.pin(unmetered.bind(model));
  const searchWindow = single(unmetered, searchLease).window;
  const active = hold(searchWindow, unknown, 0);
  assert.equal(searchWindow.markSent(active, 0), true);
  unmetered.apply(2, config({ g: group({ tpm: 100 }) }), 100);
  assert.equal(single(unmetered, searchLease).window, searchWindow);
  waiting(searchWindow, tokens(1, 0), 100, Infinity);
  waiting(searchWindow, tokens(1, 0), 70_000, Infinity);
  assert.equal(searchWindow.finish(active, 70_000), true);
  assert.equal(searchWindow.snapshot(70_000).unknownRequests, 1n);
  waiting(searchWindow, tokens(1, 0), 70_000, 131_000);
  ready(searchWindow, directory, 70_000);
  assert.deepEqual(plain(searchWindow.query(unknown, 70_000)), {
    status: "reject",
    reason: "unknown-tokens",
  });
  ready(searchWindow, tokens(1, 0), 131_000);
  assert.equal(unmetered.release(searchLease), true);
});

test("S2 registry keeps captured mappings, rejects stale versions and never revives removed or changed-scope bindings", () => {
  const registry = new CapacityRegistry();
  const initial = config({ g: group({ tpm: 100 }), h: group() }, "g");
  registry.apply(1, initial, 0);
  const old = registry.bind(model),
    lease = registry.pin(old),
    original = single(registry, lease),
    window = original.window;
  const active = hold(window, tokens(5, 5), 0);
  assert.equal(window.markSent(active, 0), true);
  registry.apply(2, config({ g: group({ tpm: 100 }), h: group() }, "h"), 0);
  assert.equal(
    registry.isCurrent(old),
    true,
    "mapping changes do not invalidate a current original group",
  );
  const stillOld = registry.pin(old),
    newlyMapped = registry.pin(registry.bind(model));
  assert.equal(single(registry, stillOld).id, "user:g");
  assert.equal(single(registry, stillOld).window, window);
  assert.equal(single(registry, newlyMapped).id, "user:h");
  assert.equal(registry.release(stillOld), true);
  assert.equal(registry.release(newlyMapped), true);
  assert.equal(registry.apply(1, initial, 0), false);
  assert.equal(registry.apply(2, initial, 0), false);
  assert.equal(registry.revision, 2);
  registry.apply(3, config({ h: group() }), 100);
  assert.equal(registry.isCurrent(old), false);
  assert.throws(() => registry.pin(old), RangeError);
  assert.equal(single(registry, lease).window, window, "old active lease survives group removal");
  assert.equal(window.finish(active, 100, { input: 20, output: 10 }), true);
  const retained = registry.pinGroup("user:g");
  assert.equal(single(registry, retained).window, window);
  assert.equal(registry.release(retained), true);
  registry.apply(4, initial, 100);
  const rebound = registry.bind(model),
    nextLease = registry.pin(rebound),
    next = single(registry, nextLease);
  assert.equal(next.window, window, "readding retained IDs preserves original debt");
  assert.notEqual(next.generation, original.generation);
  assert.equal(registry.isCurrent(old), false);
  assert.equal(registry.isCurrent(rebound), true);
  assert.equal(window.snapshot(100).inputTokens + window.snapshot(100).outputTokens, 30n);
  const unsent = hold(window, tokens(1, 0), 100);
  registry.apply(5, config({ g: group({ scope: "product", tpm: 100 }), h: group() }), 100);
  assert.equal(registry.isCurrent(rebound), false);
  const changedLease = registry.pin(registry.bind(model)),
    changed = single(registry, changedLease);
  assert.equal(changed.window, window);
  assert.notEqual(changed.generation, next.generation);
  assert.equal(single(registry, nextLease).generation, next.generation);
  assert.equal(
    window.refundUnsent(unsent),
    true,
    "original grant still refunds after scope change",
  );
  assert.equal(window.refundUnsent(unsent), false);

  const foreign = new CapacityRegistry();
  foreign.apply(1, initial, 0);
  const foreignBinding = foreign.bind(model),
    foreignLease = foreign.pin(foreignBinding);
  assert.equal(registry.isCurrent(foreignBinding), false);
  assert.throws(() => registry.pin(foreignBinding), RangeError);
  assert.throws(() => registry.groups(foreignLease), RangeError);
  assert.equal(registry.release(foreignLease), false);
  assert.throws(() => registry.groups({ ...lease }), RangeError);
  assert.throws(() => registry.bind({ kind: "model", name: "missing" }), RangeError);
  assert.throws(() => registry.pinGroup("user:missing"), RangeError);
  for (const originalLease of [lease, nextLease, changedLease]) {
    assert.equal(registry.release(originalLease), true);
    assert.equal(registry.release(originalLease), false);
    assert.throws(() => registry.groups(originalLease), RangeError);
  }
  assert.equal(foreign.release(foreignLease), true);
});

test("S2 registry counts current and retained groups atomically and collects only unpinned debt-free retired windows", () => {
  const registry = new CapacityRegistry();
  registry.apply(1, config(namedGroups("g", 128)), 0);
  const binding = registry.bind(model),
    lease = registry.pin(binding),
    window = single(registry, lease).window,
    retained = registry.pinGroup("user:g1");
  const first = hold(window, tokens(10, 0), 0);
  const candidate = config({ g0: group({ max_concurrency: 1 }), ...namedGroups("h", 127) });
  assert.throws(
    () => registry.apply(2, candidate, 0),
    RangeError,
    "128 new/current plus a pinned retired group is 129",
  );
  assert.equal(registry.revision, 1);
  assert.equal(registry.size, 128);
  assert.equal(registry.isCurrent(binding), true);
  const second = hold(window, tokens(10, 0), 0),
    third = hold(window, tokens(10, 0), 0);
  assert.equal(window.snapshot(0).held, 3, "failed apply did not partially lower limits");
  for (const ticket of [first, second, third]) assert.equal(window.refundUnsent(ticket), true);
  assert.equal(registry.release(retained), true);
  assert.equal(registry.apply(2, candidate, 0), true);
  assert.equal(registry.size, 128);
  assert.equal(single(registry, lease).window, window);
  const only = hold(window, directory, 0);
  waiting(window, directory, 0, Infinity);
  assert.equal(window.refundUnsent(only), true);
  assert.equal(registry.release(lease), true);
  assert.throws(
    () => registry.pinGroup("user:g1"),
    RangeError,
    "empty removed groups can be collected",
  );

  const pinned = new CapacityRegistry();
  pinned.apply(1, config({ old: group() }), 0);
  const old = pinned.bind(model),
    pin = pinned.pin(old);
  pinned.apply(2, config(namedGroups("n", 127)), 0);
  assert.equal(pinned.size, 128);
  assert.equal(pinned.isCurrent(old), false);
  assert.throws(() => pinned.apply(3, config(namedGroups("n", 128)), 0), RangeError);
  assert.equal(pinned.revision, 2);
  assert.equal(pinned.release(pin), true);
  assert.equal(pinned.apply(3, config(namedGroups("n", 128)), 0), true);
  assert.equal(pinned.size, 128);

  const debts = new CapacityRegistry();
  debts.apply(1, config({ old: group() }), 0);
  const debtLease = debts.pin(debts.bind(model)),
    debtWindow = single(debts, debtLease).window,
    active = hold(debtWindow, tokens(9, 1), 0);
  assert.equal(debtWindow.markSent(active, 0), true);
  assert.equal(debts.release(debtLease), true);
  debts.apply(2, config({}), 0);
  debts.collect(61_000);
  assert.equal(debts.size, 1, "physical active request survives even without a registry pin");
  assert.equal(debtWindow.finish(active, 70_000, { input: 9, output: 1 }), true);
  debts.collect(130_999);
  assert.equal(debts.size, 1, "completion debt survives until its bucket expires");
  debts.collect(131_000);
  assert.equal(debts.size, 0);

  const spaced = new CapacityRegistry();
  spaced.apply(1, config({ old: group() }), 0);
  const spacedLease = spaced.pin(spaced.bind(model)),
    spacedWindow = single(spaced, spacedLease).window,
    twoHeld = [hold(spacedWindow, directory, 0), hold(spacedWindow, directory, 0)];
  spaced.apply(2, config({ old: group({ rpm: 1 }) }), 0);
  for (const ticket of twoHeld) {
    assert.equal(spacedWindow.markSent(ticket, 0), true);
    assert.equal(spacedWindow.finish(ticket, 0), true);
  }
  assert.equal(spaced.release(spacedLease), true);
  spaced.apply(3, config({}), 0);
  spaced.collect(61_000);
  assert.equal(spacedWindow.snapshot(61_000).bucketCount, 0);
  assert.equal(spaced.size, 1, "unexpired send spacing is debt even after all buckets expire");
  spaced.collect(119_999);
  assert.equal(spaced.size, 1);
  spaced.collect(120_000);
  assert.equal(spaced.size, 0);
});
