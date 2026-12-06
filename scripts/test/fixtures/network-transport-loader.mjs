// Source-only admission: ROOT alone transpiles/evaluates the exact small S2 graph.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";
import {
  networkTransportSourcePins,
  networkTransportFixturePins,
} from "./network-transport-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function initialize(ports) {
  const { state, deny } = ports;
  assert.ok(
    Object.keys(networkTransportSourcePins).length >= 2 &&
      Object.keys(networkTransportSourcePins).length <= 8,
    "S2 source admission not frozen",
  );
  assert.equal(
    Object.keys(networkTransportFixturePins).length,
    4,
    "S2 fixture admission not frozen",
  );
  const readPinned = (file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(hash(bytes), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  for (const [relative, pin] of Object.entries(networkTransportFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-transport-current\.test\.mjs|fixtures\/network-(?:transport-(?:loader|ports)|policy-ports)\.mjs)$/,
    );
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const sources = new Map(),
    writes = new Map();
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      writes.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    for (const [relative, pin] of Object.entries(networkTransportSourcePins)) {
      assert.match(relative, /^packages\/core\/src\/sandbox\/[a-z0-9-]+\.ts$/);
      const url = new URL(relative, repo),
        raw = readPinned(url, pin, 256 * 1024);
      const result = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        result.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
        relative,
      );
      sources.set(url.href, result.outputText);
    }
  } finally {
    for (const [name, original] of writes) ts.sys[name] = original;
  }
  const context = createContext(ports.globals, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map();
  const synthetic = (id, values) => {
    if (modules.has(id)) return modules.get(id);
    const names = [...new Set(["default", ...Object.keys(values)])];
    const unit = new SyntheticModule(
      names,
      function () {
        this.setExport("default", values);
        for (const name of names) if (name !== "default") this.setExport(name, values[name]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  };
  const sourceUnit = (url) => {
    if (modules.has(url)) return modules.get(url);
    const code = sources.get(url);
    if (code === undefined) return deny("unknown source " + url);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      importModuleDynamically: () => deny("source dynamic import"),
    });
    modules.set(url, unit);
    state.loaded.add(url.slice(repo.href.length));
    return unit;
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (!specifier.startsWith(".")) return deny("unknown import " + specifier);
    return sourceUnit(new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href);
  };
  const load = async (relative) => {
    assert.ok(Object.hasOwn(networkTransportSourcePins, relative));
    const unit = sourceUnit(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return { ports, load };
}

export async function withNetworkTransportSource(run) {
  const ports = createNetworkTransportPorts();
  let primary, result;
  try {
    result = await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S2 failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary)
        throw new AggregateError([primary, error], "S2 body and finite-port failure", {
          cause: primary,
        });
      throw error;
    }
  }
  if (primary) throw primary;
  return result;
}
