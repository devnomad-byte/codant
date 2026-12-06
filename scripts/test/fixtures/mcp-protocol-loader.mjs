// DDD23 S1 NEW: actual protocol sources, finite transport and manual clock only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule } from "node:vm";

const repo = new URL("../../../", import.meta.url);
const compiler = createRequire(new URL("packages/core/package.json", repo)).resolve("typescript");
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");

// ROOT final formatted source bytes; no unpinned source is evaluated.
export const sourcePins = Object.freeze({
  "packages/core/src/mcp/client.ts":
    "2ff1645951c899d74db0683cb22543f974671480afc81bed401f12ab937a337e",
  "packages/core/src/mcp/protocol.ts":
    "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "packages/core/src/mcp/catalog.ts":
    "73c1fc880e8ba47485ccf9ee01cfea6169a236b8f634bea236ac1d1bceae11aa",
  "packages/core/src/mcp/notification.ts":
    "32ac0714a6f5c7224d602acee00c27a7445df56c331500c08f4288b3ae6552c8",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/core/src/mcp/negotiation.ts":
    "5df67b1bec485c123844444595f2560e39ef4c3fd447a6ce4bb1db06b4a2c132",
  "packages/core/src/mcp/background.ts":
    "740bc55b19ac83aa95c8a25d41f3cd6ddf98e3e470ed2fde1bf7e249db3a5872",
});

// A failed original graph remains reachable and blocks admission of another fixture.
let currentFixture;
let retainedFailure;

