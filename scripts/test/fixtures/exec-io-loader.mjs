// Separate C2 profile: empty pins refuse admission before compiler/source evaluation.
import { compilerEntry } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createExecIoPorts } from "./exec-io-ports.mjs";

const repo = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
export const sourcePins = Object.freeze({
  "packages/cli/src/exec-input.ts":
    "076314740b1a262a723fe2680dd5f21488828a4f3b7ed011a75494b16cc16754",
  "packages/cli/src/exec-output.ts":
    "9aadcc5551d5a850c2e81ae0496510da2d7d4a6a41e6825f38ebb62191877c00",
});
const fixturePins = Object.freeze({
  "scripts/test/fixtures/exec-io-ports.mjs":
    "147c77348f74143dabeb87353c9df09c3c6c56361ceb014ea142ed22eeee813e",
  "scripts/test/fixtures/exec-io-files.mjs":
    "966a6f24bf7e096fca28aade65fde09ce6c4c025e411943d0fb10abc5fcaba43",
  "scripts/test/fixtures/exec-io-streams.mjs":
    "f482533a704684832cdedfa41fd217f9d0e0e288b481e715faafa8e805cf4e2f",
  "scripts/test/fixtures/exec-runtime-ports.mjs":
    "40a04794a987f923ec48e1ca27853420a6d28b3cb6910132f908ea3a5e5a7960",
});

async function initialize(ports) {
  const { guard, deny } = ports;
  guard(() => assert.equal(Object.keys(sourcePins).length, 2, "C2 source has not been frozen"))();
  guard(() =>
    assert.equal(Object.keys(fixturePins).length, 4, "C2 fixture closure has not been frozen"),
  )();
  const readPinned = guard((file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  });
  for (const [relative, pin] of Object.entries(fixturePins))
    readPinned(new URL(relative, repo), pin, 128 * 1024);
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
    for (const [relative, pin] of Object.entries(sourcePins))
      guard(() => {
        assert.ok(
          ["packages/cli/src/exec-input.ts", "packages/cli/src/exec-output.ts"].includes(relative),
        );
        const url = new URL(relative, repo),
          raw = readPinned(url, pin, 128 * 1024);
        const output = ts.transpileModule(raw, {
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
    for (const [name, original] of originalWrites) ts.sys[name] = original;
  }
  class FiniteTextDecoder extends TextDecoder {
    constructor(encoding = "utf-8", options) {
      guard(() => {
        assert.ok(encoding === "utf-8" || encoding === "utf8");
        assert.ok(
          options === undefined ||
            Object.keys(options).every((key) => ["fatal", "ignoreBOM"].includes(key)),
        );
      })();
      super(encoding, options);
    }
    decode(bytes, options) {
      return guard(() => {
        if (bytes !== undefined) ports.bytes(bytes, 4 * 1024 * 1024 + 1);
        assert.ok(options === undefined || typeof options.stream === "boolean");
        return super.decode(bytes, options);
      })();
    }
  }
  const resolve = guard((...parts) => {
    assert.ok(parts.length > 0 && parts.length <= 4);
    assert.ok(parts.every((part) => typeof part === "string" && part.length <= 256));
    const value = path.posix.resolve("/exec-io-fixture", ...parts);
    assert.match(value, /^\/exec-io-fixture\/(?:images|output)\/[A-Za-z0-9_.-]{1,64}$/);
    return value;
  });
  const dirname = guard((value) => {
    assert.equal(typeof value, "string");
    assert.match(value, /^\/exec-io-fixture\/output\/[A-Za-z0-9_.-]{1,64}$/);
    return path.posix.dirname(value);
  });
  const context = createContext(
    {
      Buffer,
      Uint8Array,
      TextDecoder: FiniteTextDecoder,
      Error,
      TypeError,
      RangeError,
      AggregateError,
      Date: ports.Date,
      setTimeout: ports.schedule,
      clearTimeout: ports.clearTimer,
      setInterval: () => deny("interval"),
      clearInterval: () => deny("interval clear"),
      fetch: () => deny("network"),
      console: { log: () => deny("console"), error: () => deny("console") },
      process: {
        env: Object.freeze({}),
        argv: Object.freeze([]),
        cwd: () => "/exec-io-fixture",
        exit: () => deny("process.exit"),
        stdin: { on: () => deny("native stdin") },
        stdout: { write: () => deny("native stdout") },
        stderr: { write: () => deny("native stderr") },
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const synthetic = guard((id, value) => {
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
      importModuleDynamically: () => deny("dynamic source import"),
    });
    modules.set(url, unit);
    return unit;
  });
  const linker = guard((specifier) => {
    if (specifier === "node:fs/promises") return synthetic("finite:files", ports.files.api);
    if (specifier === "node:path") return synthetic("finite:path", { resolve, dirname });
    if (specifier === "node:util")
      return synthetic("finite:util", { TextDecoder: FiniteTextDecoder });
    return deny("unknown native/package/relative import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    ports.state.loaded.add(relative);
    return unit.namespace;
  });
  return { ports, load };
}

export async function withExecIo(operation) {
  const ports = createExecIoPorts();
  let result, primary;
  try {
    ports.guard(() => assert.equal(typeof operation, "function"))();
    result = await operation(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("nullish fixture failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return result;
}
