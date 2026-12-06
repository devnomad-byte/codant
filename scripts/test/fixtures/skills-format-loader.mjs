// DDD22 S1 only: actual five skills leaves and reviewed YAML/Zod runtime.
// Business IO is read-only Map data. No worker, model, native IO, timers or cleanup.
import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const core = new URL("../../../packages/core/src/skills/", import.meta.url);
export const productPins = {
  parser: "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  model: "d130ab7e8cac16f14cf4d01b88e6327b8196a4c8417bab22cbadb4a44c300327",
  discovery: "46a517d9aff04c745c01e8d82be4d1970fa426ba6d531c71dc848fa8dc3020f7",
  inject: "7a7e01cc52b598b3fc12c915bfd133f751e557e3854049dfc0e834eb3d50134e",
  builtin: "56fd6cadfd9b9325e5c5d01f1dfa3e5e7e8a668de58d94d30613eb7ac9c1db25",
};
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const yamlManifest = new URL("../yaml-2.9.1-extracted.json", yamlRoot);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
export const dataRoot = path.resolve("/.codant-virtual-ddd22-format-data");
export const workspaceRoot = path.resolve("/.codant-virtual-ddd22-format-project");
export const userRoot = path.join(dataRoot, "skills");
export const projectRoot = path.join(workspaceRoot, ".codant", "skills");
const plain = (value) => JSON.parse(JSON.stringify(value));
const forbidden = (label) => {
  throw new Error(`DDD22 format fixture denied: ${label}`);
};

