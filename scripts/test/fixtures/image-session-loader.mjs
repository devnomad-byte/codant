import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";
import { integrationExtraVendorPins } from "./exec-integration-vendors.mjs";
import { createImagePorts } from "./image-runtime-ports.mjs";
import { imageSessionSourcePins, imageSessionFixturePins } from "./image-session-pins.mjs";
import { createImageFilesPort } from "./image-session-files.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";

async function initialize(ports, profile = {}) {
  const { guard, deny } = ports;
  const sourcePins = profile.sourcePins ?? imageSessionSourcePins;
  const fixturePins = profile.fixturePins ?? imageSessionFixturePins;
  const generator = Object.hasOwn(profile, "generatorCheck");
  const artifactUrl = new URL("packages/api/schema/protocol.json", repo).href;
  const artifactDirectory = new URL("packages/api/schema/", repo).href;
  const artifact = { text: profile.protocolArtifact, reads: 0, writes: 0, mkdir: 0 };
  // Admission precedes all compiler, cache, source reads and evaluation.
  guard(() => {
    assert.ok(
      Object.keys(sourcePins).length > 0 && Object.keys(sourcePins).length <= 192,
      "DDD26 B/C source closure is not frozen",
    );
    assert.ok(
      Object.keys(fixturePins).length > 0 && Object.keys(fixturePins).length <= 12,
      "DDD26 B/C fixture closure is not frozen",
    );
    assert.ok(
      Object.keys(profile).every((name) =>
        ["sourcePins", "fixturePins", "generatorCheck", "protocolArtifact"].includes(name),
      ),
    );
    assert.ok(!generator || typeof profile.generatorCheck === "boolean");
    assert.ok(
      artifact.text === undefined ||
        (generator &&
          profile.generatorCheck === true &&
          typeof artifact.text === "string" &&
          Buffer.byteLength(artifact.text) <= 512 * 1024),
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
  for (const [relative, pin] of Object.entries(fixturePins)) {
    guard(() =>
      assert.match(
        relative,
        /^scripts\/test\/(?:fixtures\/(?:image-(?:runtime|session|submission)-[a-z]+|patch-runtime-ports|mcp-runtime-vendors|exec-integration-vendors)\.mjs|image-(?:runtime|session|submission)\.test\.mjs)$/,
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
    for (const [relative, pin] of Object.entries(sourcePins)) {
      guard(() =>
        assert.match(relative, /^packages\/(?:core|api|cli|sdk|ui)\/src\/[a-z0-9/-]+\.ts$/),
      )();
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
      process: Object.freeze({
        env: Object.freeze({ CODANT_DATA_DIR: "/image-session/data" }),
        platform: "linux",
        argv: Object.freeze(
          generator && profile.generatorCheck
            ? ["finite-image-generator", "--check"]
            : ["finite-image-generator"],
        ),
      }),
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
  let webCryptoCalls = 0,
    base64Calls = 0;
  context.crypto = Object.freeze({
    subtle: Object.freeze({
      digest: guard(async (algorithm, bytes) => {
        assert.equal(algorithm, "SHA-256");
        assert.ok(++webCryptoCalls <= 16 && ArrayBuffer.isView(bytes));
        ports.bytes(bytes, 32 * 1024 * 1024);
        return Uint8Array.from(
          createHash("sha256")
            .update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
            .digest(),
        ).buffer;
      }),
    }),
  });
  context.btoa = guard((binary) => {
    assert.equal(typeof binary, "string");
    assert.ok(++base64Calls <= 1024 && binary.length <= 32768);
    for (let index = 0; index < binary.length; index++) assert.ok(binary.charCodeAt(index) <= 255);
    return Buffer.from(binary, "latin1").toString("base64");
  });
  const files = createImageFilesPort(ports);
  ports.ownOwner(files, files.close, files.prove, "same original image FileHandles");
  const receivingError = new Script(
    "(code,file) => Object.assign(new Error(code+' '+file),{code})",
    {
      filename: "finite:image-file-errors",
      importModuleDynamically: () => deny("error dynamic import"),
    },
  ).runInContext(context, { timeout: 1000 });
  files.setErrorFactory(guard(receivingError));
  let hashCount = 0;
  const finiteHash = guard((algorithm) => {
    assert.equal(algorithm, "sha256");
    assert.ok(++hashCount <= 128);
    const original = createHash(algorithm);
    let used = 0,
      digested = false;
    const hash = {
      update: guard((value, encoding) => {
        assert.equal(digested, false);
        assert.ok(encoding === undefined || encoding === "utf8");
        used += ports.bytes(value, 64 * 1024 * 1024);
        assert.ok(used <= 64 * 1024 * 1024);
        original.update(value, encoding);
        return hash;
      }),
      digest: guard((encoding) => {
        assert.equal(encoding, "hex");
        assert.equal(digested, false);
        digested = true;
        return original.digest("hex");
      }),
    };
    return hash;
  });
  const native = {
    "node:fs/promises": {
      ...files.fs,
      mkdir: guard((file, options) => {
        if (file instanceof URL && file.href === artifactDirectory) {
          assert.equal(generator, true);
          assert.equal(profile.generatorCheck, false);
          assert.equal(options?.recursive, true);
          assert.ok(++artifact.mkdir <= 1);
          return Promise.resolve();
        }
        return files.fs.mkdir(file, options);
      }),
      writeFile: guard(async (file, text) => {
        assert.ok(
          generator &&
            profile.generatorCheck === false &&
            file instanceof URL &&
            file.href === artifactUrl,
        );
        assert.ok(++artifact.writes <= 1 && artifact.mkdir === 1);
        ports.bytes(text, 512 * 1024);
        assert.equal(typeof text, "string");
        artifact.text = text;
      }),
      readdir: () => deny("unneeded history readdir"),
      readFile: guard((file, encoding) => {
        if (file instanceof URL && file.href === artifactUrl) {
          assert.ok(
            generator && profile.generatorCheck === true && typeof artifact.text === "string",
          );
          assert.equal(encoding, "utf8");
          assert.ok(++artifact.reads <= 1);
          return Promise.resolve(artifact.text);
        }
        return file === ports.configPath
          ? ports.readFile(file, encoding)
          : files.readRawHistory(file, encoding);
      }),
    },
    "node:fs": {
      constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }),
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
      join: path.posix.join,
      relative: path.posix.relative,
      basename: path.posix.basename,
      extname: path.posix.extname,
      sep: path.posix.sep,
      win32: { join: path.win32.join, dirname: path.win32.dirname },
    },
    "node:os": { homedir: () => "/image-session" },
    "node:crypto": { randomUUID: ports.randomUUID, createHash: finiteHash },
    "node:child_process": {
      execFile: () => deny("child_process.execFile"),
      spawn: () => deny("clipboard native child"),
    },
    "node:util": { promisify, TextDecoder },
    "node:string_decoder": { StringDecoder },
    "node:timers/promises": { setTimeout: () => deny("unexpected retry delay") },
  };
  const modules = new Map(),
    cjsCache = new Map();
  const aliases = new Map();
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
    if (specifier === "../windows-powershell.js") {
      assert.equal(
        parent.identifier,
        new URL("packages/core/src/ant/image-clipboard.ts", repo).href,
      );
      return synthetic("finite:windows-clipboard-program", {
        resolveWindowsPowerShell: () => deny("clipboard system program"),
      });
    }
    if (aliases.has(specifier))
      return synthetic("actual-alias:" + specifier, aliases.get(specifier));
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
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    ports.state.loaded.add(relative);
    return unit.namespace;
  });
  // Aliases expose the real narrow namespaces; no image owner or acquisition method is mocked.
  const imageFiles = await load("packages/core/src/ant/image-files.ts");
  const clipboard = await load("packages/core/src/ant/image-clipboard.ts");
  const acquisition = await load("packages/core/src/ant/image-file-input.ts");
  aliases.set("@codant/core/ant", { ...imageFiles, ...clipboard, ...acquisition });
  aliases.set(
    "@codant/api/image-input-protocol",
    await load("packages/api/src/image-input-protocol.ts"),
  );
  for (const [name, relative] of [
    ["protocol", "packages/api/src/protocol.ts"],
    ["framing", "packages/api/src/framing.ts"],
    ["session-input-protocol", "packages/api/src/session-input-protocol.ts"],
    ["session-image-client", "packages/api/src/session-image-client.ts"],
    ["skill-client", "packages/api/src/skill-client.ts"],
    ["mcp-client", "packages/api/src/mcp-client.ts"],
    ["exec-client", "packages/api/src/exec-client.ts"],
  ])
    if (Object.hasOwn(sourcePins, relative))
      aliases.set("@codant/api/" + name, await load(relative));
  const ownImageOwner = guard((owner) => {
    ports.ownOwner(
      owner,
      async () => {
        const failures = await owner.drain();
        if (failures.length)
          throw new AggregateError(failures, "original image owner drain failed");
      },
      guard(() => assert.equal(owner.hasActiveWork, false)),
      "actual image owner",
    );
    return owner;
  });
  const until = guard(async (predicate, label) => {
    assert.equal(typeof predicate, "function");
    for (let attempt = 0; attempt < 512; attempt++) {
      if (guard(predicate)()) return;
      await Promise.resolve();
    }
    assert.fail("bounded image wait: " + label);
  });
  return {
    ports,
    files,
    load,
    clone,
    ownImageOwner,
    until,
    error: guard(receivingError),
    getProtocolArtifact: guard(() => {
      assert.equal(generator, true);
      assert.equal(typeof artifact.text, "string");
      return artifact.text;
    }),
  };
}

export async function withImageSessionRuntime(operation, profile) {
  const ports = createImagePorts();
  let value, primary;
  try {
    value = await operation(await initialize(ports, profile));
  } catch (error) {
    primary = error ?? new Error("nullish image fixture failure", { cause: error });
  } finally {
    await ports.finish(primary);
  }
  return value;
}
