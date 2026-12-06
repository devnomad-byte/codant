// DDD24 D NEW loader: final closure pins are filled only after source review and freeze.
import { compilerEntry } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createNursePorts, createNurseScenario } from "./nurse-runtime-ports.mjs";

export const sourcePins = Object.freeze({
  "packages/core/src/memory/scheduler.ts":
    "647fd39c00900bfc2cba912cd6c5b2c55512e508517b6f5a58d977355244c89c",
  "packages/api/src/scout-memory.ts":
    "76b0e242b6492cad4f68f6e3632eab0dd8d749fa6d15f407893738bb92e95f71",
  "packages/core/src/memory/antibody-source.ts":
    "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "packages/core/src/memory/store.ts":
    "1b8494508315209126043ac164a4564308df73c532d137c33890b8762ea43e5e",
  "packages/core/src/bus/command-draft.ts":
    "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "packages/core/src/memory/commit-engine.ts":
    "2d138f0815b5d39e0b0cf3a4cc6f5e761e51cf6fbfd5592c1761815e1ba63242",
  "packages/core/src/memory/session-source.ts":
    "3e08cb63cc94f2d4768b4fa484f3af303c28eaeef10d3b30da9312840b6ee6c8",
  "packages/api/src/default-swarm-owner.ts":
    "81afdaa3ade6d98c75c5779e86e80fd33d28a96fd17025efd15688d0383bce15",
  "packages/api/src/event-redaction.ts":
    "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
});
const fixturePins = Object.freeze({
  "scripts/test/fixtures/nurse-runtime-ports.mjs":
    "ae5e128bf91fcc50e0d8679594e1105ddb2a15beac42a09889c1357a999c2f45",
  "scripts/test/nurse-runtime.test.mjs":
    "33c814357b9219b3a3d277876975eb87146d87074bd58676f898168c96338136",
});
const repo = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const files = Object.freeze({
  scheduler: "packages/core/src/memory/scheduler.ts",
  scout: "packages/api/src/scout-memory.ts",
  antibody: "packages/core/src/memory/antibody-source.ts",
  store: "packages/core/src/memory/store.ts",
  bus: "packages/core/src/bus/command-draft.ts",
  deferred: "packages/core/src/memory/commit-engine.ts",
  changed: "packages/core/src/memory/session-source.ts",
  owner: "packages/api/src/default-swarm-owner.ts",
  redact: "packages/api/src/event-redaction.ts",
});

