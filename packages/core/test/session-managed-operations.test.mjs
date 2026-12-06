// DDD33 S1b: actual pure SessionOperations; only source/compiler reads, no cleanup or external IO.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
assert.equal(ts.version, "5.9.3");
const raw = readFileSync(new URL("../src/ant/session-operations.ts", import.meta.url), "utf8");
const code = ts.transpileModule(raw, {
  fileName: "session-operations.ts",
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
}).outputText;
const context = createContext(
  { queueMicrotask, process: { stderr: { write: () => true } } },
  {
    codeGeneration: { strings: false, wasm: false },
  },
);
const module = new SourceTextModule(code, {
  context,
  importModuleDynamically() {
    throw new Error("No dynamic dependency in queue fixture");
  },
});
await module.link((name) => {
  throw new Error("Unexpected queue dependency " + name);
});
await module.evaluate({ timeout: 1000 });
const { SessionOperations } = module.namespace;
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

test("S1b A/E/B/C priority preserves both caller contexts and a paused E blocks its followers", async () => {
  const owner = new AsyncLocalStorage(),
    mode = new AsyncLocalStorage();
  const ops = new SessionOperations(new AbortController().signal, assert.fail);
  const first = gate(),
    seen = [],
    busy = [];
  ops.observe("S", () => busy.push(ops.hasQueued("S")));
  const admit = (id, action = () => id) =>
    owner.run(id, () =>
      mode.run(id === "B", () =>
        ops.admit("S", async () => {
          seen.push([id, owner.getStore(), mode.getStore()]);
          return action();
        }),
      ),
    );
  const a = admit("A", () => first.promise);
  await flush();
  const b = admit("B"),
    c = admit("C"),
    e = admit("E");
  assert.equal(e.prioritize(), true);
  assert.equal(e.pause(), true);
  assert.equal(a.pause(), false);
  assert.equal(a.withdraw(), false);
  first.resolve("A");
  assert.equal(await a.result, "A");
  await ops.drain();
  assert.deepEqual(seen, [["A", "A", false]]);
  assert.equal(ops.active, 0);
  assert.equal(ops.hasQueued("S"), true);
  assert.equal(e.resume(), true);
  await Promise.all([e.result, b.result, c.result]);
  await ops.drain();
  assert.deepEqual(seen, [
    ["A", "A", false],
    ["E", "E", false],
    ["B", "B", true],
    ["C", "C", false],
  ]);
  assert.deepEqual(busy, [true, false]);
  assert.equal(e.moveBefore(b), false);
  assert.equal(ops.active, 0);
});

test("S1b failed business result cannot release its physical owner or dispatch B", async () => {
  const physical = gate(),
    failure = new Error("business failed"),
    failures = [],
    ran = [];
  const ops = new SessionOperations(
    new AbortController().signal,
    (error) => {
      failures.push(error);
      throw new Error("failure observer error");
    },
    () => physical.promise,
  );
  const a = ops.admit("S", () => {
    ran.push("A");
    throw failure;
  });
  const b = ops.admit("S", () => {
    ran.push("B");
    return "B";
  });
  await assert.rejects(a.result, (error) => error === failure);
  let drained = false;
  const draining = ops.drain().then(() => {
    drained = true;
  });
  await flush();
  assert.deepEqual(ran, ["A"]);
  assert.equal(drained, false);
  assert.equal(a.state, "running");
  assert.equal(b.state, "queued");
  assert.equal(ops.hasQueued("S"), true);
  assert.deepEqual(failures, [failure]);
  physical.resolve();
  assert.equal(await b.result, "B");
  await draining;
  assert.deepEqual(ran, ["A", "B"]);
  assert.equal(a.state, "settled");
});

test("S1b pause wakes an existing drain, cross-session moves fail, and shutdown retains running IO", async () => {
  const shutdown = new AbortController();
  const ops = new SessionOperations(shutdown.signal, assert.fail);
  const paused = ops.admit("paused", () => assert.fail("Paused input executed"));
  const draining = ops.drain();
  assert.equal(paused.pause(), true);
  await draining;
  const running = gate(),
    physical = gate();
  const active = ops.admit("S", () => running.promise, { afterSettled: () => physical.promise });
  const queued = ops.admit("S", () => assert.fail("Withdrawn input executed"));
  assert.equal(queued.moveBefore(paused), false);
  await flush();
  assert.equal(active.state, "running");
  const reason = new Error("stop");
  shutdown.abort(reason);
  ops.stopPending();
  await assert.rejects(paused.result, (error) => error === reason);
  await assert.rejects(queued.result, (error) => error === reason);
  assert.equal(ops.active, 1);
  assert.equal(active.withdraw(), false);
  let done = false;
  const stopped = ops.drain().then(() => {
    done = true;
  });
  running.resolve("kept result");
  assert.equal(await active.result, "kept result");
  await ops.drainBusiness();
  await flush();
  assert.equal(done, false);
  physical.resolve();
  await stopped;
  assert.equal(ops.active, 0);
  assert.equal(ops.hasQueued("S"), false);
  await assert.rejects(
    ops.enqueue("S", () => "no"),
    (error) => error === reason,
  );
  assert.equal(paused.resume(), false);
});
