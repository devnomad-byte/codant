// This NEW loader never imports an old test module or business native IO.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createPatchPorts } from "./patch-runtime-ports.mjs";
import { createPatchFiles } from "./patch-runtime-files.mjs";
import { createPatchNatives } from "./patch-runtime-native.mjs";
import { patchSourcePins, patchFixturePins } from "./patch-runtime-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";

async function initialize(ports) {
  const { guard, deny } = ports;
  // Both gates precede compiler/cache/source reads and evaluation.
  guard(() => {
    assert.ok(
      Object.keys(patchSourcePins).length > 0 && Object.keys(patchSourcePins).length <= 192,
      "DDD25 sources have not been frozen",
    );
    assert.ok(
      Object.keys(patchFixturePins).length > 0 && Object.keys(patchFixturePins).length <= 12,
      "DDD25 fixtures have not been frozen",
    );
  })();
  const readPinned = guard((url, pin, maximum, normalize = true) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const stat = lstatSync(url);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maximum);
    const bytes = readFileSync(url);
    assert.equal(bytes.length, stat.size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const canonical = text.replace(/\r\n?|\n/g, "\n");
    assert.equal(
      createHash("sha256")
        .update(normalize ? canonical : bytes)
        .digest("hex"),
      pin,
      String(url),
    );
    return text;
  });
  for (const [relative, pin] of Object.entries(patchFixturePins)) {
    guard(() => assert.match(relative, /^scripts\/test\/fixtures\/patch-runtime-[a-z]+\.mjs$/))();
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD25_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  readPinned(compiler, compilerPin, 10 * 1024 * 1024, false);
  const ts = projectRequire(compiler);
  guard(() => assert.equal(ts.version, "5.9.3"))();
  const sources = new Map(),
    originalWrites = new Map();
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      originalWrites.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    for (const [relative, pin] of Object.entries(patchSourcePins)) {
      guard(() => assert.match(relative, /^packages\/core\/src\/[a-z0-9/-]+\.ts$/))();
      const url = new URL(relative, repo),
        raw = readPinned(url, pin, 256 * 1024);
      let input = raw;
      // B substitutes only the Bus persistence/error boundary, using its actual pinned class.
      if (relative === "packages/core/src/bus/command-draft.ts") {
        const tree = ts.createSourceFile(relative, raw, ts.ScriptTarget.Latest, true);
        const declarations = tree.statements.filter(
          (node) => ts.isClassDeclaration(node) && node.name?.text === "BusStorageError",
        );
        guard(() => assert.equal(declarations.length, 1))();
        input = ts.createPrinter().printNode(ts.EmitHint.Unspecified, declarations[0], tree);
      }
      const output = ts.transpileModule(input, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      guard(() =>
        assert.equal(
          output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error)
            .length ?? 0,
          0,
        ),
      )();
      sources.set(url.href, output.outputText);
    }
  } finally {
    for (const [name, original] of originalWrites) ts.sys[name] = original;
  }
  const files = createPatchFiles(ports);
  ports.ownOwner(files, files.close, files.prove, "original finite FileHandles");
  const native = createPatchNatives(ports, files);
  const context = createContext(
    {
      ...native.bindings,
      Date: ports.Date,
      setTimeout: ports.schedule,
      clearTimeout: ports.clearTimer,
      setInterval: () => deny("interval"),
      clearInterval: () => deny("interval"),
      fetch: () => deny("network"),
      console: Object.freeze({ log: () => deny("console"), error: () => deny("console") }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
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
    if (Object.hasOwn(native.units, specifier))
      return synthetic("finite:" + specifier, native.units[specifier]);
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      assert.ok(specifier.endsWith(".js"));
      const target = new URL(specifier.slice(0, -3) + ".ts", parent.identifier).href;
      if (!sources.has(target)) return deny("unknown relative source " + specifier);
      return unitFor(target);
    }
    return deny("unknown native/package import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(patchSourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    ports.state.loaded.add(relative);
    return unit.namespace;
  });
  const plain = guard((value) => {
    const text = JSON.stringify(value);
    ports.bytes(text, 2 * 1024 * 1024);
    return JSON.parse(text);
  });
  return { ports, files, native, load, plain };
}

export async function withPatchRuntime(operation) {
  const ports = createPatchPorts();
  let value, primary;
  try {
    ports.guard(() => assert.equal(typeof operation, "function"))();
    value = await operation(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("nullish fixture failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