async function initializeRuntime(ports) {
  const { checked, deny, bounded } = ports;
  // Inert author stages deny before any compiler, cache or product-source reads/evaluation.
  checked(() => {
    assert.equal(Object.keys(sourcePins).length, 9, "Nurse source closure has not been frozen");
    assert.ok(Object.values(files).every((relative) => Object.hasOwn(sourcePins, relative)));
    assert.equal(
      Object.keys(fixturePins).length,
      2,
      "Nurse test/helper closure has not been frozen",
    );
  })();
  const readPinned = checked((file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const raw = readFileSync(file);
    assert.equal(raw.length, info.size);
    assert.equal(createHash("sha256").update(raw).digest("hex"), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  });
  for (const [relative, pin] of Object.entries(fixturePins)) {
    checked(() =>
      assert.ok(
        [
          "scripts/test/fixtures/nurse-runtime-ports.mjs",
          "scripts/test/nurse-runtime.test.mjs",
        ].includes(relative),
      ),
    )();
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = createRequire(import.meta.url)(compiler);
  checked(() => assert.equal(ts.version, "5.9.3"))();
  const sources = new Map(),
    originalWrites = new Map();
  let sourceBytes = 0;
  const projectClass = checked((ast, name) => {
    const declarations = ast.statements.filter(
      (node) => ts.isClassDeclaration(node) && node.name?.text === name,
    );
    assert.equal(declarations.length, 1);
    return declarations[0].getText(ast);
  });
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      originalWrites.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    for (const [relative, pin] of Object.entries(sourcePins)) {
      checked(() => {
        assert.ok(Object.values(files).includes(relative));
        const url = new URL(relative, repo);
        let raw = readPinned(url, pin, 128 * 1024);
        assert.ok((sourceBytes += Buffer.byteLength(raw)) <= 512 * 1024);
        const ast = ts.createSourceFile(
          relative,
          raw,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        assert.equal(ast.parseDiagnostics.length, 0);
        if (relative === files.bus) raw = projectClass(ast, "BusStorageError");
        if (relative === files.deferred) raw = projectClass(ast, "MemoryCommitDeferredError");
        if (relative === files.changed) raw = projectClass(ast, "MemorySourceChangedError");
        if (relative === files.store) {
          const declarations = ast.statements.filter(
            (node) => ts.isClassDeclaration(node) && node.name?.text === "MemoryStore",
          );
          assert.equal(declarations.length, 1);
          const methods = declarations[0].members.filter(
            (node) => ts.isMethodDeclaration(node) && node.name.getText(ast) === "pruneByUsage",
          );
          assert.equal(methods.length, 1);
          // Exact production Method text; only unrelated private effects/DB/mutation backend is finite.
          raw = `export class MemoryStorePrune {
            constructor(backend) { this.backend = backend; }
            get root() { return "/nurse-fixture/memory"; }
            get writeEnabled() { return this.backend.writeEnabled; }
            #assertOpen() { return this.backend.assertOpen(); }
            #db() { return this.backend.db(); }
            #mutate(operation) { return this.backend.mutate(operation); }
            #archiveWeak(id, cutoff, usage) { return this.backend.archiveWeak(id, cutoff, usage); }
            drain() { return this.backend.drain(); }
            ${methods[0].getText(ast)}
          }`;
        }
        const output = ts.transpileModule(raw, {
          fileName: fileURLToPath(url),
          reportDiagnostics: true,
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        });
        assert.equal(
          output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error)
            .length ?? 0,
          0,
          relative,
        );
        sources.set(url.href, output.outputText);
      })();
    }
  } finally {
    for (const [name, original] of originalWrites) ts.sys[name] = original;
  }
  const purePath = {};
  for (const name of ["isAbsolute", "join", "resolve", "dirname", "basename"])
    purePath[name] = checked((...args) => {
      assert.ok(args.length > 0 && args.length <= 8);
      for (const value of args) bounded(value, 256);
      return path.posix[name](...args);
    });
  let hashes = 0;
  const boundedHash = checked((algorithm) => {
    assert.equal(algorithm, "sha256");
    assert.ok(++hashes <= 64);
    const original = createHash(algorithm);
    let bytes = 0,
      done = false;
    const instance = {
      update: checked((text) => {
        assert.equal(done, false);
        bounded(text);
        bytes += Buffer.byteLength(text);
        assert.ok(bytes <= 65536);
        original.update(text);
        return instance;
      }),
      digest: checked((encoding) => {
        assert.equal(done, false);
        assert.equal(encoding, "hex");
        done = true;
        return original.digest(encoding);
      }),
    };
    return instance;
  });
  const process = new Proxy(Object.freeze({ stderr: Object.freeze({ write: ports.stderr }) }), {
    get(target, name) {
      return Object.hasOwn(target, name) ? target[name] : deny("process." + String(name));
    },
  });
  const context = createContext(
    {
      Date: ports.Date,
      AbortController: ports.AbortController,
      AbortSignal: ports.AbortSignal,
      URL,
      URLSearchParams,
      setInterval: ports.interval,
      clearInterval: ports.clearInterval,
      setTimeout: () => deny("timeout"),
      clearTimeout: () => deny("timeout clear"),
      fetch: () => deny("network"),
      process,
      console: new Proxy({}, { get: (_target, name) => () => deny("console." + String(name)) }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const synthetic = checked((id, value) => {
    if (modules.has(id)) return modules.get(id);
    const names = Object.keys(value);
    const unit = new SyntheticModule(
      names,
      function () {
        for (const name of names) this.setExport(name, value[name]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  });
  const unitFor = checked((url) => {
    if (modules.has(url)) return modules.get(url);
    const code = sources.get(url);
    if (code === undefined) return deny("source " + url);
    assert.ok(modules.size < 32);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      initializeImportMeta(meta) {
        meta.url = url;
      },
      importModuleDynamically: () => deny("source dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  });
  let activeScenario;
  const MemoryPipeline = new Proxy(function MemoryPipeline() {}, {
    apply: () => deny("unplanned Pipeline call"),
    construct: checked((_target, args) => {
      assert.equal(args.length, 1);
      assert.ok(activeScenario);
      return activeScenario.pipeline(args[0]);
    }),
  });
  const link = checked(async (specifier, parent) => {
    if (specifier === "node:path") return synthetic("finite:path", purePath);
    if (specifier === "node:crypto")
      return synthetic("finite:crypto", { randomUUID: ports.randomUUID, createHash: boundedHash });
    if (specifier === "node:fs/promises")
      return synthetic("deny:fs", { lstat: () => deny("business lstat") });
    if (specifier === "@codant/core/bus")
      return synthetic("original:bus", {
        BusStorageError: (await load(files.bus)).BusStorageError,
      });
    if (specifier === "@codant/core/memory") {
      const scheduler = await load(files.scheduler),
        antibody = await load(files.antibody);
      return synthetic("finite:memory", {
        MemoryScheduler: scheduler.MemoryScheduler,
        MemoryPipeline,
        MemoryAntibodyBindingError: antibody.MemoryAntibodyBindingError,
        memoryAntibodyWatermark: antibody.memoryAntibodyWatermark,
      });
    }
    if (specifier.startsWith("."))
      return unitFor(new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href);
    return deny("native/package import " + specifier);
  });
  const load = checked(async (relative) => {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    for (const [id, candidate] of modules)
      if (id.startsWith(repo.href) && candidate.status === "evaluated")
        ports.state.loaded.add(id.slice(repo.href.length));
    return unit.namespace;
  });
  const storeModule = await load(files.store),
    scenarios = new Set();
  const scenario = checked(() => {
    assert.ok(scenarios.size < 12);
    const instance = createNurseScenario(ports);
    instance.attachStore(new storeModule.MemoryStorePrune(instance.backend));
    scenarios.add(instance);
    return instance;
  });
  const select = checked((instance) => {
    assert.ok(scenarios.has(instance));
    activeScenario = instance;
  });
  const plain = checked((value) => {
    const text = JSON.stringify(value);
    bounded(text);
    return JSON.parse(text);
  });
  return { ports, files, load, scenario, select, plain };
}

export async function withNurseRuntime(operation) {
  const ports = createNursePorts();
  let primary, value;
  try {
    ports.checked(() => assert.equal(typeof operation, "function"))();
    value = await operation(await initializeRuntime(ports));
  } catch (error) {
    primary = error ?? new Error("nullish Nurse failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
