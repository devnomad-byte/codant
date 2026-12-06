// Actual Bus/Worker tool dispatch and audit; unrelated tool capabilities permanently deny.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createPatchPorts } from "./patch-runtime-ports.mjs";
import { createPatchFiles } from "./patch-runtime-files.mjs";
import { createPatchNatives } from "./patch-runtime-native.mjs";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";
import { patchActionSourcePins, patchActionFixturePins } from "./patch-action-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const dispatchSource = "packages/core/src/ant/worker-tool-execution.ts";
export const patchActionCuts = Object.freeze({
  "packages/core/src/search/kimi.ts": ["executeKimiWebSearch"],
  "packages/core/src/search/kimi-input.ts": ["parseKimiSearchArgs", "validateKimiSearchSettings"],
  "packages/core/src/ant/command-action.ts": ["executeCommandActionResult"],
  "packages/core/src/ant/mcp-action.ts": ["executeMcpActionResult", "preflightMcpAction"],
  "packages/core/src/ant/hook-action.ts": ["executeHookAction"],
  "packages/core/src/ant/tools.ts": ["executeScoutTool"],
  "packages/core/src/ant/exec-tools.ts": ["executeWebFetch", "webFetchTarget"],
  "packages/core/src/ant/web-fetch-action.ts": ["executeWebFetchAction"],
  "packages/core/src/ant/memory-tools.ts": ["memoryToolSpecsV2"],
  "packages/core/src/ant/git-tools.ts": ["gitToolSpecs"],
  "packages/core/src/ant/worker-read-only.ts": ["executeWorkerReadOnly"],
  "packages/core/src/ant/worker-tool-specs.ts": ["workerToolSpecs"],
  "packages/core/src/ant/plan.ts": ["parsePlanArgs", "renderPlan"],
  "packages/core/src/ant/skill-package-action.ts": [
    "executeSkillPackageAction",
    "preflightSkillPackageAction",
  ],
});
const pureExports = Object.freeze({
  "packages/core/src/skills/skill-tools.ts": "isSkillTool",
  "packages/core/src/skills/package-tools.ts": "isSkillPackageTool",
});

