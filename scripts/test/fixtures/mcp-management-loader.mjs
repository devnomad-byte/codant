// DDD23 S5 NEW. Exact source pins are frozen after authors finish; ROOT alone evaluates.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { EventEmitter } from "node:events";
import { BlockList, isIP } from "node:net";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { domainToASCII, fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler, readPinned } from "./mcp-fixture-source.mjs";
import { createMcpManagementPorts } from "./mcp-management-ports.mjs";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";

const repo = new URL("../../../", import.meta.url);
const packageRequire = createRequire(new URL("packages/core/package.json", repo));
const compiler = packageRequire.resolve("typescript");
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const sourceData = JSON.parse(
  readPinned(
    new URL("mcp-management-sources.json", import.meta.url),
    "0fa3010531f3eaab74ac60507920b30b0f8f47e44fc8fb9ccaab17940f6997e2",
    128 * 1024,
  ),
);
export const sourcePins = Object.freeze(sourceData.sources);
const schemaVendorIds =
  `ajv/dist/2019.js ajv/dist/2020.js ajv/dist/ajv.js ajv/dist/compile/codegen/code.js
ajv/dist/compile/codegen/index.js ajv/dist/compile/codegen/scope.js ajv/dist/compile/errors.js
ajv/dist/compile/index.js ajv/dist/compile/names.js ajv/dist/compile/ref_error.js
ajv/dist/compile/resolve.js ajv/dist/compile/rules.js ajv/dist/compile/util.js
ajv/dist/compile/validate/applicability.js ajv/dist/compile/validate/boolSchema.js
ajv/dist/compile/validate/dataType.js ajv/dist/compile/validate/defaults.js
ajv/dist/compile/validate/index.js ajv/dist/compile/validate/keyword.js
ajv/dist/compile/validate/subschema.js ajv/dist/core.js ajv/dist/refs/data.json
ajv/dist/refs/json-schema-2019-09/index.js ajv/dist/refs/json-schema-2019-09/meta/applicator.json
ajv/dist/refs/json-schema-2019-09/meta/content.json
ajv/dist/refs/json-schema-2019-09/meta/core.json
ajv/dist/refs/json-schema-2019-09/meta/format.json
ajv/dist/refs/json-schema-2019-09/meta/meta-data.json
ajv/dist/refs/json-schema-2019-09/meta/validation.json
ajv/dist/refs/json-schema-2019-09/schema.json ajv/dist/refs/json-schema-2020-12/index.js
ajv/dist/refs/json-schema-2020-12/meta/applicator.json
ajv/dist/refs/json-schema-2020-12/meta/content.json
ajv/dist/refs/json-schema-2020-12/meta/core.json
ajv/dist/refs/json-schema-2020-12/meta/format-annotation.json
ajv/dist/refs/json-schema-2020-12/meta/meta-data.json
ajv/dist/refs/json-schema-2020-12/meta/unevaluated.json
ajv/dist/refs/json-schema-2020-12/meta/validation.json
ajv/dist/refs/json-schema-2020-12/schema.json ajv/dist/refs/json-schema-draft-07.json
ajv/dist/runtime/equal.js ajv/dist/runtime/ucs2length.js ajv/dist/runtime/uri.js
ajv/dist/runtime/validation_error.js ajv/dist/vocabularies/applicator/additionalItems.js
ajv/dist/vocabularies/applicator/additionalProperties.js ajv/dist/vocabularies/applicator/allOf.js
ajv/dist/vocabularies/applicator/anyOf.js ajv/dist/vocabularies/applicator/contains.js
ajv/dist/vocabularies/applicator/dependencies.js
ajv/dist/vocabularies/applicator/dependentSchemas.js ajv/dist/vocabularies/applicator/if.js
ajv/dist/vocabularies/applicator/index.js ajv/dist/vocabularies/applicator/items.js
ajv/dist/vocabularies/applicator/items2020.js ajv/dist/vocabularies/applicator/not.js
ajv/dist/vocabularies/applicator/oneOf.js ajv/dist/vocabularies/applicator/patternProperties.js
ajv/dist/vocabularies/applicator/prefixItems.js ajv/dist/vocabularies/applicator/properties.js
ajv/dist/vocabularies/applicator/propertyNames.js ajv/dist/vocabularies/applicator/thenElse.js
ajv/dist/vocabularies/code.js ajv/dist/vocabularies/core/id.js ajv/dist/vocabularies/core/index.js
ajv/dist/vocabularies/core/ref.js ajv/dist/vocabularies/discriminator/index.js
ajv/dist/vocabularies/discriminator/types.js ajv/dist/vocabularies/draft2020.js
ajv/dist/vocabularies/draft7.js ajv/dist/vocabularies/dynamic/dynamicAnchor.js
ajv/dist/vocabularies/dynamic/dynamicRef.js ajv/dist/vocabularies/dynamic/index.js
ajv/dist/vocabularies/dynamic/recursiveAnchor.js ajv/dist/vocabularies/dynamic/recursiveRef.js
ajv/dist/vocabularies/format/format.js ajv/dist/vocabularies/format/index.js
ajv/dist/vocabularies/metadata.js ajv/dist/vocabularies/next.js
ajv/dist/vocabularies/unevaluated/index.js ajv/dist/vocabularies/unevaluated/unevaluatedItems.js
ajv/dist/vocabularies/unevaluated/unevaluatedProperties.js
ajv/dist/vocabularies/validation/const.js ajv/dist/vocabularies/validation/dependentRequired.js
ajv/dist/vocabularies/validation/enum.js ajv/dist/vocabularies/validation/index.js
ajv/dist/vocabularies/validation/limitContains.js ajv/dist/vocabularies/validation/limitItems.js
ajv/dist/vocabularies/validation/limitLength.js ajv/dist/vocabularies/validation/limitNumber.js
ajv/dist/vocabularies/validation/limitProperties.js ajv/dist/vocabularies/validation/multipleOf.js
ajv/dist/vocabularies/validation/pattern.js ajv/dist/vocabularies/validation/required.js
ajv/dist/vocabularies/validation/uniqueItems.js fast-deep-equal/index.js fast-uri/index.js
fast-uri/lib/schemes.js fast-uri/lib/utils.js json-schema-traverse/index.js`.split(/\s+/);
const schemaVendorFingerprint = "862670f237afd0a1fec1f0dd7f0c98489969e5f69fdfb416767aa495f56233f2";
const vendorRoots = new Map();
const ajvRequire = createRequire(packageRequire.resolve("ajv/package.json"));
for (const [name, version, resolver] of [
  ["ajv", "8.20.0", packageRequire],
  ["zod", "4.6.5", packageRequire],
  ["smol-toml", "1.8.0", packageRequire],
  ["fast-uri", "3.1.8", ajvRequire],
  ["fast-deep-equal", "3.1.3", ajvRequire],
  ["json-schema-traverse", "1.0.0", ajvRequire],
]) {
  const entry = resolver.resolve(name);
  const root =
    name === "smol-toml"
      ? path.resolve(entry, "../..")
      : path.dirname(resolver.resolve(name + "/package.json"));
  assert.equal(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version, version);
  vendorRoots.set(name, root);
}

