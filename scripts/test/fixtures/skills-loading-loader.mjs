// DDD22 S4 NEW: real context/injection leaves; no business IO outside finite ports.
import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { finiteSkillFiles, dataRoot, workspaceRoot } from "./skills-runtime-fs.mjs";
export { dataRoot, workspaceRoot, projectRoot, userRoot } from "./skills-runtime-fs.mjs";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repository = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
export const productionPins = Object.freeze({
  "packages/core/src/skills/model.ts":
    "e48d303c93f3d1640d61963b885247f98f81b2c7a2e82642c234a3e311569a67",
  "packages/core/src/skills/parser.ts":
    "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  "packages/core/src/skills/read.ts":
    "3b25f3222d6ea861ac652f59a79b9009f9137d72d58921b5485b917bad425df3",
  "packages/core/src/skills/discovery.ts":
    "0424a41866954764babfc80470f54d63a3bfd36ec65f5f2276799fd40654cd33",
  "packages/core/src/skills/inject.ts":
    "dc70e3c86a442d00f2af98e7b73175caa3d81769c59e6f064c6fb49c9d9fe4b7",
  "packages/core/src/skills/builtin.ts":
    "56fd6cadfd9b9325e5c5d01f1dfa3e5e7e8a668de58d94d30613eb7ac9c1db25",
  "packages/core/src/skills/matcher.ts":
    "38f02f1d7391cd889c17b00d67cca8e8be5de3427213f82c0bbcbef81bb565e4",
  "packages/core/src/platform.ts":
    "9e67ed61beaa7cb1e406a0e7c490a8e6139429cfc8ed6bf48e142c8e465742f9",
  "packages/core/src/ant/tool-read.ts":
    "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "packages/core/src/ant/file-version.ts":
    "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  "packages/core/src/model/types.ts":
    "9b079f6f8de11c97c0125b934a211e2fed388113b19214f6e9c55303d015bb17",
  "packages/core/src/context/skill-context.ts":
    "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "packages/core/src/context/estimate.ts":
    "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "packages/core/src/context/request-view.ts":
    "9610de9c35dba4a692756ba4de5d5f6fce506e616207da5d731a83a9a7f7ba91",
  "packages/core/src/context/history-view.ts":
    "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "packages/core/src/context/ant-mail-context.ts":
    "0ad104443b9a774a036521abd17927c59914d9da150e6f3b4c8baf0c9ddfe7ba",
  "packages/core/src/context/write-domain-context.ts":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
});
const fixturePin = "91154ec9a5640ba01d42c77cde9b87d1281fe3d77bcbceda63774ce2390888b9";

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

export async function createSkillsLoadingFixture() {
  const state = { denied: 0, loaded: new Set(), closed: false };
  const deny = (label) => {
    state.denied++;
    throw new Error("S4 fixture denied: " + label);
  };
  const context = createContext(
    {
      Buffer,
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      process: Object.freeze({
        platform: process.platform,
        env: Object.freeze({ CODANT_DATA_DIR: dataRoot }),
        stderr: { write: () => deny("diagnostic") },
      }),
      console: Object.freeze({
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      }),
      fetch: () => deny("network"),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("interval"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const RealmError = new Script("Error").runInContext(context);
  const fs = finiteSkillFiles(deny, (code) => Object.assign(new RealmError(code), { code }));
  assert.equal(hash(readFileSync(new URL("./skills-runtime-fs.mjs", import.meta.url))), fixturePin);
  const sources = new Map(),
    modules = new Map(),
    ports = new Map(),
    owners = new Set();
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
        result.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error)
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
    ["node:path", { ...path }],
    ["node:crypto", { createHash }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => deny("homedir") }],
    ["yaml", yaml],
  ])
    ports.set(name, values);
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
  const inject = await load("skills/inject"),
    discovery = await load("skills/discovery");
  const matcher = await load("skills/matcher"),
    skillContext = await load("context/skill-context");
  const request = await load("context/request-view"),
    estimate = await load("context/estimate");
  const reads = await load("ant/tool-read");
  return {
    state,
    fs,
    inject,
    discovery,
    matcher,
    skillContext,
    request,
    estimate,
    reads,
    hash,
    readContext() {
      const owner = new reads.ToolReadOwner();
      owners.add(owner);
      return { owner, scope: {}, assertCurrent() {} };
    },
    async close() {
      const failures = [];
      fs.onIO(undefined);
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
        () => assert.equal(state.denied, 0),
        () => assert.deepEqual([...state.loaded].sort(), Object.keys(productionPins).sort()),
      ]) {
        try {
          check();
        } catch (error) {
          failures.push(error);
        }
      }
      state.closed = true;
      if (failures.length) throw new AggregateError(failures, "S4 fixture did not settle");
    },
  };
}
