// S2f FIRST-only fixture: actual decoder/budget/schema and locked pure parser modules.
// Host reads are limited to this reviewed source/compiler/dependency closure. No product IO,
// SQLite, filesystem mutation, network, processes, cleanup, model, image decoding or RSS claims.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { isAsyncFunction, isPromise } from "node:util/types";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const MIB = 1024 * 1024,
  PAGE = 16 * 1024;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const require = createRequire(import.meta.url);
const compilerPath = require.resolve("typescript");
assert.equal(
  digest(readFileSync(compilerPath)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = require(compilerPath),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const reviewed = new Map();
function source(path, hash, typescript = false) {
  const url = new URL(path, import.meta.url);
  const bytes = readFileSync(url);
  assert.ok(bytes.length < 64 * 1024, "Source is outside the reviewed size envelope");
  assert.equal(digest(bytes), hash, `Review changed source before running: ${path}`);
  reviewed.set(url.href, { text: bytes.toString("utf8"), typescript });
  return url.href;
}
const apiHashes = {
  "session-queue-body-decoder": "8daeae6fb400bc6e74126975ee8d89273023cfb18ecd6ca4bec4ba95d706b6bb",
  "session-queue-body-budget": "cd4e65f9455b4627b903e5f4e5a126f5700e4472f62c4dcf6ee000bc4f06bc4b",
  "session-queue-protocol": "da98cf19a7355b15c2408c3706ea0abd954631478fb1477a0fc22b41b478b657",
  "daily-input-protocol": "65c177731129dc55ba3dad9583f1025d6dc76ce56c4b3047b64ca7807a397fba",
  "permission-ceiling-protocol": "a414ce41358b01aa81e87aa55ee2d6d059606c55f3f6556e25858acf1d4be9db",
  "submission-protocol": "d3ec3c99fa4753692c878acef45a5b907ed8236d3144abdb8fb6797065f843ff",
  "image-input-protocol": "a77eb77167d5bf0887b2b03f63c25fbc8b08e47e62afd450648a615e4d917a80",
};
for (const [name, hash] of Object.entries(apiHashes)) source(`../src/${name}.ts`, hash, true);
const attachment = source(
  "../../core/src/context/file-attachment-schema.ts",
  "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  true,
);
const installed = "../../../node_modules/.pnpm/";
const parser = source(
  `${installed}stream-json@3.7.0/node_modules/stream-json/src/core/parser.js`,
  "f3bf28d1cdc4a21390194b9a9867cf6ce8b42d3ea0df7e16e9ceedff9f3d15a8",
);
const chainRoot = new URL(
  `${installed}stream-chain@4.2.5/node_modules/stream-chain/src/`,
  import.meta.url,
);
const chainHashes = {
  "core/index": "068e058e563538eb1e67a4a0b794da552c0185684d0940139126c136d3ba0d4c",
  defs: "947b6225da82b9aa4033ee61183ebfc0cdb6c627a84c7eed0471d783fb1d63e1",
  gen: "5e483a8dd8645d39cd41041dad20fd43d7f2fbb3472c82338f69af7cfa32938a",
  fun: "5bdeeca5fe2b03fee2bf0b6c101e30fe9ea8d220d2fce188c344c3e4841093e1",
  dataSource: "05abdd004ff77a56553fd2a90d3b0aa35f6ab57d36b8eab73437486370a2bb99",
  exec: "e370ee36662532208eacd242ebb796a0b8dbe3fb572878a0b538eb1b1c0ab566",
  "utils/fixUtf8Stream": "6956dffca4192004b57903aa158564a35d31ebecc608e1950bd2c76a8ee5fd19",
};
for (const [name, hash] of Object.entries(chainHashes))
  source(new URL(`${name}.js`, chainRoot).href, hash);

// The compiler receives in-memory strings only; even its incidental sys methods are denied.
const sysDescriptors = new Map();
try {
  for (const name of Object.keys(ts.sys)) {
    if (typeof ts.sys[name] !== "function") continue;
    const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
    sysDescriptors.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      ...descriptor,
      value: () => assert.fail(`Compiler IO: ${name}`),
    });
  }
  for (const [url, item] of reviewed) {
    if (!item.typescript) continue;
    const output = ts.transpileModule(item.text, {
      fileName: url,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    assert.equal(
      output.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
      0,
    );
    item.text = output.outputText;
  }
} finally {
  for (const [name, descriptor] of sysDescriptors) Object.defineProperty(ts.sys, name, descriptor);
}

async function fixture() {
  const dynamicImports = [];
  const context = createContext(
    {
      Error,
      TypeError,
      AggregateError,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      // No whole-body Buffer API; the actual decoder's only byte copy is at most one page.
      Buffer: Object.freeze({
        from: (bytes) => {
          assert.ok(bytes instanceof Uint8Array && bytes.byteLength <= PAGE);
          return Buffer.from(bytes);
        },
      }),
      JSON: Object.freeze({ parse: () => assert.fail("Whole-body JSON.parse forbidden") }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  assert.equal(context.process, undefined);
  const modules = new Map();
  for (const [name, values] of [
    ["zod", { z }],
    ["node:crypto", { createHash }],
    ["node:util/types", { isAsyncFunction, isPromise }],
  ])
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  for (const [url, item] of reviewed)
    modules.set(
      url,
      new SourceTextModule(item.text, {
        context,
        identifier: url,
        importModuleDynamically(name) {
          dynamicImports.push(name);
          assert.fail(`Dynamic import: ${name}`);
        },
      }),
    );
  const aliases = new Map([
    ["@codant/core/file-attachment", attachment],
    ["stream-json/core/parser.js", parser],
    ["stream-chain/core", new URL("core/index.js", chainRoot).href],
    ["stream-chain/defs.js", new URL("defs.js", chainRoot).href],
    ["stream-chain/utils/fixUtf8Stream.js", new URL("utils/fixUtf8Stream.js", chainRoot).href],
  ]);
  const link = (name, parent) => {
    let key = aliases.get(name) ?? name;
    if (name.startsWith("./") || name.startsWith("../"))
      key = new URL(
        parent.identifier.endsWith(".ts") ? name.replace(/\.js$/u, ".ts") : name,
        parent.identifier,
      ).href;
    assert.ok(modules.has(key), `Unreviewed import: ${name}`);
    return modules.get(key);
  };
  const decoder = modules.get(
    new URL("../src/session-queue-body-decoder.ts", import.meta.url).href,
  );
  await decoder.link(link);
  await decoder.evaluate({ timeout: 1000 });
  const budget = modules.get(new URL("../src/session-queue-body-budget.ts", import.meta.url).href);
  await budget.link(link);
  await budget.evaluate({ timeout: 1000 });
  // fixUtf8Stream's optional Node upgrade is unreachable without process, and unused by jsonParser.
  assert.deepEqual(dynamicImports, []);
  return { Decoder: decoder.namespace.QueueBodyDecoder, Budget: budget.namespace.QueueBodyBudget };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function feed(decoder, bytes, size = PAGE) {
  for (let offset = 0; offset < bytes.length; offset += size)
    decoder.push(bytes.subarray(offset, offset + size));
}
function stickyFailure(decoder, action) {
  let failure;
  try {
    action();
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof Error, "The invalid original body must fail");
  assert.throws(
    () => decoder.push(Buffer.from(" ")),
    (error) => error === failure,
  );
  assert.throws(
    () => decoder.finish(),
    (error) => error === failure,
  );
  decoder.dispose();
  assert.throws(
    () => decoder.finish(),
    (error) => error === failure,
  );
}

test("S2f streamed Unicode and escaped structure produce only the confirmed schema body", async () => {
  const { Decoder } = await fixture();
  const expected = {
    text: '中文🙂 { [ \\" 尾',
    intent: "message",
    permissionCeiling: "confirm",
    images: [{ mime: "image/png", dataB64: "AA==", detail: "original" }],
    files: [{ path: "目录/文件.txt" }],
    operation: { kind: "init" },
  };
  const bytes = Buffer.from(JSON.stringify(expected)); // Small fixture only; never the maximum body.
  const decoder = new Decoder(bytes.length, digest(bytes));
  feed(decoder, bytes, 1); // Split every UTF-8 and escaped-key/string boundary.
  // Normalize only this sub-KiB result across VM realms; the large-body group never serializes it.
  assert.deepEqual(JSON.parse(JSON.stringify(decoder.finish())), expected);
  assert.throws(() => decoder.finish(), /closed/);
  assert.throws(() => decoder.push(Buffer.from(" ")), /closed/);
  const disposed = new Decoder(bytes.length, digest(bytes));
  disposed.push(bytes.subarray(0, 7));
  disposed.dispose();
  disposed.dispose();
  assert.throws(() => disposed.finish(), /closed/);
});

test("S2f malformed, duplicate, overdeep and unconfirmed bytes fail sticky before delivery", async () => {
  const { Decoder } = await fixture();
  for (const [bytes, hash] of [
    [0, "a".repeat(64)],
    [32 * MIB + 1, "a".repeat(64)],
    [1, "A".repeat(64)],
    [1, "z".repeat(64)],
  ])
    assert.throws(() => new Decoder(bytes, hash), /length|SHA/);
  const invalid = [
    '{"text":"x","text":"y"}',
    '{"text":"x","te\\u0078t":"y"}',
    '{"text":"x","__proto__":{}}',
    '{"text":"x","constructor":"x"}',
    '{"text":"x","unknown":"x"}',
    '{"text":"x","operation":{"kind":{"x":{}}}}',
    '{"text":1}',
    '{"text":true}',
    '{"text":null}',
    '{"text":[]}',
    "[]",
    '{"text":"x","intent":"invalid"}',
    '{"text":"unterminated',
    '{"text":"x"}{}',
    '\uFEFF{"text":"x"}',
    `{"${"k".repeat(18)}":"x","text":"x"}`,
    JSON.stringify({
      text: "x",
      images: Array.from({ length: 5 }, () => ({ mime: "image/png", dataB64: "AA==" })),
    }),
    JSON.stringify({ text: "x", files: Array.from({ length: 9 }, () => ({ path: "a" })) }),
    JSON.stringify({ text: "x", files: [{ path: "a".repeat(4097) }] }),
    JSON.stringify({ text: "中".repeat(87382) }), // Fits the UTF-16 count but exceeds UTF-8 text bytes.
  ];
  for (const raw of invalid) {
    const bytes = Buffer.from(raw),
      decoder = new Decoder(bytes.length, digest(bytes));
    stickyFailure(decoder, () => {
      feed(decoder, bytes, 97);
      decoder.finish();
    });
  }
  for (const tail of [[0xff, 34, 125], [0xe4]]) {
    const bytes = Buffer.from([...Buffer.from('{"text":"'), ...tail]);
    const decoder = new Decoder(bytes.length, digest(bytes));
    stickyFailure(decoder, () => {
      feed(decoder, bytes);
      decoder.finish();
    });
  }
  const valid = Buffer.from('{"text":"ok"}');
  for (const decoder of [
    new Decoder(valid.length, "0".repeat(64)),
    new Decoder(valid.length + 1, digest(valid)),
  ])
    stickyFailure(decoder, () => {
      feed(decoder, valid);
      decoder.finish();
    });
  const oversized = new Decoder(32 * MIB, "0".repeat(64));
  stickyFailure(oversized, () => oversized.push(Buffer.alloc(PAGE + 1, 32)));
});

// Two passes over constant-size generated pieces: no source-side full JSON/base64 copy.
function* maximumBody() {
  yield Buffer.from('{"text":"maximum attachment syntax","images":[');
  const block = Buffer.alloc(PAGE, 65),
    imageChars = 4 * Math.ceil((5 * MIB) / 3);
  for (let image = 0; image < 4; image++) {
    yield Buffer.from(`${image ? "," : ""}{"mime":"image/png","dataB64":"`);
    for (let remaining = imageChars - 1; remaining > 0; remaining -= Math.min(remaining, PAGE))
      yield block.subarray(0, Math.min(remaining, PAGE));
    yield Buffer.from('=","detail":"original"}');
  }
  yield Buffer.from("]}");
}
test("S2f four complete 5 MiB attachment syntaxes coexist with an old retained body reservation", async () => {
  const { Decoder, Budget } = await fixture();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const chunk of maximumBody()) {
    assert.ok(chunk.length <= PAGE);
    bytes += chunk.length;
    hash.update(chunk);
  }
  assert.ok(bytes < 32 * MIB);
  const budget = new Budget(),
    original = budget.acquire(bytes),
    decoder = new Decoder(bytes, hash.digest("hex"));
  for (const chunk of maximumBody()) decoder.push(chunk);
  let body = decoder.finish();
  assert.equal(body.images.length, 4);
  for (const image of body.images) {
    assert.equal(image.dataB64.length, 4 * Math.ceil((5 * MIB) / 3));
    assert.equal((image.dataB64.length / 4) * 3 - 1, 5 * MIB);
    assert.ok(image.dataB64.endsWith("="));
  }
  original.retain(body);
  assert.equal(original.state, "retained");
  assert.ok(original.bytes < 64 * MIB && original.bytes > 53 * MIB);
  const next = budget.acquire(32 * MIB);
  assert.equal(next.bytes, 128 * MIB);
  assert.equal(budget.owners, 2);
  assert.ok(budget.reservedBytes <= 192 * MIB);
  assert.equal(body.images.length, 4, "Original options remain available during the next build");
  assert.throws(() => budget.acquire(1), /busy/);
  await next.releaseAfter(Promise.resolve(), () => {});
  const done = deferred();
  const release = original.releaseAfter(done.promise, () => {
    body = undefined;
  });
  assert.equal(original.state, "releasing");
  assert.ok(body !== undefined && budget.reservedBytes > 53 * MIB);
  done.resolve();
  await release;
  assert.equal(body, undefined);
  assert.equal(budget.reservedBytes, 0);
  assert.equal(budget.owners, 0);
});

test("S2f only the first release Promise waits for physical done and synchronous reference clearing", async () => {
  const { Budget } = await fixture();
  const budget = new Budget();
  for (const invalid of [0, -1, 1.5, 32 * MIB + 1]) assert.throws(() => budget.acquire(invalid));
  const owner = budget.acquire(20),
    done = deferred();
  let held = { text: "original" },
    clears = 0,
    settled = false;
  assert.equal(budget.assembling, true);
  owner.retain(held);
  assert.equal(budget.assembling, false);
  assert.throws(() => owner.retain(held), /not available/);
  const charged = budget.reservedBytes;
  const first = owner.releaseAfter(done.promise, () => {
    clears++;
    held = undefined;
  });
  void first.then(() => {
    settled = true;
  });
  assert.equal(
    owner.releaseAfter(Promise.resolve(), () => assert.fail("Replacement clear")),
    first,
  );
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(clears, 0);
  assert.equal(budget.reservedBytes, charged);
  done.resolve();
  await first;
  assert.equal(clears, 1);
  assert.equal(held, undefined);
  assert.equal(owner.bytes, 0);
  assert.equal(owner.state, "released");
  assert.equal(
    owner.releaseAfter(Promise.resolve(), () => assert.fail("Repeated clear")),
    first,
  );
  const building = budget.acquire(32 * MIB),
    stop = deferred();
  const aborted = building.releaseAfter(stop.promise, () => {});
  assert.equal(budget.assembling, true);
  assert.throws(() => budget.acquire(1), /busy/);
  stop.resolve();
  await aborted;
  assert.equal(budget.assembling, false);
  assert.equal(budget.reservedBytes, 0);
});

test("S2f failed physical completion or unconfirmed clear keeps its original owner and rejection", async () => {
  const { Budget } = await fixture();
  const originalError = new Error("original physical or clear failure");
  let asyncCalls = 0,
    thenCalls = 0;
  for (const [mode, clear] of [
    ["physical", () => assert.fail("Clear before physical confirmation")],
    [
      "clear",
      () => {
        throw originalError;
      },
    ],
    [
      "async",
      async () => {
        asyncCalls++;
      },
    ],
    ["promise", () => Promise.reject(new Error("observed rejected asynchronous clear"))],
    [
      "thenable",
      () => ({
        then() {
          thenCalls++;
        },
      }),
    ],
  ]) {
    const budget = new Budget(),
      owner = budget.acquire(1),
      done = deferred();
    const charged = budget.reservedBytes;
    const first = owner.releaseAfter(done.promise, clear);
    const rejected = assert.rejects(first, (error) =>
      mode === "physical" || mode === "clear" ? error === originalError : error instanceof Error,
    );
    if (mode === "physical") done.reject(originalError);
    else done.resolve();
    await rejected;
    assert.equal(owner.state, "unknown");
    assert.equal(owner.bytes, charged);
    assert.equal(budget.reservedBytes, charged);
    assert.equal(budget.owners, 1);
    assert.equal(budget.assembling, true);
    assert.throws(() => budget.acquire(1), /busy/);
    assert.throws(() => owner.retain({ text: "replacement" }), /not available/);
    assert.equal(
      owner.releaseAfter(Promise.resolve(), () => assert.fail("Retry clear forbidden")),
      first,
    );
    await assert.rejects(first);
  }
  assert.equal(asyncCalls, 0);
  assert.equal(thenCalls, 0);
});
