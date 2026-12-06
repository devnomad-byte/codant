// S5 NEW: real package, publisher, Actions/Lease and both Worker loops; native IO denied.
import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { finitePublishingFiles, dataRoot, workspaceRoot } from "./skills-publishing-fs.mjs";
export { dataRoot, workspaceRoot, projectRoot, userRoot } from "./skills-publishing-fs.mjs";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repository = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
import { installPublishingPorts } from "./skills-publishing-ports.mjs";
import { productionPins } from "./skills-publishing-pins.mjs";
export { productionPins };
import { finiteGithubTransport } from "./skills-publishing-network.mjs";
import { finitePublishingBus } from "./skills-publishing-bus.mjs";
const fixturePins = {
  "./skills-publishing-pins.mjs":
    "2511366a55f53917cba60b1fc543b21b5e0637065c07ab110078ab4bfca53961",
  "./skills-publishing-fs.mjs": "c14ffac557671b40f8582549dd203e16acdf228f75589a80348ecf8b5e398cd7",
  "./skills-publishing-ports.mjs":
    "295c79cc6e3595b0c26e83fae93f8516d5a12e5d08f5c53f8bd33f7aeff3301b",
  "./skills-publishing-network.mjs":
    "f0be68156758f200d2313b3f1df87e53804a4be4044b5872cd1adf10da5ffab6",
  "./skills-publishing-bus.mjs": "721fe090a63e7eff9f3e92ec21c5d9de5f97950e221a408eff3c49a3eee0359d",
  "./skills-publishing-helpers.mjs":
    "f01fcf7adbb83768ea433a33b478bfa7b709bae831379a70010062b32670dc8f",
};

function parserDependencies(context, deny) {
  const manifestBytes = readFileSync(new URL("../yaml-2.9.1-extracted.json", yamlRoot));
  assert.equal(
    hash(manifestBytes),
    "1e910fbf1ea4c8ef88c826787a8ff8ab745bd232cfbec3d40c45bf7eb3aba8d1",
  );
  const manifest = JSON.parse(manifestBytes),
    yamlCode = new Map(),
    yamlModules = new Map();
  assert.equal(manifest.version, "2.9.1");
  assert.equal(manifest.fileCount, 233);
  assert.equal(manifest.manifest.length, 233);
  for (const row of manifest.manifest) {
    assert.ok(row.path.startsWith("package/") && !row.path.includes(".."));
    const url = new URL(row.path.slice(8), yamlRoot);
    assert.ok(url.href.startsWith(yamlRoot.href));
    const raw = readFileSync(url);
    assert.equal(raw.length, row.bytes);
    assert.equal(hash(raw), row.sha256);
    if (row.path.startsWith("package/dist/") && row.path.endsWith(".js"))
      yamlCode.set(url.href, raw.toString("utf8"));
  }
  const requireYaml = (identifier) => {
    if (yamlModules.has(identifier)) return yamlModules.get(identifier).exports;
    const source = yamlCode.get(identifier);
    if (source === undefined) return deny("unreviewed YAML module");
    const value = { exports: {} };
    yamlModules.set(identifier, value);
    const require = (specifier) => {
      if (specifier === "process")
        return Object.freeze({ env: Object.freeze({}), emitWarning: () => deny("YAML warning") });
      if (specifier === "buffer") return Object.freeze({ Buffer });
      if (!specifier.startsWith(".")) return deny(`YAML native ${specifier}`);
      return requireYaml(new URL(specifier, identifier).href);
    };
    new Script(`(function(exports,require,module){\n${source}\n})`, {
      filename: identifier,
    }).runInContext(context, { timeout: 1000 })(value.exports, require, value);
    return value.exports;
  };
  const yaml = requireYaml(new URL("dist/index.js", yamlRoot).href),
    zodCode = new Map();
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
  return { yaml, zodCode };
}

