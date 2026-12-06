// DDD24 NEW B/C3: ROOT alone evaluates this exact closed source graph.
import { compilerEntry } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createExecIntegrationPorts } from "./exec-integration-ports.mjs";
import { createIntegrationFiles } from "./exec-integration-files.mjs";
import { createIntegrationPeer } from "./exec-integration-peer.mjs";
import { createIntegrationNative } from "./exec-integration-native.mjs";
import {
  integrationSourcePins,
  integrationFixturePins,
  integrationAliases,
  integrationDirectAliases,
} from "./exec-integration-pins.mjs";
import {
  integrationExtraVendorPins,
  integrationVendorAliases,
} from "./exec-integration-vendors.mjs";
import { runtimeVendorPins, runtimeVendorRoots } from "./mcp-runtime-vendors.mjs";
export { integrationSourcePins, integrationFixturePins } from "./exec-integration-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");

async function initializeIntegration(ports) {
  const { guard, deny, state } = ports;
  // The empty admission fails before all cache/source/compiler reads and evaluation.
  guard(() => {
    assert.ok(
      Object.keys(integrationSourcePins).length > 0 &&
        Object.keys(integrationSourcePins).length <= 512,
      "B/C3 source closure has not been frozen",
    );
    assert.ok(
      Object.keys(integrationFixturePins).length > 0 &&
        Object.keys(integrationFixturePins).length <= 32,
      "B/C3 fixture closure has not been frozen",
    );
  })();
  const readPinned = guard((file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const raw = readFileSync(file);
    assert.equal(raw.length, info.size);
    assert.equal(hash(raw), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  });
  for (const [relative, pin] of Object.entries(integrationFixturePins))
    readPinned(new URL(relative, repo), pin, 256 * 1024);
  const vendors = new Map();
  let vendorBytes = 0;
  guard(() => {
    assert.equal(Object.keys(runtimeVendorPins).length, 96);
    assert.equal(Object.keys(integrationExtraVendorPins).length, 85);
  })();
  for (const [id, [bytes, pin]] of Object.entries(runtimeVendorPins)) {
    guard(() => {
      const root = id.startsWith("zod/") ? "zod" : "smol-toml";
      assert.ok(id.startsWith(root + "/") && !id.split("/").includes(".."));
      const raw = readPinned(runtimeVendorRoots[root] + id.slice(root.length + 1), pin, 128 * 1024);
      assert.equal(Buffer.byteLength(raw), bytes);
      assert.ok((vendorBytes += bytes) <= 4 * 1024 * 1024);
      vendors.set(id, { code: raw, format: "cjs" });
    })();
  }
  for (const [id, row] of Object.entries(integrationExtraVendorPins)) {
    guard(() => {
      assert.equal(row.id, id);
      assert.ok(["esm", "cjs"].includes(row.format));
      assert.ok(!id.split("/").includes(".."));
      const raw = readPinned(row.path, row.sha256, 128 * 1024);
      assert.equal(Buffer.byteLength(raw), row.bytes);
      assert.ok((vendorBytes += row.bytes) <= 4 * 1024 * 1024);
      vendors.set(id, { code: raw, format: row.format });
    })();
  }
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = createRequire(import.meta.url)(compiler);
  guard(() => assert.equal(ts.version, "5.9.3"))();
  const sources = new Map(),
    originalWrites = new Map();
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      originalWrites.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    let sourceBytes = 0;
    for (const [relative, pin] of Object.entries(integrationSourcePins)) {
      guard(() => {
        assert.match(relative, /^packages\/(?:core|api|cli)\/src\/[a-zA-Z0-9_/-]+\.ts$/);
        const url = new URL(relative, repo),
          raw = readPinned(url, pin, 128 * 1024);
        assert.ok((sourceBytes += Buffer.byteLength(raw)) <= 16 * 1024 * 1024);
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
  const files = createIntegrationFiles(ports),
    peer = createIntegrationPeer(ports),
    nativePorts = createIntegrationNative(ports, files, peer);
  const context = createContext(
    {
      ...nativePorts.globals,
      process: Object.freeze({
        env: Object.freeze({ CODANT_DATA_DIR: "/exec-integration/state" }),
        argv: [],
        platform: "linux",
        cwd: () => "/exec-integration/project",
        stderr: { write: () => deny("unbound diagnostic output") },
        exit: () => deny("process.exit"),
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const parseJson = new Script("(text) => JSON.parse(text)", {
    filename: "finite:integration-receiver",
    importModuleDynamically: () => deny("receiver dynamic import"),
  }).runInContext(context, { timeout: 1000 });
  const clone = guard((value, maximum = 32 * 1024 * 1024) => {
    const text = JSON.stringify(value);
    ports.bytes(text, maximum);
    return parseJson(text);
  });
  const receiverError = new Script(
    "(message,code) => { const error = new Error(message); if(code !== undefined) error.code = code; return error; }",
    {
      filename: "finite:integration-io-error",
      importModuleDynamically: () => deny("IO error dynamic import"),
    },
  ).runInContext(context, { timeout: 1000 });
  const error = guard((message, code) => {
    ports.bytes(message, 4096);
    return receiverError(message, code);
  });
  files.setFailureFactory(error);
  context.structuredClone = guard((value) => clone(value, 1024 * 1024));
  const modules = new Map(),
    cjsCache = new Map();
  const synthetic = guard((id, value) => {
    if (modules.has(id)) return modules.get(id);
    const names = [...new Set(["default", ...Object.keys(value)])];
    const unit = new SyntheticModule(
      names,
      function () {
        this.setExport("default", value);
        for (const name of names) if (name !== "default") this.setExport(name, value[name]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  });
  const requireVendor = guard((id) => {
    if (cjsCache.has(id)) return cjsCache.get(id).exports;
    const row = vendors.get(id);
    if (row?.format !== "cjs") return deny("CJS vendor " + id);
    const module = { exports: {} };
    cjsCache.set(id, module);
    state.vendors.add(id);
    const require = guard((specifier) => {
      assert.equal(typeof specifier, "string");
      if (specifier === "node:buffer") return { Buffer };
      if (specifier === "buffer") {
        assert.equal(id, "yaml/dist/schema/yaml-1.1/binary.js");
        return { Buffer };
      }
      if (specifier === "process") {
        assert.ok(
          [
            "yaml/dist/compose/composer.js",
            "yaml/dist/parse/parser.js",
            "yaml/dist/log.js",
          ].includes(id),
        );
        return Object.freeze({
          env: Object.freeze({}),
          emitWarning: () => deny("unselected YAML warning"),
        });
      }
      if (!specifier.startsWith(".")) return deny("vendor native/dynamic require " + specifier);
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier));
      const exact = [
        base,
        base + ".cjs",
        base + ".js",
        base + "/index.cjs",
        base + "/index.js",
      ].find((candidate) => vendors.has(candidate));
      return exact === undefined ? deny("vendor relative " + base) : requireVendor(exact);
    });
    const factory = new Script(
      "(function(exports,require,module,__filename,__dirname){\n" + row.code + "\n})",
      { filename: "locked:" + id, importModuleDynamically: () => deny("vendor dynamic import") },
    ).runInContext(context, { timeout: 1000 });
    factory(module.exports, require, module, id, path.posix.dirname(id));
    return module.exports;
  });
  const resolveVendor = guard((specifier, parentId) => {
    if (integrationVendorAliases[specifier] !== undefined)
      return integrationVendorAliases[specifier];
    if (specifier.startsWith(".")) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(parentId), specifier));
      if (vendors.has(target)) return target;
    }
    return deny("vendor ESM import " + specifier);
  });
  const vendorUnit = guard((id) => {
    const row = vendors.get(id);
    if (!row) return deny("vendor " + id);
    if (row.format === "cjs") return synthetic("locked:" + id, requireVendor(id));
    const key = "locked:" + id;
    if (modules.has(key)) return modules.get(key);
    const unit = new SourceTextModule(row.code, {
      context,
      identifier: key,
      importModuleDynamically: () => deny("vendor dynamic import"),
    });
    modules.set(key, unit);
    state.vendors.add(id);
    return unit;
  });
  const unitFor = guard((url) => {
    if (modules.has(url)) return modules.get(url);
    const code = sources.get(url);
    if (code === undefined) return deny("source " + url);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      initializeImportMeta(meta) {
        meta.url = url;
      },
      importModuleDynamically: guard(async (specifier, parent) => {
        assert.equal(parent.identifier, new URL("packages/cli/src/index.ts", repo).href);
        assert.ok(["./exec-arguments.js", "./exec.js", "./exec-output.js"].includes(specifier));
        const target = unitFor(new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href);
        if (target.status === "unlinked") await target.link(link);
        if (target.status === "linked") await target.evaluate({ timeout: 1000 });
        assert.equal(target.status, "evaluated");
        return target;
      }),
    });
    modules.set(url, unit);
    return unit;
  });
  const aliasUnit = guard((specifier) => {
    const key = "actual-alias:" + specifier;
    if (modules.has(key)) return modules.get(key);
    const exports = integrationAliases[specifier];
    if (!exports) return deny("package namespace " + specifier);
    const code = Object.entries(exports)
      .map(([name, relative]) => {
        assert.match(name, /^[A-Za-z_$][A-Za-z0-9_$]*$/);
        assert.ok(Object.hasOwn(integrationSourcePins, relative));
        return "export { " + name + " } from " + JSON.stringify(new URL(relative, repo).href) + ";";
      })
      .join("\n");
    const unit = new SourceTextModule(code, {
      context,
      identifier: key,
      importModuleDynamically: () => deny("alias dynamic import"),
    });
    modules.set(key, unit);
    return unit;
  });
  const unusedPatterns = {
    Minimatch: class {
      constructor() {
        deny("unselected glob dependency");
      }
    },
    AST: class {
      constructor() {
        deny("unselected glob AST");
      }
    },
    RE2JS: Object.freeze({ compile: () => deny("unselected tool regex dependency") }),
  };
  const link = guard((specifier, parent) => {
    if (Object.hasOwn(nativePorts.native, specifier))
      return synthetic("finite:" + specifier, nativePorts.native[specifier]);
    if (parent.identifier.startsWith("locked:"))
      return vendorUnit(resolveVendor(specifier, parent.identifier.slice(7)));
    if (specifier === "zod") return vendorUnit("zod/index.cjs");
    if (specifier === "smol-toml") return vendorUnit("smol-toml/dist/index.cjs");
    if (integrationVendorAliases[specifier] !== undefined)
      return vendorUnit(integrationVendorAliases[specifier]);
    if (specifier === "minimatch")
      return synthetic("deny:minimatch", {
        AST: unusedPatterns.AST,
        Minimatch: unusedPatterns.Minimatch,
      });
    if (specifier === "re2js") return synthetic("deny:re2js", { RE2JS: unusedPatterns.RE2JS });
    if (Object.hasOwn(integrationDirectAliases, specifier))
      return unitFor(new URL(integrationDirectAliases[specifier], repo).href);
    if (Object.hasOwn(integrationAliases, specifier)) return aliasUnit(specifier);
    if (specifier.startsWith(repo.href)) return unitFor(specifier);
    if (specifier.startsWith("."))
      return unitFor(new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href);
    return deny("unknown native/package import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(integrationSourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    for (const [id, candidate] of modules)
      if (id.startsWith(repo.href) && candidate.status === "evaluated")
        state.loaded.add(id.slice(repo.href.length));
    return unit.namespace;
  });
  const setProcess = guard((value) => {
    assert.ok(value && typeof value.cwd === "function");
    context.process = value;
  });
  return {
    ports,
    files,
    peer,
    load,
    clone,
    error,
    setProcess,
    nativePorts,
    sourceCount: Object.keys(integrationSourcePins).length,
  };
}

export async function withExecIntegration(operation) {
  const ports = createExecIntegrationPorts();
  let value, primary;
  try {
    ports.guard(() => assert.equal(typeof operation, "function"))();
    value = await operation(await initializeIntegration(ports));
  } catch (error) {
    primary = error ?? new Error("B/C3 body threw a nullish value", { cause: error });
  } finally {
    const failures = [];
    try {
      await ports.finish(primary);
    } catch (error) {
      failures.push(error);
    }
    try {
      ports.assertPorts();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "B/C3 body and original finally failures", {
        cause: failures[0],
      });
  }
  return value;
}
