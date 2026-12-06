// DDD34 S3a: real body pool and owner, finite ordinary JSON fixtures in the same VM realm.
// Four actual 32 MiB bodies share one source string; there is no additional large JSON oracle.
// Only fixed source/compiler/Zod reads and native pure isProxy are permitted. No product IO,
// network, model, timer callbacks, daemon, subprocess, filesystem cleanup or deletion is used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sourceNames = [
  "capacity-body",
  "capacity-owner",
  "capacity-admission",
  "capacity-registry",
  "capacity-window",
  "capacity-config",
  "model-endpoint",
  "types",
  "capacity-adaptive",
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
const SINGLE = 32 * 1024 * 1024,
  TOTAL = 128 * 1024 * 1024,
  TICKETS = 1088;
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
async function fixture() {
  const deny = () =>
    assert.fail("S3a attempted unreviewed source, real scheduling or external work");
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      URL,
      Buffer,
      AbortController,
      AbortSignal,
      DOMException,
      fetch: deny,
      setTimeout: deny,
      clearTimeout: deny,
      setInterval: deny,
      performance: Object.freeze({ now: deny }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const boundaries = [
    ["node:crypto", { createHash, randomUUID: deny }],
    ["node:fs/promises", { open: deny, rename: deny }],
    ["zod", { z }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
  ];
  const cache = new Map(
    boundaries.map(([name, values]) => [
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    ]),
  );
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unreviewed body source: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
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
      "export const realm = Object.freeze({ Object, Array, JSON });",
    ].join("\n"),
    { context, identifier: "ram:///capacity-body-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1_000 });
  assert.equal(cache.size, sourceNames.length + boundaries.length, "fixed actual source closure");
  assert.equal(context.process, undefined);
  const { ModelCapacityOwner, resolveCapacityConfig, realm } = entry.namespace;
  const capacity = resolveCapacityConfig(
    undefined,
    { p: { base_url: "https://body.example/v1" } },
    { m: { provider: "p" } },
  );
  const owner = () => {
    const result = new ModelCapacityOwner({ now: () => 0, schedule: deny });
    result.apply(1, capacity);
    return result;
  };
  return {
    owner,
    realm,
    object: (fields = {}) => Object.assign(new realm.Object(), fields),
    array: (values = []) => realm.Array.from(values),
  };
}
function exact(owner, value, nativeJSON) {
  const expected = nativeJSON.stringify(value);
  assert.equal(typeof expected, "string");
  const ticket = owner.serializeBody(value);
  assert.equal(ticket.body, expected);
  assert.equal(ticket.bytes, Buffer.byteLength(expected, "utf8"));
  assert.ok(Object.isFrozen(ticket));
  assert.equal(owner.releaseBody(ticket), true);
}

test("S3a ordinary JSON bytes match native serialization while dynamic objects reject without executing hooks", async () => {
  const f = await fixture(),
    owner = f.owner(),
    native = f.realm.JSON;
  const skipped = function ignoredJSONValue() {};
  const sparse = new f.realm.Array(4);
  sparse[1] = undefined;
  sparse[3] = "last";
  const shared = f.object({ text: "shared" });
  const nullPrototype = f.realm.Object.create(null);
  nullPrototype.key = "null prototype";
  const controls = String.fromCharCode(...Array.from({ length: 32 }, (_, index) => index));
  const values = [
    null,
    true,
    false,
    0,
    -0,
    1.25,
    1e30,
    NaN,
    Infinity,
    -Infinity,
    "",
    '中文 / " \\ \n',
    "paired \ud83d\ude80 lone-high \ud800 lone-low \udfff",
    controls,
    f.object({ kept: 1, absent: undefined, ignored: skipped, symbol: Symbol("omitted") }),
    f.array([undefined, skipped, Symbol("null"), NaN, Infinity, -Infinity]),
    sparse,
    f.object({ "escaped\nkey": "value", 10: 10, 2: 2 }),
    f.object({ left: shared, right: shared }),
    nullPrototype,
    f.object({ toJSON: 7, text: "a noncallable ordinary field" }),
  ];
  for (const value of values) exact(owner, value, native);
  const cycle = f.object();
  cycle.self = cycle;
  assert.throws(() => owner.serializeBody(cycle));
  for (const value of [undefined, skipped, Symbol("root"), 1n])
    assert.throws(() => owner.serializeBody(value));

  let hooks = 0;
  const callable = f.object({
    toJSON() {
      hooks += 1;
      return "unexpected";
    },
  });
  const accessor = f.object();
  Object.defineProperty(accessor, "value", {
    enumerable: true,
    get() {
      hooks += 1;
      return 1;
    },
  });
  const toJSONAccessor = f.object();
  Object.defineProperty(toJSONAccessor, "toJSON", {
    get() {
      hooks += 1;
      return undefined;
    },
  });
  const indexedGetter = new f.realm.Array(1);
  Object.defineProperty(indexedGetter, "0", {
    enumerable: true,
    get() {
      hooks += 1;
      return 1;
    },
  });
  const proxy = new Proxy(f.object({ value: 1 }), {
    get() {
      hooks += 1;
      throw new Error("Proxy get must not run");
    },
    ownKeys() {
      hooks += 1;
      throw new Error("Proxy ownKeys must not run");
    },
    getPrototypeOf() {
      hooks += 1;
      throw new Error("Proxy prototype must not run");
    },
  });
  const special = f.realm.Object.create(f.object({ inherited: true }));
  assert.equal(
    typeof native.rawJSON,
    "function",
    "this finite run targets the installed Node 24 JSON implementation",
  );
  for (const value of [
    callable,
    accessor,
    toJSONAccessor,
    indexedGetter,
    proxy,
    special,
    native.rawJSON("7"),
  ]) {
    assert.throws(() => owner.serializeBody(value));
    assert.equal(hooks, 0, "rejection must not invoke user-supplied hooks or proxy traps");
  }

  const prototype = f.realm.Array.prototype;
  const previous = Object.getOwnPropertyDescriptor(prototype, "10");
  const inherited = new f.realm.Array(11);
  try {
    Object.defineProperty(prototype, "10", {
      value: "inherited data",
      configurable: true,
      writable: true,
    });
    exact(owner, inherited, native);
    Object.defineProperty(prototype, "10", {
      configurable: true,
      get() {
        hooks += 1;
        return "unexpected";
      },
    });
    assert.throws(() => owner.serializeBody(inherited));
    assert.equal(hooks, 0);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(prototype, "10");
    else Object.defineProperty(prototype, "10", previous);
  }
  assert.equal(owner.hasActiveWork, false);
  await owner.drain();
});

test("S3a measures real 32 MiB requests and the 128 MiB pool while enforcing original ticket identity and the finite ticket cap", async () => {
  const f = await fixture(),
    owner = f.owner();
  const source = "x".repeat(SINGLE - 2); // Native JSON adds exactly two ASCII quotation marks.
  const tickets = [];
  const first = owner.serializeBody(source);
  tickets.push(first);
  assert.equal(first.bytes, SINGLE);
  assert.equal(Buffer.byteLength(first.body, "utf8"), SINGLE);
  assert.equal(first.body[0], '"');
  assert.equal(first.body.at(-1), '"');
  assert.throws(
    () => owner.serializeBody(source + "x"),
    "one serialized byte beyond 32 MiB rejects",
  );
  for (let i = 1; i < 4; i += 1) {
    const ticket = owner.serializeBody(source);
    assert.equal(ticket.bytes, SINGLE);
    assert.equal(Buffer.byteLength(ticket.body, "utf8"), SINGLE);
    tickets.push(ticket);
  }
  assert.equal(
    tickets.reduce((sum, ticket) => sum + ticket.bytes, 0),
    TOTAL,
  );
  assert.throws(
    () => owner.serializeBody(null),
    "even the smallest new body cannot enter a full pool",
  );
  assert.equal(owner.releaseBody({ ...first }), false);
  const foreignOwner = f.owner(),
    foreign = foreignOwner.serializeBody(null);
  assert.equal(owner.releaseBody(foreign), false);
  assert.throws(
    () => owner.serializeBody(null),
    "foreign or copied tickets cannot refund this pool",
  );
  assert.equal(owner.releaseBody(first), true);
  assert.equal(owner.releaseBody(first), false);
  const recovered = owner.serializeBody(null);
  assert.equal(recovered.bytes, 4);
  assert.equal(owner.releaseBody(recovered), true);
  for (let i = 1; i < tickets.length; i += 1) assert.equal(owner.releaseBody(tickets[i]), true);
  assert.equal(foreignOwner.releaseBody(foreign), true);
  await foreignOwner.drain();
  assert.equal(owner.hasActiveWork, false);

  const small = [];
  for (let i = 0; i < TICKETS; i += 1) small.push(owner.serializeBody(null));
  assert.equal(small.length, TICKETS);
  assert.throws(() => owner.serializeBody(null), "1088 live tickets is an independent hard limit");
  assert.equal(owner.releaseBody(small[0]), true);
  const replacement = owner.serializeBody(null);
  for (let i = 1; i < small.length; i += 1) assert.equal(owner.releaseBody(small[i]), true);
  assert.equal(owner.releaseBody(replacement), true);
  assert.equal(owner.hasActiveWork, false);
  await owner.drain();
});

test("S3a serialization faults refund reservations and close/drain retain each original body until release", async () => {
  const f = await fixture(),
    owner = f.owner(),
    native = f.realm.JSON;
  const value = f.object({ message: "ordinary JSON payload" });
  const originalStringify = native.stringify;
  let faults = 0;
  try {
    native.stringify = function (input, ...rest) {
      if (input !== null && typeof input === "object") {
        faults += 1;
        throw new Error("RAM final serialization failure");
      }
      return originalStringify.call(native, input, ...rest);
    };
    assert.throws(() => owner.serializeBody(value));
  } finally {
    native.stringify = originalStringify;
  }
  assert.equal(faults, 1, "the injected failure reaches final serialization exactly once");
  assert.equal(owner.hasActiveWork, false);
  try {
    native.stringify = function (input, ...rest) {
      const result = originalStringify.call(native, input, ...rest);
      return input !== null && typeof input === "object" ? result + " " : result;
    };
    assert.throws(
      () => owner.serializeBody(value),
      "post-serialization byte mismatch rejects and refunds",
    );
  } finally {
    native.stringify = originalStringify;
  }
  assert.equal(owner.hasActiveWork, false);
  const ticket = owner.serializeBody(value);
  assert.equal(ticket.body, originalStringify(value));
  assert.equal(owner.hasActiveWork, true);
  const draining = owner.drain(),
    observed = observe(draining);
  owner.close();
  owner.close();
  await flush();
  assert.equal(observed.status, "pending", "closing does not discard a live body reservation");
  assert.equal(owner.hasActiveWork, true);
  assert.throws(() => owner.serializeBody(null));
  assert.equal(owner.releaseBody({ ...ticket }), false);
  await flush();
  assert.equal(observed.status, "pending");
  assert.equal(owner.releaseBody(ticket), true);
  assert.equal(owner.releaseBody(ticket), false);
  await draining;
  assert.equal(observed.status, "fulfilled");
  assert.equal(owner.hasActiveWork, false);
  assert.equal(
    ticket.body,
    originalStringify(value),
    "closing preserves the original serialized body for its caller",
  );
});
