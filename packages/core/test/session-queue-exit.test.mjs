// DDD33 S1b: real queue + exit controller; history, resources and supervisor are RAM doubles.
// No filesystem mutation, model, subprocess, native IO or cleanup; only source/compiler reads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
assert.equal(ts.version, "5.9.3");
const deny = () => {
  throw new Error("Unexpected external IO in exit fixture");
};
class ConfigError extends Error {}
const context = createContext(
  { queueMicrotask, process: { stderr: { write: () => true } } },
  {
    codeGeneration: { strings: false, wasm: false },
  },
);
async function load(name) {
  const raw = readFileSync(new URL(`../src/ant/${name}.ts`, import.meta.url), "utf8");
  const code = ts.transpileModule(raw, {
    fileName: `${name}.ts`,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const module = new SourceTextModule(code, { context, importModuleDynamically: deny });
  await module.link((specifier) => {
    const exports = {
      "../model/types.js": { ConfigError },
      "./history-manager.js": { appendSessionHistory: deny },
      "./session-history.js": { sessionsDir: () => "RAM" },
    }[specifier];
    assert.ok(exports, "Unexpected import: " + specifier);
    return new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context },
    );
  });
  await module.evaluate({ timeout: 1000 });
  return module.namespace;
}
const { SessionOperations } = await load("session-operations");
const { SessionExit } = await load("session-exit");
const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function fixture() {
  const physical = gate(),
    shutdown = new AbortController();
  const state = {
    pending: true,
    saving: 0,
    saveCalls: 0,
    error: undefined,
    saveGate: undefined,
    closed: false,
  };
  const entry = { session: { id: "S" }, scout: {} };
  const entries = new Map([["S", entry]]);
  const ops = new SessionOperations(
    shutdown.signal,
    () => {},
    () => physical.promise,
  );
  const closer = new SessionExit(
    {},
    {
      signal: shutdown.signal,
      entries,
      fileSuggestions: { releaseAll: async () => {} },
      residency: {
        async save() {
          state.saveCalls++;
          state.saving++;
          try {
            await state.saveGate?.promise;
            if (state.error) throw state.error;
          } finally {
            state.saving--;
          }
        },
        seal() {},
        release() {},
      },
      turns: {
        hasEntry: () => state.pending,
        settleReturned() {
          state.pending = false;
          physical.resolve();
          return [];
        },
        assertReady() {
          assert.equal(state.pending, false);
          assert.equal(state.saving, 0);
        },
      },
      toolReads: { assertSettled() {} },
      imageFiles: { assertSettled() {} },
      lifecycle: {
        assertReady() {},
        async ended() {
          state.closed = true;
        },
      },
      history: {
        views: { hasUnconfirmedCloseFor: () => false },
        async release(id, confirm) {
          assert.equal(id, "S");
          assert.equal(await confirm(), true);
        },
      },
      compaction: { hasUnconfirmedRead: () => false },
      ownedAnts: new Set(),
      pendingAnts: new Set(),
    },
  );
  return { ops, closer, physical, state, entries };
}

test("S1b late explicit exit recovers an original owner and holds FIFO through recovery IO", async () => {
  const f = fixture();
  const a = f.ops.enqueue("S", () => "A");
  assert.equal(await a, "A");
  await flush(); // Original queue node is already waiting on its physical done.
  const b = f.ops.enqueue("S", () => {
    assert.equal(f.state.saving, 0);
    assert.equal(f.state.pending, false);
    return "B";
  });
  f.state.saveGate = gate();
  const exiting = f.closer.enqueue(f.ops, "S");
  await flush();
  assert.equal(f.state.saving, 1);
  f.physical.resolve(); // Another original resource reports progress while save is still pending.
  await flush();
  assert.equal(f.state.closed, false);
  assert.equal(f.state.saveCalls, 1);
  f.state.saveGate.resolve();
  assert.equal(await b, "B");
  await exiting;
  await f.ops.drain();
  assert.equal(f.state.closed, true);
  assert.equal(f.entries.has("S"), false);
  assert.equal(f.state.saveCalls, 3); // Both predecessors plus the original final close save.
});

test("S1b failed exit recovery returns its error, preserves owner, and supports explicit retry", async () => {
  const f = fixture(),
    failure = new Error("save not confirmed");
  await f.ops.enqueue("S", () => "A");
  let ranB = false;
  const b = f.ops.enqueue("S", () => {
    assert.equal(f.state.saving, 0);
    assert.equal(f.state.saveCalls >= 2, true);
    ranB = true;
    return "B";
  });
  f.state.error = failure;
  f.state.saveGate = gate();
  const first = f.closer.enqueue(f.ops, "S");
  await flush();
  f.state.pending = false; // Actual Supervisor removes the turn before resolving its done.
  f.physical.resolve();
  await flush();
  f.state.saveGate.resolve();
  await assert.rejects(first, (error) => error === failure);
  await flush();
  assert.equal(f.state.closed, false);
  assert.equal(f.state.pending, false);
  assert.equal(ranB, false);
  assert.equal(f.ops.hasQueued("S"), true);
  assert.equal(f.state.saveCalls, 1);
  f.state.error = undefined;
  f.state.saveGate = gate();
  const retry = f.closer.enqueue(f.ops, "S");
  await flush();
  assert.equal(f.state.saving, 1);
  assert.equal(ranB, false);
  f.state.saveGate.resolve();
  assert.equal(await b, "B");
  await retry;
  await f.ops.drain();
  assert.equal(f.state.closed, true);
  assert.equal(f.state.saveCalls, 4);
  assert.equal(f.ops.active, 0);
});
