import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";
import { integrationExtraVendorPins } from "./exec-integration-vendors.mjs";
import { createImagePorts } from "./image-runtime-ports.mjs";
import { imageSourcePins, imageFixturePins } from "./image-runtime-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";

async function initialize(ports) {
  const { guard, deny } = ports;
  // Admission precedes all compiler, cache, source reads and evaluation.
  guard(() => {
    assert.ok(
      Object.keys(imageSourcePins).length > 0 && Object.keys(imageSourcePins).length <= 64,
      "DDD26 A source closure is not frozen",
    );
    assert.ok(
      Object.keys(imageFixturePins).length > 0 && Object.keys(imageFixturePins).length <= 8,
      "DDD26 A fixture closure is not frozen",
    );
  })();
  const readPinned = guard((file, pin, maximum, canonical = true) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    assert.equal(
      createHash("sha256")
        .update(canonical ? text.replace(/\r\n?|\n/g, "\n") : bytes)
        .digest("hex"),
      pin,
      String(file),
    );
    return text;
  });
  for (const [relative, pin] of Object.entries(imageFixturePins)) {
    guard(() =>
      assert.match(
        relative,
        /^scripts\/test\/(?:fixtures\/(?:image-runtime-[a-z]+|patch-runtime-ports|mcp-runtime-vendors|exec-integration-vendors)\.mjs|image-runtime\.test\.mjs)$/,
      ),
    )();
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD26_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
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
    for (const [relative, pin] of Object.entries(imageSourcePins)) {
      guard(() => assert.match(relative, /^packages\/core\/src\/[a-z0-9/-]+\.ts$/))();
      const url = new URL(relative, repo),
        raw = readPinned(url, pin, 256 * 1024);
      const output = ts.transpileModule(raw, {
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
  const vendorSources = new Map();
  const vendorRoot = guard((name) => {
    assert.ok(["zod", "smol-toml", "eventsource-parser"].includes(name));
    if (process.env.CODANT_DDD26_VENDOR_ROOT !== undefined)
      return path.join(process.env.CODANT_DDD26_VENDOR_ROOT, name);
    const entry = projectRequire.resolve(name);
    return name === "zod" ? path.dirname(entry) : path.dirname(path.dirname(entry));
  });
  let vendorBytes = 0;
  guard(() => assert.equal(Object.keys(runtimeVendorPins).length, 96))();
  for (const [id, [bytes, pin]] of Object.entries(runtimeVendorPins)) {
    guard(() => {
      assert.match(id, /^(?:zod|smol-toml)\/[a-zA-Z0-9_./-]+\.cjs$/);
      assert.ok(!id.split("/").includes("..") && (vendorBytes += bytes) <= 2 * 1024 * 1024);
      const separator = id.indexOf("/"),
        file = path.join(vendorRoot(id.slice(0, separator)), id.slice(separator + 1));
      const raw = readPinned(file, pin, 128 * 1024, false);
      assert.equal(Buffer.byteLength(raw), bytes);
      vendorSources.set(id, raw);
    })();
  }
  for (const id of [
    "eventsource-parser/dist/index.js",
    "eventsource-parser/dist/errors.js",
    "eventsource-parser/dist/parse.js",
  ]) {
    const row = integrationExtraVendorPins[id];
    guard(() =>
      assert.ok(row?.format === "esm" && (vendorBytes += row.bytes) <= 2 * 1024 * 1024),
    )();
    const raw = readPinned(
      path.join(vendorRoot("eventsource-parser"), id.slice("eventsource-parser/".length)),
      row.sha256,
      128 * 1024,
      false,
    );
    guard(() => assert.equal(Buffer.byteLength(raw), row.bytes))();
    vendorSources.set("locked:" + id, raw);
  }
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      TextEncoder,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      DOMException,
      Date: ports.Date,
      setTimeout: ports.schedule,
      clearTimeout: ports.clearTimer,
      setInterval: () => deny("interval"),
      clearInterval: () => deny("interval"),
      fetch: () => deny("uninjected HTTP"),
      process: Object.freeze({ env: Object.freeze({}), platform: "linux" }),
      console: Object.freeze({
        log: () => deny("console"),
        error: () => deny("console"),
        warn: () => deny("console"),
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const receiverParse = new Script("(text) => JSON.parse(text)", {
    filename: "finite:image-json",
    importModuleDynamically: () => deny("receiver import"),
  }).runInContext(context, { timeout: 1000 });
  const clone = guard((value, maximum = 32 * 1024 * 1024) => {
    const text = JSON.stringify(value);
    ports.bytes(text, maximum);
    return receiverParse(text);
  });
  context.structuredClone = clone;
  const native = {
    "node:fs/promises": {
      readFile: ports.readFile,
      mkdir: () => deny("mkdir"),
      rename: () => deny("rename"),
      stat: () => deny("stat"),
      writeFile: () => deny("writeFile"),
    },
    "node:path": {
      resolve: guard((...parts) => {
        assert.ok(
          parts.length <= 8 &&
            parts.every((part) => typeof part === "string" && part.length <= 4096),
        );
        return path.posix.resolve(...parts);
      }),
      dirname: path.posix.dirname,
      isAbsolute: path.posix.isAbsolute,
    },
    "node:os": { homedir: () => "/image-runtime" },
    "node:crypto": { randomUUID: ports.randomUUID },
    "node:child_process": { execFile: () => deny("child_process.execFile") },
    "node:util": { promisify },
    "node:timers/promises": { setTimeout: () => deny("unexpected retry delay") },
  };
  const modules = new Map(),
    cjsCache = new Map();
  const requireVendor = guard((id) => {
    if (cjsCache.has(id)) return cjsCache.get(id).exports;
    const raw = vendorSources.get(id);
    if (raw === undefined) return deny("unpinned CJS " + id);
    const module = { exports: {} };
    cjsCache.set(id, module);
    const require = guard((specifier) => {
      assert.equal(typeof specifier, "string");
      if (!specifier.startsWith(".")) return deny("vendor native/dynamic require " + specifier);
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier));
      const exact = [base, base + ".cjs", base + "/index.cjs"].find((name) =>
        vendorSources.has(name),
      );
      return exact === undefined ? deny("unknown vendor relative " + base) : requireVendor(exact);
    });
    const factory = new Script(
      "(function(exports,require,module,__filename,__dirname){\n" + raw + "\n})",
      { filename: "locked:" + id, importModuleDynamically: () => deny("vendor dynamic import") },
    ).runInContext(context, { timeout: 1000 });
    factory(module.exports, require, module, id, path.posix.dirname(id));
    return module.exports;
  });
  const synthetic = guard((id, values) => {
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
  });
  const unitFor = guard((url) => {
    if (modules.has(url)) return modules.get(url);
    const code = sources.get(url) ?? vendorSources.get(url);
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
    if (Object.hasOwn(native, specifier))
      return synthetic("finite:" + specifier, native[specifier]);
    if (specifier === "zod") return synthetic("locked:zod", requireVendor("zod/index.cjs"));
    if (specifier === "smol-toml")
      return synthetic("locked:smol-toml", requireVendor("smol-toml/dist/index.cjs"));
    if (specifier === "eventsource-parser")
      return unitFor("locked:eventsource-parser/dist/index.js");
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      if (parent.identifier.startsWith("locked:")) {
        const id =
          "locked:" +
          path.posix.normalize(
            path.posix.join(path.posix.dirname(parent.identifier.slice(7)), specifier),
          );
        if (!vendorSources.has(id)) return deny("unknown ESM vendor relative");
        return unitFor(id);
      }
      assert.ok(specifier.endsWith(".js"));
      const target = new URL(specifier.slice(0, -3) + ".ts", parent.identifier).href;
      if (!sources.has(target)) return deny("unknown relative source " + specifier);
      return unitFor(target);
    }
    return deny("unknown native/package import " + specifier);
  });
  const load = guard(async (relative) => {
    assert.ok(Object.hasOwn(imageSourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    ports.state.loaded.add(relative);
    return unit.namespace;
  });
  return { ports, load, clone };
}

export async function withImageRuntime(operation) {
  const ports = createImagePorts();
  let value, primary;
  try {
    value = await operation(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("nullish image fixture failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