export async function createSkillsFormatFixture(entries) {
  assert.ok(entries.length <= 8);
  const files = new Map();
  const dirs = new Map([
    [userRoot, []],
    [projectRoot, []],
  ]);
  let totalBytes = 0;
  for (const entry of entries) {
    assert.ok(entry.root === userRoot || entry.root === projectRoot);
    assert.match(entry.directory, /^[a-z0-9-]{1,64}$/);
    const target = path.join(entry.root, entry.directory, "SKILL.md");
    assert.equal(files.has(target), false);
    assert.ok(typeof entry.raw === "string" && Buffer.byteLength(entry.raw) <= 256 * 1024);
    totalBytes += Buffer.byteLength(entry.raw);
    assert.ok(totalBytes <= 768 * 1024);
    files.set(target, { raw: entry.raw, error: entry.error });
    dirs.get(entry.root).push(entry.directory);
  }
  const state = { closed: false, active: 0, operations: 0, denied: 0, reads: [], settled: 0 };
  const owned = async (label, operation) => {
    assert.equal(state.closed, false);
    assert.ok(state.operations++ < 32, label);
    state.active++;
    try {
      return operation();
    } finally {
      state.active--;
      state.settled++;
    }
  };
  const deny = (label) => {
    state.denied++;
    return forbidden(label);
  };
  const fs = {
    readFile: (target, encoding) =>
      owned("readFile", () => {
        assert.equal(encoding, "utf8");
        const entry = files.get(path.normalize(target));
        if (!entry) return deny("unregistered readFile");
        state.reads.push(path.normalize(target));
        if (entry.error) throw Object.assign(new Error(entry.error), { code: entry.error });
        return entry.raw;
      }),
    readdir: (target, options) =>
      owned("readdir", () => {
        assert.equal(options?.withFileTypes, true);
        const names = dirs.get(path.normalize(target));
        if (!names) return deny("unregistered readdir");
        return names.map((name) => ({ name, isDirectory: () => true }));
      }),
    stat: (target) =>
      owned("stat", () => {
        if (!files.has(path.normalize(target))) return deny("unregistered stat");
        return {
          isFile: () => true,
          mtimeMs: 1,
          size: Buffer.byteLength(files.get(path.normalize(target)).raw),
        };
      }),
  };
  const context = createContext(
    {
      Buffer,
      process: Object.freeze({ env: Object.freeze({ CODANT_DATA_DIR: dataRoot }) }),
      console: Object.freeze({
        log: () => deny("console.log"),
        warn: () => deny("console.warn"),
        error: () => deny("console.error"),
        dir: () => deny("console.dir"),
      }),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      fetch: () => deny("network"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const compilerBytes = readFileSync(compiler);
  assert.equal(hash(compilerBytes), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  for (const key of ["writeFile", "deleteFile", "createDirectory"])
    ts.sys[key] = () => deny(`compiler ${key}`);
  const sources = new Map();
  for (const [name, expected] of Object.entries(productPins)) {
    const url = new URL(`${name}.ts`, core);
    const raw = readFileSync(url, "utf8");
    assert.equal(hash(raw), expected, name);
    const output = ts.transpileModule(raw, {
      fileName: fileURLToPath(url),
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      reportDiagnostics: true,
    });
    assert.equal(
      output.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
      0,
    );
    sources.set(url.href, output.outputText);
  }
  const manifestBytes = readFileSync(yamlManifest);
  assert.equal(
    hash(manifestBytes),
    "1e910fbf1ea4c8ef88c826787a8ff8ab745bd232cfbec3d40c45bf7eb3aba8d1",
  );
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.version, "2.9.1");
  assert.equal(manifest.fileCount, 233);
  assert.equal(manifest.manifest.length, 233);
  const yamlCode = new Map();
  for (const row of manifest.manifest) {
    assert.ok(row.path.startsWith("package/") && !row.path.includes(".."));
    const url = new URL(row.path.slice(8), yamlRoot);
    assert.ok(url.href.startsWith(yamlRoot.href));
    const raw = readFileSync(url);
    assert.equal(raw.length, row.bytes);
    assert.equal(hash(raw), row.sha256, row.path);
    if (row.path.startsWith("package/dist/") && row.path.endsWith(".js"))
      yamlCode.set(url.href, raw.toString("utf8"));
  }
  const yamlModules = new Map();
  function requireYaml(identifier) {
    if (yamlModules.has(identifier)) return yamlModules.get(identifier).exports;
    const source = yamlCode.get(identifier);
    if (source === undefined) return deny("YAML require outside reviewed dist");
    const value = { exports: {} };
    yamlModules.set(identifier, value);
    const localRequire = (specifier) => {
      // Exact pure dependencies of the Node distribution; no real process is exposed.
      if (specifier === "process")
        return Object.freeze({
          env: Object.freeze({}),
          emitWarning: () => deny("YAML warning side effect"),
        });
      if (specifier === "buffer") return Object.freeze({ Buffer });
      if (!specifier.startsWith(".")) return deny(`YAML native require ${specifier}`);
      return requireYaml(new URL(specifier, identifier).href);
    };
    const wrapper = new Script(`(function(exports,require,module){\n${source}\n})`, {
      filename: identifier,
    });
    wrapper.runInContext(context, { timeout: 1000 })(value.exports, localRequire, value);
    return value.exports;
  }
  const yaml = requireYaml(new URL("dist/index.js", yamlRoot).href);
  const zodCode = new Map();
  function readZod(identifier) {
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
  }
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
  const ports = new Map([
    ["node:fs/promises", fs],
    ["node:path", { join: path.join, resolve: path.resolve }],
    ["node:os", { homedir: () => deny("homedir fallback") }],
    ["yaml", yaml],
  ]);
  const modules = new Map();
  function module(identifier) {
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
      const source = sources.get(identifier) ?? zodCode.get(identifier);
      if (source === undefined) return deny(`module ${identifier}`);
      unit = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, unit);
    return unit;
  }
  const link = (specifier, parent) => {
    if (ports.has(specifier)) return module(specifier);
    if (specifier === "zod" && sources.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      let target = new URL(specifier, parent.identifier).href;
      if (parent.identifier.startsWith(core.href)) target = target.replace(/\.js$/, ".ts");
      return module(target);
    }
    return deny(`import ${specifier}`);
  };
  const namespaces = {};
  for (const name of Object.keys(productPins)) {
    const unit = module(new URL(`${name}.ts`, core).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    namespaces[name] = unit.namespace;
  }
  return {
    ...namespaces,
    state,
    plain,
    source: (name) => readFileSync(new URL(`${name}.ts`, core), "utf8"),
    async close() {
      state.closed = true;
      assert.equal(state.active, 0);
      assert.equal(state.operations, state.settled);
      assert.equal(state.denied, 0);
    },
  };
}