async function initialize(ports) {
  const { guard, deny } = ports;
  guard(() => {
    assert.ok(
      Object.keys(patchActionSourcePins).length > 0 &&
        Object.keys(patchActionSourcePins).length <= 128,
      "C sources not frozen",
    );
    assert.ok(
      Object.keys(patchActionFixturePins).length > 0 &&
        Object.keys(patchActionFixturePins).length <= 12,
      "C fixtures not frozen",
    );
  })();
  const readPinned = guard((file, pin, maximum, normalize = true) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const canonical = text.replace(/\r\n?|\n/g, "\n");
    assert.equal(
      createHash("sha256")
        .update(normalize ? canonical : bytes)
        .digest("hex"),
      pin,
      String(file),
    );
    return text;
  });
  for (const [relative, pin] of Object.entries(patchActionFixturePins)) {
    guard(() =>
      assert.match(relative, /^scripts\/test\/(?:fixtures\/[a-z-]+\.mjs|patch-action\.test\.mjs)$/),
    )();
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const vendorRoot =
    process.env.CODANT_DDD25_ZOD_ROOT ?? path.dirname(projectRequire.resolve("zod"));
  const vendorSources = new Map();
  let vendorBytes = 0;
  const rows = Object.entries(runtimeVendorPins).filter(([id]) => id.startsWith("zod/"));
  guard(() => assert.equal(rows.length, 95))();
  for (const [id, [bytes, pin]] of rows)
    guard(() => {
      assert.match(id, /^zod\/[a-zA-Z0-9_./-]+\.cjs$/);
      assert.equal(id.split("/").includes(".."), false);
      assert.ok((vendorBytes += bytes) <= 2 * 1024 * 1024);
      const raw = readPinned(path.join(vendorRoot, id.slice(4)), pin, 128 * 1024, false);
      assert.equal(Buffer.byteLength(raw), bytes);
      vendorSources.set(id, raw);
    })();
  const compiler = process.env.CODANT_DDD25_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  readPinned(compiler, compilerPin, 10 * 1024 * 1024, false);
  const ts = projectRequire(compiler);
  guard(() => assert.equal(ts.version, "5.9.3"))();
  const sources = new Map(),
    originals = new Map();
  let sourceBytes = 0;
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      originals.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    for (const [relative, pin] of Object.entries(patchActionSourcePins))
      guard(() => {
        assert.match(relative, /^packages\/core\/src\/[a-z0-9/-]+\.ts$/);
        const url = new URL(relative, repo),
          raw = readPinned(url, pin, 256 * 1024);
        assert.ok((sourceBytes += Buffer.byteLength(raw)) <= 8 * 1024 * 1024);
        let input = raw;
        if (Object.hasOwn(pureExports, relative)) {
          const tree = ts.createSourceFile(relative, raw, ts.ScriptTarget.Latest, true);
          const declarations = tree.statements.filter(
            (node) => ts.isFunctionDeclaration(node) && node.name?.text === pureExports[relative],
          );
          assert.equal(declarations.length, 1);
          input = ts.createPrinter().printNode(ts.EmitHint.Unspecified, declarations[0], tree);
        }
        const output = ts.transpileModule(input, {
          fileName: fileURLToPath(url),
          reportDiagnostics: true,
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        });
        assert.equal(
          output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error)
            .length ?? 0,
          0,
        );
        sources.set(url.href, output.outputText);
      })();
  } finally {
    for (const [name, original] of originals) ts.sys[name] = original;
  }
  const files = createPatchFiles(ports);
  ports.ownOwner(files, files.close, files.prove, "original finite FileHandles");
  const native = createPatchNatives(ports, files);
  let comparisons = 0;
  const finiteDeepStrictEqual = guard((left, right) => {
    ports.step("pure deep equality");
    assert.ok(++comparisons <= 512);
    for (const value of [left, right]) ports.bytes(JSON.stringify(value) ?? "", 1024 * 1024);
    return isDeepStrictEqual(left, right);
  });
  class FiniteStringDecoder extends StringDecoder {
    constructor(code = "utf8") {
      guard(() => assert.equal(code, "utf8"))();
      super(code);
    }
    write(bytes) {
      return guard(() => {
        ports.bytes(bytes, 64 * 1024);
        return super.write(bytes);
      })();
    }
    end(bytes) {
      return guard(() => {
        if (bytes !== undefined) ports.bytes(bytes, 64 * 1024);
        return super.end(bytes);
      })();
    }
  }
  const context = createContext(
    {
      ...native.bindings,
      URL,
      Date: ports.Date,
      structuredClone: guard((value, options) => {
        ports.step("pure clone");
        assert.equal(options, undefined);
        ports.bytes(JSON.stringify(value) ?? "", 2 * 1024 * 1024);
        return structuredClone(value);
      }),
      setTimeout: ports.schedule,
      clearTimeout: ports.clearTimer,
      setInterval: () => deny("interval"),
      clearInterval: () => deny("interval"),
      fetch: () => deny("network"),
      console: Object.freeze({ log: () => deny("console"), error: () => deny("console") }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    cjsCache = new Map();
  const requireVendor = guard((id) => {
    if (cjsCache.has(id)) return cjsCache.get(id).exports;
    const raw = vendorSources.get(id);
    if (raw === undefined) return deny("vendor " + id);
    const module = { exports: {} };
    cjsCache.set(id, module);
    const require = guard((specifier) => {
      assert.equal(typeof specifier, "string");
      if (!specifier.startsWith(".")) return deny("vendor native require " + specifier);
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier));
      const exact = [base, base + ".cjs", base + "/index.cjs"].find((name) =>
        vendorSources.has(name),
      );
      return exact === undefined ? deny("vendor relative " + base) : requireVendor(exact);
    });
    const factory = new Script(
      "(function(exports,require,module,__filename,__dirname){\n" + raw + "\n})",
      {
        filename: "locked:" + id,
        importModuleDynamically: () => deny("vendor dynamic import"),
      },
    ).runInContext(context, { timeout: 1000 });
    factory(module.exports, require, module, id, path.posix.dirname(id));
    return module.exports;
  });
  const synthetic = guard((id, values) => {
    if (modules.has(id)) return modules.get(id);
    const unit = new SyntheticModule(
      Object.keys(values),
      function () {
        for (const [name, value] of Object.entries(values)) this.setExport(name, value);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  });
  const unitFor = guard((url) => {
    if (modules.has(url)) return modules.get(url);
    const code = sources.get(url);
    if (code === undefined) return deny("unpinned source " + url);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      initializeImportMeta(meta) {
        meta.url = url;
      },
      importModuleDynamically: () => deny("dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  });
  const linker = guard((specifier, parent) => {
    if (specifier === "node:util")
      return synthetic("finite:util", {
        ...native.units[specifier],
        isDeepStrictEqual: finiteDeepStrictEqual,
      });
    if (Object.hasOwn(native.units, specifier))
      return synthetic("finite:" + specifier, native.units[specifier]);
    if (specifier === "node:string_decoder")
      return synthetic("finite:string_decoder", { StringDecoder: FiniteStringDecoder });
    if (specifier === "zod") return synthetic("locked:zod", requireVendor("zod/index.cjs"));
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      assert.ok(specifier.endsWith(".js"));
      const target = new URL(specifier.slice(0, -3) + ".ts", parent.identifier),
        relative = target.href.slice(repo.href.length);
      if (!sources.has(target.href)) return deny("unknown relative " + specifier);
      if (Object.hasOwn(patchActionCuts, relative)) {
        assert.equal(parent.identifier, new URL(dispatchSource, repo).href);
        const exports = Object.fromEntries(
          patchActionCuts[relative].map((name) => [
            name,
            () => deny("unrelated tool " + relative + ":" + name),
          ]),
        );
        return synthetic("outside:" + relative, exports);
      }
      return unitFor(target.href);
    }
    return deny("unknown import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(patchActionSourcePins, relative));
    assert.equal(Object.hasOwn(patchActionCuts, relative), false);
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    ports.state.loaded.add(relative);
    return unit.namespace;
  });
  return { ports, files, native, load };
}

export async function withPatchActionRuntime(operation) {
  const ports = createPatchPorts();
  let value, primary;
  try {
    ports.guard(() => assert.equal(typeof operation, "function"))();
    value = await operation(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("nullish C fixture failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