export async function createProtocolFixture() {
  if (retainedFailure !== undefined) throw retainedFailure.cause;
  const state = {
    denied: 0,
    loaded: new Set(),
    calls: [],
    configurations: [],
    portFailures: [],
    deferred: new Set(),
    owners: [],
    closed: false,
  };
  currentFixture = { state };
  const deny = (label) => {
    state.denied++;
    throw new Error("MCP S1 fixture denied: " + label);
  };
  let now = 1_000_000,
    timerId = 0,
    timerRuns = 0;
  const timers = new Map();
  currentFixture.timers = timers;
  function schedule(callback, milliseconds, ...args) {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 120_000);
    assert.ok(timers.size < 256 && timerId < 4096);
    const token = {
      id: ++timerId,
      unref() {
        return this;
      },
      ref() {
        return this;
      },
    };
    timers.set(token, {
      at: now + milliseconds,
      callback,
      args,
      signalOnly: false,
    });
    return token;
  }
  class ManualDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [now] : args));
    }
    static now() {
      return now;
    }
  }
  class ManualAbortSignal extends AbortSignal {
    static timeout(milliseconds) {
      const controller = new AbortController();
      const token = schedule(
        () => controller.abort(new DOMException("Timeout", "TimeoutError")),
        milliseconds,
      );
      timers.get(token).signalOnly = true;
      return controller.signal;
    }
  }
  async function advance(milliseconds) {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 120_000);
    const target = now + milliseconds;
    for (;;) {
      const next = [...timers]
        .filter(([, row]) => row.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) break;
      assert.ok(++timerRuns <= 4096, "Finite manual timer budget");
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback(...next[1].args);
      await Promise.resolve();
    }
    now = target;
    for (let count = 0; count < 12; count++) await Promise.resolve();
  }
  const context = createContext(
    {
      Buffer,
      TextEncoder,
      TextDecoder,
      URL,
      Error,
      TypeError,
      RangeError,
      AggregateError,
      DOMException,
      Date: ManualDate,
      AbortController,
      AbortSignal: ManualAbortSignal,
      setTimeout: schedule,
      clearTimeout: (token) => timers.delete(token),
      setInterval: () => deny("interval"),
      fetch: () => deny("network"),
      console: {
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const sources = new Map(),
    modules = new Map();
  Object.assign(currentFixture, { context, sources, modules });
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  assert.ok(Object.keys(sourcePins).length >= 1 && Object.keys(sourcePins).length <= 12);
  const compilerWrites = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      compilerWrites.set(key, ts.sys[key]);
      ts.sys[key] = () => deny("compiler " + key);
    }
    for (const [relative, pin] of Object.entries(sourcePins)) {
      assert.match(relative, /^packages\/core\/src\/mcp\/[a-z-]+\.ts$/);
      assert.match(pin, /^[a-f0-9]{64}$/);
      const url = new URL(relative, repo),
        raw = readFileSync(url, "utf8");
      assert.ok(Buffer.byteLength(raw) <= 128 * 1024);
      assert.equal(hash(raw), pin, relative);
      const result = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      assert.equal(
        result.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
      );
      sources.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of compilerWrites) ts.sys[key] = value;
  }
  function unitFor(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const code = sources.get(identifier);
    if (code === undefined) return deny("unreviewed import " + identifier);
    state.loaded.add(identifier.slice(repo.href.length));
    const unit = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: () => deny("dynamic import"),
    });
    modules.set(identifier, unit);
    return unit;
  }
  async function load(relative) {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked")
      await unit.link((specifier, parent) => {
        if (!specifier.startsWith(".")) return deny("native or external import " + specifier);
        return unitFor(new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts"));
      });
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  }
  function defer() {
    assert.ok(state.deferred.size < 96);
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    promise.catch(() => {});
    const entry = { promise, reject };
    state.deferred.add(entry);
    const finish = (fn, value) => {
      assert.ok(state.deferred.delete(entry), "A finite deferred response settles once");
      fn(value);
    };
    return {
      promise,
      resolve: (value) => finish(resolve, value),
      reject: (error) => finish(reject, error),
    };
  }
  let peerCount = 0,
    wireBytes = 0;
  const peerStates = [];
  currentFixture.peerStates = peerStates;
  function peer({ kind = "stdio", configure = true } = {}) {
    assert.ok(++peerCount <= 64);
    const plans = [],
      messages = [],
      callbacks = [],
      closeCallbacks = [];
    const owned = { plans, messages, closed: false, drains: 0, configure: [] };
    peerStates.push(owned);
    function bounded(message) {
      const bytes = Buffer.byteLength(JSON.stringify(message));
      assert.ok(bytes <= 5 * 1024 * 1024);
      wireBytes += bytes;
      assert.ok(wireBytes <= 64 * 1024 * 1024 && state.calls.length <= 2048);
    }
    const receive = (message) => {
      bounded(message);
      for (const callback of callbacks) callback(message);
    };
    const transport = {
      // Fixture null selects a genuinely absent optional kind, not an invalid wire value.
      ...(kind === null ? {} : { kind }),
      diagnostics: "finite transport",
      onMessage(callback) {
        assert.ok(callbacks.length < 2);
        callbacks.push(callback);
      },
      onClose(callback) {
        assert.ok(closeCallbacks.length < 4);
        closeCallbacks.push(callback);
      },
      async send(message, options = {}) {
        try {
          assert.ok(!state.closed && !owned.closed && state.calls.length < 2048);
          options.beforeSend?.();
          if (options.signal?.aborted) throw options.signal.reason;
          bounded(message);
          messages.push(message);
          state.calls.push({ peer: owned, message });
          const plan = plans.shift();
          assert.ok(plan, "Every finite send has an explicit protocol plan");
          assert.equal(message.method ?? "<response>", plan.method);
          await plan.run(message, options);
        } catch (error) {
          if (error?.code === "ERR_ASSERTION") state.portFailures.push(error);
          throw error;
        }
      },
      close() {
        if (owned.closed) return;
        owned.closed = true;
        for (const callback of closeCallbacks) callback();
      },
      async drain() {
        owned.drains++;
      },
      ...(configure
        ? {
            configureProtocol(value) {
              owned.configure.push(value);
              state.configurations.push(value);
            },
          }
        : {}),
    };
    const step = (method, run = () => undefined) => {
      assert.ok(plans.length < 128);
      plans.push({ method, run });
    };
    return {
      transport,
      owned,
      messages,
      receive,
      step,
      result(message, result) {
        receive({ jsonrpc: "2.0", id: message.id, result });
      },
      error(message, code, text) {
        receive({
          jsonrpc: "2.0",
          id: message.id,
          error: { code, message: text },
        });
      },
      respond(method, result) {
        step(method, (message) => receive({ jsonrpc: "2.0", id: message.id, result }));
      },
    };
  }
  const api = await load("packages/core/src/mcp/client.ts");
  return {
    state,
    api,
    peer,
    defer,
    advance,
    own(connection) {
      assert.ok(state.owners.length < 64);
      state.owners.push(connection);
      return connection;
    },
    async settle() {
      for (let count = 0; count < 16; count++) await Promise.resolve();
    },
    timerCount() {
      return [...timers.values()].filter((row) => !row.signalOnly).length;
    },
    async close() {
      // A successful body must settle its work before normal connection retirement.
      assert.equal(state.deferred.size, 0, "Body settles every original controlled response");
      assert.ok(
        peerStates.every((row) => row.plans.length === 0),
        "All wire plans consumed",
      );
      assert.equal(
        [...timers.values()].filter((row) => !row.signalOnly).length,
        0,
        "No owned request timer before cleanup",
      );
      assert.deepEqual(state.portFailures, []);
      assert.equal(state.denied, 0);
      assert.deepEqual([...state.loaded].sort(), Object.keys(sourcePins).sort());
      for (const owner of state.owners) {
        owner.close();
        const originalDrain = owner.drain();
        await originalDrain;
      }
      assert.ok(
        peerStates.every((row) => row.closed && row.drains > 0),
        "Original finite transports closed and drained",
      );
      assert.equal(state.deferred.size, 0);
      assert.equal(state.portFailures.length, 0);
      assert.equal(state.denied, 0);
      assert.ok([...timers.values()].every((row) => row.signalOnly));
      // These are retained RAM deadlines, not external timers or completion evidence.
      state.remainingSignalOnlyDeadlines = [...timers];
      state.closed = true;
    },
  };
}

export async function withProtocolFixture(run) {
  if (retainedFailure !== undefined) throw retainedFailure.cause;
  let fixture;
  try {
    fixture = await createProtocolFixture();
    await run(fixture);
    await fixture.close();
    currentFixture = undefined;
  } catch (cause) {
    retainedFailure = { fixture: fixture ?? currentFixture, cause };
    throw cause;
  }
}
