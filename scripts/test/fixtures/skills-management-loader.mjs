// DDD22 S6 NEW: actual browser and strict SkillClient; no business filesystem or transport.
import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule } from "node:vm";

const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repo = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
export const sourcePins = Object.freeze({
  // Actual source bytes fixed after ROOT final production freeze; mismatches fail closed.
  "packages/cli/src/tui/skill-browser.ts":
    "eb0829a7c37b33c1cd5927ecc83bf75d68be3b152106ff3ef551b9ab3f98719b",
  "packages/api/src/skill-client.ts":
    "ef54e7bec05c0e70cf23b3e0e059157da5427b7c1a5c9b4e83bf447090c46e0c",
  "packages/api/src/skills-protocol.ts":
    "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
});

export async function createSkillManagementFixture() {
  const state = { denied: 0, loaded: new Set(), calls: [], pending: new Set(), closed: false };
  const deny = (label) => {
    state.denied++;
    throw new Error("S6 management fixture denied: " + label);
  };
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      Buffer,
      TextEncoder,
      TextDecoder,
      URL,
      fetch: () => deny("network"),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("interval"),
      console: {
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const sourceCode = new Map(),
    zodCode = new Map(),
    modules = new Map();
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const previous = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      previous.set(key, ts.sys[key]);
      ts.sys[key] = () => deny("compiler " + key);
    }
    for (const [relative, pin] of Object.entries(sourcePins)) {
      const url = new URL(relative, repo),
        raw = readFileSync(url, "utf8");
      assert.match(pin, /^[a-f0-9]{64}$/);
      assert.equal(hash(raw), pin, relative);
      const result = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        result.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
      );
      sourceCode.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of previous) ts.sys[key] = value;
  }
  const readZod = (identifier) => {
    if (zodCode.has(identifier)) return;
    assert.ok(
      identifier.startsWith(zodRoot.href) && identifier.endsWith(".js") && zodCode.size < 128,
    );
    const raw = readFileSync(new URL(identifier), "utf8");
    assert.ok(Buffer.byteLength(raw) < 512 * 1024);
    zodCode.set(identifier, raw);
    for (const match of raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)) {
      assert.ok(match[1].startsWith("."));
      readZod(new URL(match[1], identifier).href);
    }
  };
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
  readZod(new URL("index.js", zodRoot).href);
  assert.equal(zodCode.size, 95);
  assert.equal(
    hash(
      [...zodCode]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([url, raw]) => url.slice(zodRoot.href.length) + "\0" + hash(raw) + "\n")
        .join(""),
    ),
    "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
  );
  function unitFor(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const code = sourceCode.get(identifier) ?? zodCode.get(identifier);
    if (code === undefined) return deny("unreviewed module " + identifier);
    if (sourceCode.has(identifier)) state.loaded.add(identifier.slice(repo.href.length));
    const unit = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: () => deny("dynamic import"),
    });
    modules.set(identifier, unit);
    return unit;
  }
  function link(specifier, parent) {
    if (specifier === "zod") return unitFor(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      let identifier = new URL(specifier, parent.identifier).href;
      if (sourceCode.has(parent.identifier)) identifier = identifier.replace(/\.js$/, ".ts");
      return unitFor(identifier);
    }
    return deny("import " + specifier);
  }
  async function load(relative) {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  }
  const browser = await load("packages/cli/src/tui/skill-browser.ts");
  const api = await load("packages/api/src/skill-client.ts");
  let requests = 0,
    peers = 0;
  const peerPlans = [],
    deferred = new Map();
  function peer({ supported = true } = {}) {
    assert.ok(peers++ < 8);
    const owner = {},
      plans = [];
    let current = true;
    peerPlans.push(plans);
    const connection = {
      supported,
      isCurrent: () => current,
      async call(method, params) {
        assert.ok(!state.closed && requests++ < 192);
        assert.ok(["skills/catalog", "skills/set"].includes(method));
        assert.ok(Buffer.byteLength(JSON.stringify(params)) < 8192);
        state.calls.push({ owner, method, params });
        const plan = plans.shift();
        assert.ok(plan, "Every finite RPC must have an explicit plan");
        assert.equal(method, plan.method);
        plan.check?.(params);
        return await plan.reply();
      },
    };
    const client = api.createSkillClient(connection);
    return {
      owner,
      client,
      plans,
      transport: {
        owner,
        isCurrent: () => current,
        catalog: (params) => client.catalog(params),
        set: (params) => client.set(params),
      },
      invalidate() {
        current = false;
      },
      plan(method, value, check) {
        assert.ok(plans.length < 96);
        plans.push({ method, check, reply: () => value });
      },
      fail(method, error) {
        assert.ok(plans.length < 96);
        plans.push({
          method,
          reply: () => {
            throw error;
          },
        });
      },
      hold(method, check) {
        let resolve, reject;
        const promise = new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        });
        promise.catch(() => {});
        state.pending.add(promise);
        deferred.set(promise, reject);
        const finish = (fn, value) => {
          assert.ok(state.pending.delete(promise));
          deferred.delete(promise);
          fn(value);
        };
        plans.push({ method, check, reply: () => promise });
        return {
          resolve: (value) => finish(resolve, value),
          reject: (error) => finish(reject, error),
        };
      },
    };
  }
  return {
    state,
    browser,
    api,
    peer,
    async close() {
      state.closed = true;
      const unfinished = [...state.pending];
      for (const [promise, reject] of deferred) {
        reject(new Error("Fixture owner closed"));
        state.pending.delete(promise);
      }
      deferred.clear();
      await Promise.allSettled(unfinished);
      assert.equal(unfinished.length, 0, "Normal body must settle every finite response");
      assert.ok(
        peerPlans.every((plans) => plans.length === 0),
        "Every explicit RPC plan must be consumed",
      );
      assert.equal(state.denied, 0);
      assert.deepEqual([...state.loaded].sort(), Object.keys(sourcePins).sort());
    },
  };
}
