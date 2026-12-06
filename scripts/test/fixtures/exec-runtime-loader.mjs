// DDD24 NEW: source-only authors leave pins empty until the final exact closure is frozen.
import { compilerEntry } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createExecRuntimePorts } from "./exec-runtime-ports.mjs";
import { runtimeVendorPins, runtimeVendorRoots } from "./mcp-runtime-vendors.mjs";

const repo = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
export const sourcePins = Object.freeze({
  "packages/api/src/exec-protocol.ts":
    "507d7a3bb9c88b50de9c1e78dca7e1f3b5b41c09722901b405937c19071149d8",
  "packages/api/src/exec-transfer.ts":
    "9a6967167211520ccb6b95b993cdc2be8aa4cecd0e0b4e6d0ebbbb5c454a0d9f",
  "packages/api/src/session-event-protocol.ts":
    "a799ca819392f49c4608bd9950365a3fef5989231b8467b08db0f596a8ec9920",
  "packages/api/src/submission-protocol.ts":
    "78b84f4226974cd20da61db16df20c2c824a88b326e31f73a9e4f981ad7cb995",
  "packages/cli/src/exec-arguments.ts":
    "85581c4beb0ea0b76c84fde8fefc90e67e182313a78d5638c78e25d375a672ff",
});
const fixturePins = Object.freeze({
  "scripts/test/fixtures/exec-runtime-ports.mjs":
    "40a04794a987f923ec48e1ca27853420a6d28b3cb6910132f908ea3a5e5a7960",
  "scripts/test/fixtures/mcp-runtime-vendors.mjs":
    "c3a99b639be4ba052ae104377e5bc7c8dfc1d2d8ce5670a2b91cbaa3597d9e2d",
});