let currentAllocation, retainedFailure;

export async function createMcpManagementFixture() {
  if (retainedFailure)
    throw new Error("Prior S5 original failure retained; no new allocation", {
      cause: retainedFailure.cause,
    });
  assert.equal(currentAllocation, undefined);
  currentAllocation = { runtimes: [], jobs: [], operations: [], drains: [], bodyDrains: new Map() };
  const ports = createMcpManagementPorts(),
    { state, deny } = ports;
  currentAllocation.ports = ports;
  function track(original, label) {
    assert.ok(currentAllocation.jobs.length < 8192);
    const row = { original, label, settled: false, rejected: false };
    currentAllocation.jobs.push(row);
    row.observer = original.then(
      (value) => {
        row.settled = true;
        row.value = value;
      },
      (cause) => {
        row.settled = true;
        row.rejected = true;
        row.cause = cause;
      },
    );
    return original;
  }
  const vendorSources = new Map(),
    manifest = [];
  currentAllocation.vendorSources = vendorSources;
  currentAllocation.vendorSources = vendorSources;
  assert.equal(schemaVendorIds.length, 100);
  let vendorBytes = 0;
  for (const id of schemaVendorIds) {
    const slash = id.indexOf("/"),
      root = vendorRoots.get(id.slice(0, slash));
    assert.ok(root);
    const relative = id.slice(slash + 1);
    assert.match(relative, /^[a-zA-Z0-9_./-]+\.(?:js|json)$/);
    assert.ok(!relative.split("/").includes(".."));
    const file = path.join(root, relative),
      info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 128 * 1024);
    const raw = readFileSync(file);
    assert.equal(raw.length, info.size);
    manifest.push([id, raw.length, hash(raw)]);
    vendorBytes += raw.length;
    assert.ok(vendorBytes <= 512 * 1024);
    vendorSources.set(id, raw.toString("utf8"));
  }
  assert.equal(vendorBytes, 302047);
  assert.equal(hash(JSON.stringify(manifest)), schemaVendorFingerprint);
  let runtimeVendorBytes = 0;
  assert.equal(Object.keys(runtimeVendorPins).length, 96);
  for (const [id, [bytes, pin]] of Object.entries(runtimeVendorPins)) {
    const slash = id.indexOf("/"),
      name = id.slice(0, slash),
      relative = id.slice(slash + 1);
    assert.match(relative, /^[a-zA-Z0-9_./-]+\.cjs$/);
    assert.ok(!relative.split("/").includes(".."));
    assert.ok(vendorRoots.has(name));
    const raw = readPinned(path.join(vendorRoots.get(name), relative), pin, 128 * 1024);
    assert.equal(Buffer.byteLength(raw), bytes);
    runtimeVendorBytes += bytes;
    assert.ok(runtimeVendorBytes <= 2 * 1024 * 1024);
    vendorSources.set(id, raw);
  }
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const { sources, compileSource } = createPinnedSourceCompiler({
    repo,
    sourcePins,
    sourcePathPattern: /^packages\/(?:core|api|cli|ui|sdk)\/src\/[a-zA-Z0-9_/-]+\.ts$/,
    ts,
    deny,
  });
  currentAllocation.sources = sources;

  function createRuntime(workerRow) {
    const worker = workerRow !== undefined;
    assert.ok(currentAllocation.runtimes.length < 96);
    const runtimeRecord = { workerRow };
    currentAllocation.runtimes.push(runtimeRecord);
    const context = createContext(
      {
        Buffer,
        Uint8Array,
        TextEncoder,
        TextDecoder,
        URL,
        URLSearchParams,
        Headers,
        Error,
        TypeError,
        RangeError,
        AggregateError,
        DOMException,
        structuredClone,
        queueMicrotask: ports.queueMicrotask,
        crypto: {
          subtle: {
            digest: ports.guard((algorithm, bytes) => {
              assert.equal(algorithm, "SHA-256");
              assert.ok(
                ArrayBuffer.isView(bytes) ||
                  Object.prototype.toString.call(bytes) === "[object ArrayBuffer]",
              );
              assert.ok(bytes.byteLength <= 16 * 1024 * 1024);
              const view = ArrayBuffer.isView(bytes)
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : new Uint8Array(bytes);
              return webcrypto.subtle.digest(algorithm, view);
            }),
          },
        },
        atob: ports.guard((value) => {
          assert.ok(typeof value === "string" && value.length <= 16 * 1024);
          return Buffer.from(value, "base64").toString("latin1");
        }),
        btoa: ports.guard((value) => {
          assert.ok(typeof value === "string" && value.length <= 12 * 1024);
          for (let i = 0; i < value.length; i++) assert.ok(value.charCodeAt(i) <= 255);
          return Buffer.from(value, "latin1").toString("base64");
        }),
        Date: ports.Date,
        AbortController,
        AbortSignal: ports.AbortSignal,
        setTimeout: ports.schedule,
        clearTimeout: (token) =>
          ports.state.closed ? deny("timer after fixture close") : ports.clearTimer(token),
        setInterval: ports.setInterval,
        clearInterval: ports.clearInterval,
        setImmediate: (callback, ...args) => ports.schedule(callback, 0, ...args),
        clearImmediate: ports.clearTimer,
        fetch: () => deny("native fetch"),
        process: {
          env: ports.environment,
          argv: [...ports.host.argv],
          stdout: ports.host.stdout,
          stderr: ports.host.stderr,
          stdin: {
            isTTY: false,
            on: () => deny("stdin business IO"),
            setEncoding: () => deny("stdin business IO"),
          },
          get exitCode() {
            return ports.host.exitCode;
          },
          set exitCode(value) {
            ports.guard(() => {
              assert.ok(value === undefined || value === 0 || value === 1);
              ports.host.exitCode = value;
            })();
          },
          exit: () => deny("native process exit"),
          platform: "linux",
          cwd: () => "/mcp-fixture",
          chdir: () => deny("process.chdir"),
        },
        console: {
          log: () => deny("console"),
          warn: () => deny("console"),
          error: () => deny("console"),
        },
      },
      { codeGeneration: { strings: worker, wasm: false } },
    );
    runtimeRecord.context = context;
    context.global = context;
    const parseJson = new Script("(text) => JSON.parse(text)", {
      filename: "finite:json-parser",
      importModuleDynamically: () => deny("JSON parser dynamic import"),
    }).runInContext(context, { timeout: 1000 });
    const clone = (value, maximum) => parseJson(JSON.stringify(ports.bounded(value, maximum)));
    const modules = new Map(),
      cjsCache = new Map(),
      aliases = new Map(),
      loads = new Map();
    Object.assign(runtimeRecord, { modules, cjsCache, aliases, loads });
    function requireVendor(id) {
      const callerVendor = /^(?:zod|smol-toml)\//.test(id);
      if (worker ? callerVendor : !callerVendor) return deny("vendor on the wrong thread " + id);
      if (cjsCache.has(id)) return cjsCache.get(id).exports;
      const raw = vendorSources.get(id);
      if (raw === undefined) return deny("unknown package require " + id);
      const module = { exports: {} };
      cjsCache.set(id, module);
      state.vendors.add(id);
      if (id.endsWith(".json")) {
        module.exports = parseJson(raw);
        return module.exports;
      }
      const require = (specifier) => {
        assert.equal(typeof specifier, "string");
        if (specifier === "require-from-string") return deny("require-from-string");
        if (
          !specifier.startsWith(".") &&
          !/^(?:ajv\/dist\/[a-zA-Z0-9_/-]+|fast-uri|fast-deep-equal|json-schema-traverse|zod|smol-toml)$/.test(
            specifier,
          )
        )
          return deny("native or unknown vendor require " + specifier);
        const base = specifier.startsWith(".")
          ? path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier))
          : ["fast-uri", "fast-deep-equal", "json-schema-traverse"].includes(specifier)
            ? specifier + "/index.js"
            : specifier === "zod"
              ? "zod/index.cjs"
              : specifier === "smol-toml"
                ? "smol-toml/dist/index.cjs"
                : specifier;
        const exact = [base, base + ".js", base + "/index.js", base + ".cjs"].find((name) =>
          vendorSources.has(name),
        );
        return exact === undefined
          ? deny("unreviewed vendor resolution " + base)
          : requireVendor(exact);
      };
      const factory = new Script(
        "(function(exports,require,module,__filename,__dirname){\n" + raw + "\n})",
        { filename: "locked:" + id, importModuleDynamically: () => deny("vendor dynamic import") },
      ).runInContext(context, { timeout: 1000 });
      factory(module.exports, require, module, id, path.posix.dirname(id));
      return module.exports;
    }
    function synthetic(id, value) {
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
    }
    function unitFor(url) {
      if (modules.has(url)) return modules.get(url);
      const code = compileSource(url);
      state.loaded.add(url.slice(repo.href.length));
      const unit = new SourceTextModule(code, {
        context,
        identifier: url,
        initializeImportMeta(meta) {
          meta.url = url;
        },
        importModuleDynamically: async (specifier, parent) => {
          const entry = new URL("packages/cli/src/index.ts", repo).href;
          if (
            worker ||
            parent.identifier !== entry ||
            !["./mcp-command.js", "./terminal-output.js"].includes(specifier)
          )
            return deny("source dynamic import " + specifier);
          const relative = new URL(specifier.replace(/\.js$/, ".ts"), entry).href.slice(
            repo.href.length,
          );
          await loadNamespace(relative);
          const target = unitFor(new URL(relative, repo).href);
          return target;
        },
      });
      modules.set(url, unit);
      return unit;
    }
    function loadNamespace(relative) {
      assert.ok(Object.hasOwn(sourcePins, relative));
      if (loads.has(relative)) return loads.get(relative);
      const original = (async () => {
        const unit = unitFor(new URL(relative, repo).href);
        if (unit.status === "unlinked") await track(unit.link(link), "link:" + relative);
        if (unit.status === "linked")
          await track(unit.evaluate({ timeout: 1000 }), "evaluate:" + relative);
        return unit.namespace;
      })();
      loads.set(relative, original);
      return track(original, "load:" + relative);
    }
    function coreAlias(specifier) {
      if (worker) return deny("core alias in schema Worker");
      if (aliases.has(specifier)) return aliases.get(specifier);
      const pending = (async () => {
        const name = specifier.slice("@codant/core/".length);
        let value = ports.host.core[name];
        if (Object.hasOwn(sourceData.coreAliases, specifier)) {
          for (const relative of sourceData.coreAliases[specifier])
            value = { ...value, ...(await loadNamespace(relative)) };
        }
        if (value === undefined) return deny("unknown core alias " + specifier);
        return synthetic("finite-core:" + name, value);
      })();
      aliases.set(specifier, track(pending, "alias:" + specifier));
      return pending;
    }
    function link(specifier, parent) {
      if (specifier.startsWith("@codant/core/")) return coreAlias(specifier);
      if (specifier.startsWith("@codant/api/")) {
        const suffix = specifier.slice("@codant/api/".length);
        if (!Object.hasOwn(sourceData.apiAliases, suffix))
          return deny("unknown API alias " + specifier);
        return loadNamespace(sourceData.apiAliases[suffix]).then((value) =>
          synthetic("api-alias:" + suffix, value),
        );
      }
      if (specifier === "node:events") return synthetic("finite-events", { EventEmitter });
      if (
        specifier === "node:async_hooks" &&
        parent.identifier === new URL("packages/api/src/scout-approvals.ts", repo).href
      )
        return synthetic("approval-context", { AsyncLocalStorage });
      if (specifier === "node:net")
        return synthetic("finite-net", { ...ports.sockets.net, BlockList, isIP });
      if (specifier === "node:url") return synthetic("pure-url", { domainToASCII, fileURLToPath });
      if (specifier === "node:path")
        return synthetic("pure-path", {
          isAbsolute: path.posix.isAbsolute,
          resolve: (...parts) => path.posix.resolve("/mcp-fixture", ...parts),
          join: path.posix.join,
          dirname: path.posix.dirname,
          basename: path.posix.basename,
          relative: path.posix.relative,
          extname: path.posix.extname,
          sep: "/",
          parse: path.posix.parse,
          normalize: path.posix.normalize,
          toNamespacedPath: path.win32.toNamespacedPath,
          posix: path.posix,
          win32: path.win32,
        });
      if (specifier === "node:os") return synthetic("pure-os", { homedir: () => "/mcp-fixture" });
      if (specifier === "node:fs/promises") {
        if (worker) return deny("filesystem in schema Worker");
        return synthetic("finite-files", {
          ...ports.files.api,
          lstat: () => deny("native filesystem lstat"),
          readdir: () => deny("native filesystem readdir"),
          readlink: () => deny("native filesystem readlink"),
          realpath: () => deny("native filesystem realpath"),
          rename: () => deny("filesystem rename"),
        });
      }
      if (specifier === "node:fs") {
        if (worker) return deny("filesystem in schema Worker");
        return synthetic("finite-file-declarations", {
          constants: Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 131072, O_NONBLOCK: 2048 }),
          ...Object.fromEntries(
            [
              "closeSync",
              "fstatSync",
              "lstatSync",
              "openSync",
              "readSync",
              "realpathSync",
              "readFileSync",
            ].map((name) => [name, () => deny("native fs " + name)]),
          ),
        });
      }
      if (specifier === "node:child_process")
        return synthetic("denied-process", { spawn: () => deny("native spawn") });
      if (specifier === "node:module")
        return synthetic("denied-require", { createRequire: () => deny("native require") });
      if (specifier === "node:timers/promises")
        return synthetic("denied-delay", { setTimeout: () => deny("native delay") });
      if (specifier === "node:perf_hooks")
        return synthetic("finite-clock", { performance: { now: ports.now } });
      if (specifier === "node:crypto")
        return synthetic("crypto", { createHash, createHmac, randomBytes, randomUUID });
      if (specifier === "node:util")
        return synthetic("pure-util", { isDeepStrictEqual, TextDecoder });
      if (specifier === "node:worker_threads")
        return synthetic(
          "worker-threads",
          worker
            ? { parentPort: workerRow.parent, workerData: clone({ epoch: workerRow.epoch }, 4096) }
            : { Worker: ports.Worker },
        );
      if (specifier === "zod") return synthetic("zod", requireVendor("zod/index.cjs"));
      if (specifier === "smol-toml")
        return synthetic("smol-toml", requireVendor("smol-toml/dist/index.cjs"));
      if (specifier === "ajv") return synthetic("ajv", requireVendor("ajv/dist/ajv.js"));
      if (specifier === "ajv/dist/2019.js")
        return synthetic("ajv2019", requireVendor("ajv/dist/2019.js"));
      if (specifier === "ajv/dist/2020.js")
        return synthetic("ajv2020", requireVendor("ajv/dist/2020.js"));
      if (
        specifier === "@decimalturn/toml-patch" &&
        parent.identifier === new URL("packages/core/src/model/config-text.ts", repo).href
      )
        return synthetic("denied-toml-edit", {
          parse: () => deny("unrelated model config edit"),
          TomlDocument: function () {
            deny("unrelated model config edit");
          },
        });
      if (!specifier.startsWith(".")) return deny("unknown native or external import " + specifier);
      const url = new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts");
      if (url === new URL("packages/core/src/mcp/transport.ts", repo).href) {
        compileSource(url);
        return synthetic("finite-transport", {
          HttpTransport: ports.HttpTransport,
          StdioTransport: ports.StdioTransport,
          sanitizeToolName: () => deny("retired sanitize naming"),
        });
      }
      const relative = url.slice(repo.href.length),
        peripheral = worker ? undefined : ports.host.peripheral(relative);
      if (peripheral !== undefined) {
        compileSource(url);
        return synthetic("finite-peripheral:" + relative, peripheral);
      }
      return unitFor(url);
    }
    return {
      clone,
      load: loadNamespace,
    };
  }
  const main = createRuntime();
  state.mainClone = main.clone;
  const headers = await main.load("packages/core/src/mcp/http-headers.ts");
  state.HeaderClass = headers.McpHttpHeaders;
  state.startWorker = ports.guard(async (row) => {
    row.parent = new EventEmitter();
    row.parent.postMessage = ports.guard((value) => {
      assert.ok(row.replies.length < 1024);
      row.replies.push(ports.bounded(value, 5 * 1024 * 1024));
      row.message(value);
    });
    row.runtime = createRuntime(row);
    await row.runtime.load("packages/core/src/mcp/schema-worker.ts");
  });
  const manager = await main.load("packages/core/src/mcp/manager.ts");
  const owner = await main.load("packages/core/src/mcp/schema-owner.ts");
  const connection = await main.load("packages/core/src/mcp/client.ts");
  await main.load("packages/core/src/model/types.ts");
  return Object.assign(ports, {
    manager,
    owner,
    connection,
    sourcePins,
    async runCli(args) {
      ports.setArguments(["mcp", ...args]);
      const start = ports.host.output.length,
        diagnostics = ports.host.diagnostics.length;
      await createRuntime().load("packages/cli/src/index.ts");
      return {
        code: ports.host.exitCode ?? 0,
        output: ports.host.output.slice(start).join(""),
        diagnostics: ports.host.diagnostics.slice(diagnostics).join(""),
      };
    },
    async generateProtocol(check = false) {
      ports.setArguments(check ? ["--check"] : []);
      await createRuntime().load("packages/api/src/generate.ts");
      return ports.files.state.generated;
    },
    clone: main.clone,
    async load(relative) {
      return main.load(relative);
    },
    bodyDrain(owner) {
      assert.ok(state.owners.includes(owner));
      assert.ok(!currentAllocation.bodyDrains.has(owner));
      const original = owner.drain();
      const row = { owner, original };
      currentAllocation.bodyDrains.set(owner, row);
      track(original, "body-final-drain");
      return original;
    },
    async close() {
      await ports.settle();
      assert.ok(
        currentAllocation.jobs.every((row) => row.settled && !row.rejected),
        "Original module/body work must already settle successfully",
      );
      assert.ok(currentAllocation.operations.every((row) => row.settled));
      ports.sockets.assertIdle();
      ports.files.assertSettled();
      ports.host.assertSettled();
      assert.equal(ports.intervals.size, 0);
      ports.assertIdle();
      ports.sockets.close();
      for (const owned of state.owners) {
        const body = currentAllocation.bodyDrains.get(owned);
        if (body) {
          await body.original;
          continue;
        }
        owned.close();
        const original = owned.drain();
        const row = { owned, original };
        currentAllocation.drains.push(row);
        row.observer = original.then(
          (value) => {
            row.settled = true;
            row.value = value;
          },
          (cause) => {
            row.settled = true;
            row.rejected = true;
            row.cause = cause;
          },
        );
        await original;
      }
      for (const owned of state.auditOwners) {
        const original = owned.drain();
        const row = { owned, original };
        currentAllocation.drains.push(row);
        row.observer = original.then(
          (value) => {
            row.settled = true;
            row.value = value;
          },
          (cause) => {
            row.settled = true;
            row.rejected = true;
            row.cause = cause;
          },
        );
        await original;
      }
      await ports.settle();
      ports.assertSettled();
      ports.files.assertSettled();
      ports.sockets.assertSettled();
      ports.host.assertSettled();
      assert.equal(ports.intervals.size, 0);
      assert.ok(currentAllocation.drains.every((row) => row.settled && !row.rejected));
      state.closed = true;
    },
  });
}
export function observeMcpManagementOperation(original) {
  assert.ok(currentAllocation && currentAllocation.operations.length < 4096);
  const row = { original, settled: false, rejected: false };
  currentAllocation.operations.push(row);
  row.observer = original.then(
    (value) => {
      row.settled = true;
      row.value = value;
      return { value };
    },
    (cause) => {
      row.settled = true;
      row.rejected = true;
      row.cause = cause;
      return { error: cause };
    },
  );
  return row.observer;
}
export async function withMcpManagementFixture(run) {
  if (retainedFailure)
    throw new Error("Prior MCP S5 failure retained; no new fixture", {
      cause: retainedFailure.cause,
    });
  let fixture;
  try {
    fixture = await createMcpManagementFixture();
    currentAllocation.fixture = fixture;
    await run(fixture);
    await fixture.close();
    currentAllocation = undefined;
  } catch (cause) {
    retainedFailure = { allocation: currentAllocation, fixture, cause };
    throw cause;
  }
}