export async function createPublishingFixture(options = {}) {
  const virtualPlatform = options.platform ?? "linux";
  assert.ok(["linux", "win32"].includes(virtualPlatform));
  const state = {
    denied: 0,
    loaded: new Set(),
    closed: false,
    timers: new Set(),
    requests: [],
    plans: [],
    events: [],
    hooks: [],
    busCalls: [],
    actions: [],
    approvals: [],
  };
  const deny = (label) => {
    state.denied++;
    throw new Error("S5 denied: " + label);
  };
  const net = finiteGithubTransport(deny);
  const environment = { CODANT_DATA_DIR: dataRoot };
  const versions = { node: "22.22.1" };
  const context = createContext(
    {
      Buffer,
      structuredClone,
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      process: Object.freeze({
        platform: virtualPlatform,
        env: environment,
        versions,
        execPath: path.resolve("/.fixed-runtime/node"),
        execArgv: ["--use-env-proxy"],
        cwd: () => workspaceRoot,
        stderr: { write: () => deny("diagnostic") },
      }),
      console: Object.freeze({
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      }),
      fetch: net.fetch,
      setTimeout(callback, duration) {
        assert.ok([15000, 120000].includes(duration));
        assert.ok(state.timers.size < 12);
        const timer = { callback, duration };
        state.timers.add(timer);
        return timer;
      },
      clearTimeout(timer) {
        state.timers.delete(timer);
      },
      setInterval(callback, duration) {
        assert.equal(duration, 30_000);
        assert.ok(state.timers.size < 8);
        const timer = { callback, unref() {} };
        state.timers.add(timer);
        return timer;
      },
      clearInterval(timer) {
        state.timers.delete(timer);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const RealmError = new Script("Error").runInContext(context);
  const fs = finitePublishingFiles(deny, (code) => Object.assign(new RealmError(code), { code }), {
    nativeExecutable: virtualPlatform !== "win32",
  });
  for (const [relative, pin] of Object.entries(fixturePins))
    assert.equal(hash(readFileSync(new URL(relative, import.meta.url))), pin, relative);
  const sources = new Map(),
    modules = new Map(),
    ports = new Map(),
    owners = new Set(),
    pending = new Set(),
    controllers = new Set();
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const previous = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      previous.set(key, ts.sys[key]);
      ts.sys[key] = () => deny("compiler " + key);
    }
    for (const [relative, pin] of Object.entries(productionPins)) {
      const url = new URL(relative, repository),
        raw = readFileSync(url, "utf8");
      assert.equal(hash(raw), pin, relative);
      const result = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.equal(
        result.diagnostics?.filter((entry) => entry.category === ts.DiagnosticCategory.Error)
          .length ?? 0,
        0,
      );
      sources.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of previous) ts.sys[key] = value;
  }
  const { yaml, zodCode } = parserDependencies(context, deny);
  for (const [name, values] of [
    ["node:fs/promises", fs.fs],
    ["node:fs", fs.sync],
    ["node:url", { fileURLToPath }],
    ["node:path", { ...path }],
    ["node:crypto", { createHash, createHmac, timingSafeEqual, randomUUID }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => deny("homedir") }],
    ["yaml", yaml],
  ])
    ports.set(name, values);
  const replace = (relative, values) => {
    assert.ok(
      !Object.hasOwn(productionPins, relative),
      "Real tested source must not be replaced: " + relative,
    );
    ports.set(new URL(relative, repository).href, values);
  };
  const actuators = installPublishingPorts({ state, deny, replace, RealmError });
  const unitFor = (identifier) => {
    if (modules.has(identifier)) return modules.get(identifier);
    let unit;
    if (ports.has(identifier)) {
      const values = ports.get(identifier);
      unit = new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier },
      );
    } else {
      const code = sources.get(identifier) ?? zodCode.get(identifier);
      if (code === undefined) return deny("module " + identifier);
      if (sources.has(identifier)) state.loaded.add(identifier.slice(repository.href.length));
      unit = new SourceTextModule(code, {
        context,
        identifier,
        initializeImportMeta(meta) {
          meta.url = identifier;
        },
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, unit);
    return unit;
  };
  const link = (specifier, parent) => {
    if (ports.has(specifier)) return unitFor(specifier);
    if (specifier === "zod") return unitFor(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      let identifier = new URL(specifier, parent.identifier).href;
      if (sources.has(parent.identifier)) identifier = identifier.replace(/\.js$/, ".ts");
      return unitFor(identifier);
    }
    return deny("import " + specifier);
  };
  const load = async (name) => {
    const relative = "packages/core/src/" + name + ".ts";
    assert.ok(Object.hasOwn(productionPins, relative));
    const unit = unitFor(new URL(relative, repository).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  };
  const worker = await load("ant/worker"),
    toolExecution = await load("ant/worker-tool-execution");
  const execution = await load("skills/execution"),
    skillTools = await load("skills/skill-tools");
  const reads = await load("ant/tool-read"),
    scout = await load("ant/scout");
  const skillContext = await load("context/skill-context"),
    request = await load("context/request-view");
  const estimate = await load("context/estimate");
  const bundle = await load("skills/bundle"),
    bundleRead = await load("skills/bundle-read"),
    bundleWrite = await load("skills/bundle-write");
  const packages = await load("skills/package-tools"),
    publication = await load("skills/publication-state"),
    github = await load("skills/github-package");
  const publishing = await load("ant/skill-publish-action"),
    importing = await load("ant/skill-import-action"),
    management = await load("ant/skill-package-action");
  const authority = await load("ant/worker-write-authority"),
    writeDomain = await load("ant/write-domain");
  const actionModule = await load("bus/action-commands"),
    leaseModule = await load("bus/lease-commands"),
    executionSchema = await load("bus/execution-state");
  const actualBus = finitePublishingBus({
    ...actionModule,
    ...leaseModule,
    state,
    storageError: actuators.BusStorageError,
    executionSchema: executionSchema.executionControlSchema,
    actionBudget: options.actionBudget,
  });
  return {
    state,
    fs,
    ...actuators,
    ...actualBus,
    net,
    environment,
    versions,
    bundle,
    bundleRead,
    bundleWrite,
    packages,
    publication,
    github,
    publishing,
    importing,
    management,
    authority,
    writeDomain,
    worker,
    toolExecution,
    execution,
    skillTools,
    reads,
    scout,
    skillContext,
    request,
    estimate,
    deny,
    hash,
    load,
    error: (message) => new RealmError(message),
    owner() {
      const owner = new reads.ToolReadOwner();
      owners.add(owner);
      return owner;
    },
    controller() {
      const value = new AbortController();
      controllers.add(value);
      return value;
    },
    own(promise) {
      pending.add(promise);
      void promise.then(
        () => pending.delete(promise),
        () => pending.delete(promise),
      );
      return promise;
    },
    async close() {
      const failures = [];
      actuators.release();
      state.storageFault = undefined;
      state.approvalHook = undefined;
      net.modify(undefined);
      fs.onIO(undefined);
      for (const controller of controllers) controller.abort(new RealmError("fixture closing"));
      await Promise.allSettled([...pending]);
      fs.clearCloseFaults();
      for (const owner of owners) {
        try {
          failures.push(...(await owner.drain()));
        } catch (error) {
          failures.push(error);
        }
      }
      for (const check of [
        () => fs.assertSettled(),
        () => net.assertSettled(),
        () => assert.equal(state.denied, 0),
        () => assert.equal(state.timers.size, 0),
        () => assert.equal(pending.size, 0),
        () => assert.equal(state.plans.length, 0),
        () => assert.deepEqual([...state.loaded].sort(), Object.keys(productionPins).sort()),
      ]) {
        try {
          check();
        } catch (error) {
          failures.push(error);
        }
      }
      state.closed = true;
      if (failures.length)
        throw new AggregateError(failures, "S5 original resource owners did not settle");
    },
  };
}