async function initializeRuntime(ports) {
  const { guard, deny, state } = ports;
  // This admission precedes all cache/compiler/source reads and all module evaluation.
  guard(() =>
    assert.ok(
      Object.keys(sourcePins).length > 0 && Object.keys(sourcePins).length <= 192,
      "DDD24 source closure has not been frozen",
    ),
  )();
  const readPinned = guard((file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const raw = readFileSync(file);
    assert.equal(raw.length, info.size);
    assert.equal(hash(raw), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  });
  for (const [relative, pin] of Object.entries(fixturePins))
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  const vendorSources = new Map();
  let vendorBytes = 0;
  const vendorRows = Object.entries(runtimeVendorPins).filter(([id]) => id.startsWith("zod/"));
  guard(() => assert.equal(vendorRows.length, 95))();
  for (const [id, [bytes, pin]] of vendorRows) {
    guard(() => {
      assert.match(id, /^zod\/[a-zA-Z0-9_./-]+\.cjs$/);
      assert.ok(!id.split("/").includes(".."));
      assert.ok((vendorBytes += bytes) <= 2 * 1024 * 1024);
      const raw = readPinned(runtimeVendorRoots.zod + id.slice(4), pin, 128 * 1024);
      assert.equal(Buffer.byteLength(raw), bytes);
      vendorSources.set(id, raw);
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
    for (const [relative, pin] of Object.entries(sourcePins)) {
      guard(() => {
        assert.match(relative, /^packages\/(?:core|api|cli|ui|sdk)\/src\/[a-zA-Z0-9_/-]+\.ts$/);
        const url = new URL(relative, repo),
          raw = readPinned(url, pin, 128 * 1024);
        assert.ok((sourceBytes += Buffer.byteLength(raw)) <= 8 * 1024 * 1024);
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
  const boundedHash = guard((algorithm) => {
    assert.equal(algorithm, "sha256");
    const original = createHash(algorithm);
    let used = 0,
      finished = false;
    const instance = {
      update: guard((value, encoding) => {
        assert.equal(finished, false);
        assert.ok(encoding === undefined || encoding === "utf8" || encoding === "utf-8");
        used += ports.bytes(value, 32 * 1024 * 1024);
        assert.ok(used <= 64 * 1024 * 1024);
        original.update(value, encoding);
        return instance;
      }),
      digest: guard((encoding) => {
        assert.equal(finished, false);
        assert.ok(encoding === undefined || encoding === "hex");
        finished = true;
        return original.digest(encoding);
      }),
    };
    return instance;
  });
  class FiniteTextDecoder extends TextDecoder {
    constructor(encoding = "utf-8", options) {
      guard(() => {
        assert.ok(encoding === "utf-8" || encoding === "utf8");
        if (options !== undefined) {
          assert.ok(options && typeof options === "object");
          assert.ok(Object.keys(options).every((name) => name === "fatal" || name === "ignoreBOM"));
        }
      })();
      super(encoding, options);
    }
    decode(value, options) {
      return guard(() => {
        if (value !== undefined) ports.bytes(value, 32 * 1024 * 1024);
        if (options !== undefined) assert.ok(options && typeof options.stream === "boolean");
        return super.decode(value, options);
      })();
    }
  }
  const context = createContext(
    {
      Buffer,
      Uint8Array,
      TextEncoder,
      TextDecoder: FiniteTextDecoder,
      URL,
      URLSearchParams,
      Date: ports.Date,
      setTimeout: ports.schedule,
      clearTimeout: ports.clearTimer,
      setInterval: () => deny("interval"),
      clearInterval: () => deny("interval clear"),
      fetch: () => deny("network fetch"),
      console: {
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      },
      process: Object.freeze({
        env: Object.freeze({}),
        argv: Object.freeze([]),
        platform: "linux",
        cwd: () => "/exec-fixture",
        exit: () => deny("process.exit"),
        chdir: () => deny("process.chdir"),
        stdin: { on: () => deny("stdin"), isTTY: false },
        stdout: { write: () => deny("stdout") },
        stderr: { write: () => deny("stderr") },
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const parseJson = new Script("(text) => JSON.parse(text)", {
    filename: "finite:receiver-json",
    importModuleDynamically: () => deny("JSON dynamic import"),
  }).runInContext(context, { timeout: 1000 });
  const clone = guard((value, maximum = 32 * 1024 * 1024) => {
    const text = JSON.stringify(value);
    ports.bytes(text, maximum);
    return parseJson(text);
  });
  const modules = new Map(),
    cjsCache = new Map();
  const requireVendor = guard((id) => {
    if (cjsCache.has(id)) return cjsCache.get(id).exports;
    const raw = vendorSources.get(id);
    if (raw === undefined) return deny("vendor " + id);
    const module = { exports: {} };
    cjsCache.set(id, module);
    state.vendors.add(id);
    const require = guard((specifier) => {
      assert.equal(typeof specifier, "string");
      if (!specifier.startsWith(".")) return deny("vendor native/dynamic require " + specifier);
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
      importModuleDynamically: () => deny("source dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  });
  const link = guard((specifier, parent) => {
    if (specifier === "zod") return synthetic("locked:zod", requireVendor("zod/index.cjs"));
    if (specifier === "node:crypto")
      return synthetic("finite:crypto", { createHash: boundedHash, randomUUID: ports.randomUUID });
    if (specifier === "node:util")
      return synthetic("finite:util", { TextDecoder: FiniteTextDecoder });
    if (specifier.startsWith("."))
      return unitFor(new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href);
    if (specifier === "@codant/api/exec-protocol")
      return unitFor(new URL("packages/api/src/exec-protocol.ts", repo).href);
    return deny("native/package import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    for (const [id, candidate] of modules) {
      if (id.startsWith(repo.href) && candidate.status === "evaluated")
        state.loaded.add(id.slice(repo.href.length));
    }
    return unit.namespace;
  });
  return { ports, load, clone };
}

export async function withExecRuntime(operation) {
  const ports = createExecRuntimePorts();
  let value, primary;
  try {
    ports.guard(() => assert.equal(typeof operation, "function"))();
    value = await operation(await initializeRuntime(ports));
  } catch (error) {
    primary = error ?? new Error("fixture body threw a nullish value", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
