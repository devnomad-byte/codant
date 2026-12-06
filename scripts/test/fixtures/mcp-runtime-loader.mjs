// DDD23 S4 NEW. Exact source pins are frozen after authors finish; ROOT alone evaluates.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { domainToASCII, fileURLToPath } from "node:url";
import { BlockList, isIP } from "node:net";
import { getSystemErrorMap, isDeepStrictEqual, promisify } from "node:util";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler, readPinned } from "./mcp-fixture-source.mjs";
import { createMcpRuntimePorts } from "./mcp-runtime-ports.mjs";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";

const repo = new URL("../../../", import.meta.url);
const packageRequire = createRequire(new URL("packages/core/package.json", repo));
const compiler = packageRequire.resolve("typescript");
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const sourceData = JSON.parse(
  readPinned(
    new URL("mcp-runtime-sources.json", import.meta.url),
    "d68a8228d2f4ea91e125937faa920ad48a8ee77e8be251047c44552a83912ff7",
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

const esmRoots = new Map([
  ["stream-chain", path.resolve(packageRequire.resolve("stream-chain/defs.js"), "../..")],
  ["stream-json", path.resolve(packageRequire.resolve("stream-json/core/parser.js"), "../../..")],
]);
for (const [name, version] of [
  ["stream-chain", "4.2.5"],
  ["stream-json", "3.7.0"],
])
  assert.equal(
    JSON.parse(readFileSync(path.join(esmRoots.get(name), "package.json"), "utf8")).version,
    version,
  );
let currentAllocation, retainedFailure;
const retainedFaultFixtures = [];
export async function createMcpRuntimeFixture() {
  const ports = createMcpRuntimePorts(),
    { state, deny } = ports;
  currentAllocation = { ports, runtimes: [] };
  const vendorSources = new Map(),
    manifest = [];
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
    sourcePathPattern: /^packages\/(?:core|api)\/src\/[a-zA-Z0-9_/-]+\.ts$/,
    ts,
    deny,
  });
  currentAllocation.sources = sources;
  const esmSources = new Map();
  currentAllocation.esmSources = esmSources;
  for (const [id, row] of Object.entries(sourceData.esm)) {
    const slash = id.indexOf("/"),
      root = esmRoots.get(id.slice(0, slash)),
      relative = id.slice(slash + 1);
    assert.ok(root && !relative.split("/").includes(".."));
    const raw = readPinned(path.join(root, relative), row.sha256, 128 * 1024);
    assert.equal(Buffer.byteLength(raw), row.bytes);
    esmSources.set(id, raw);
  }
  assert.equal(esmSources.size, 8);
  function createRuntime(workerRow) {
    const worker = workerRow !== undefined;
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
        Date: ports.Date,
        AbortController,
        AbortSignal: ports.AbortSignal,
        setTimeout: ports.schedule,
        clearTimeout: (token) =>
          ports.state.closed ? deny("timer after fixture close") : ports.clearTimer(token),
        setInterval: ports.setInterval,
        clearInterval: ports.clearInterval,
        fetch: () => deny("native fetch"),
        process: {
          env: ports.environment,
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
    currentAllocation.runtimes.push({ context, modules, cjsCache, aliases, loads });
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
        importModuleDynamically: () => deny("source dynamic import"),
      });
      modules.set(url, unit);
      return unit;
    }
    function loadNamespace(relative) {
      assert.ok(Object.hasOwn(sourcePins, relative));
      if (loads.has(relative)) return loads.get(relative).original;
      const original = (async () => {
        const unit = unitFor(new URL(relative, repo).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
        return unit.namespace;
      })();
      const record = { original, settled: false };
      loads.set(relative, record);
      record.observer = original.then(
        (value) => {
          record.settled = true;
          record.value = value;
        },
        (cause) => {
          record.settled = true;
          record.cause = cause;
        },
      );
      return original;
    }
    function esmUnit(id) {
      assert.ok(!worker && Object.hasOwn(sourceData.esm, id));
      const key = "locked-esm:" + id;
      if (modules.has(key)) return modules.get(key);
      state.vendors.add(id);
      const unit = new SourceTextModule(esmSources.get(id), {
        context,
        identifier: key,
        importModuleDynamically: () => deny("vendor dynamic import"),
      });
      modules.set(key, unit);
      return unit;
    }
    function coreAlias(specifier) {
      if (worker) return deny("core alias in schema Worker");
      if (aliases.has(specifier)) return aliases.get(specifier);
      const pending = (async () => {
        const name = specifier.slice("@codant/core/".length);
        let value = ports.host.core[name];
        if (name === "mcp") value = await loadNamespace("packages/core/src/mcp/manager.ts");
        else if (name === "platform")
          value = {
            ...value,
            ...(await loadNamespace("packages/core/src/sandbox/windows-data-root.ts")),
          };
        else if (name === "bus")
          value = {
            ...value,
            ...(await loadNamespace("packages/core/src/bus/command-draft.ts")),
            ...(await loadNamespace("packages/core/src/bus/signals.ts")),
            ...(await loadNamespace("packages/core/src/context/collaboration-evidence.ts")),
          };
        else if (name === "model")
          value = {
            ...value,
            ...(await loadNamespace("packages/core/src/model/types.ts")),
            ...(await loadNamespace("packages/core/src/model/config.ts")),
            ...(await loadNamespace("packages/core/src/model/discover-service.ts")),
          };
        else if (name === "ant")
          value = {
            ...value,
            ...(await loadNamespace("packages/core/src/ant/history-manager.ts")),
            ...(await loadNamespace("packages/core/src/ant/history-record.ts")),
            ...(await loadNamespace("packages/core/src/ant/session-history-writer.ts")),
            ...(await loadNamespace("packages/core/src/ant/session-history-persistence.ts")),
            ...(await loadNamespace("packages/core/src/ant/worker-message.ts")),
            ...(await loadNamespace("packages/core/src/ant/mcp-audit.ts")),
            ...(await loadNamespace("packages/core/src/ant/image-files.ts")),
            ...(await loadNamespace("packages/core/src/ant/task-history-reader.ts")),
            ...(await loadNamespace("packages/core/src/ant/task-history-encoded-path.ts")),
            ...(await loadNamespace("packages/core/src/ant/plan-history.ts")),
            ...(await loadNamespace("packages/core/src/context/compaction-attempt-schema.ts")),
            ...(await loadNamespace("packages/core/src/context/ant-mail-context.ts")),
            ...(await loadNamespace("packages/core/src/context/task-context-schema.ts")),
            ...(await loadNamespace("packages/core/src/ant/compact-session.ts")),
          };
        if (value === undefined) return deny("unknown core alias " + specifier);
        return synthetic("finite-core:" + name, value);
      })();
      aliases.set(specifier, pending);
      return pending;
    }
    function link(specifier, parent) {
      if (parent.identifier.startsWith("locked-esm:")) {
        const row = sourceData.esm[parent.identifier.slice("locked-esm:".length)];
        assert.ok(Object.hasOwn(row.imports, specifier));
        return esmUnit(row.imports[specifier]);
      }
      if (Object.hasOwn(sourceData.esmPublic, specifier))
        return esmUnit(sourceData.esmPublic[specifier]);
      if (specifier.startsWith("@codant/core/")) return coreAlias(specifier);
      if (specifier === "node:path")
        return synthetic("pure-path", {
          ...path.posix,
          posix: path.posix,
          win32: path.win32,
          resolve: (...parts) => path.posix.resolve("/mcp-fixture", ...parts),
        });
      if (specifier === "node:net") return synthetic("pure-net", { BlockList, isIP });
      if (specifier === "node:url") return synthetic("pure-url", { domainToASCII, fileURLToPath });
      if (specifier === "node:module")
        return synthetic("denied-module", { createRequire: () => deny("native loading") });
      if (specifier === "node:child_process")
        return synthetic("denied-child", {
          spawn: () => deny("native spawn"),
          execFile: () => deny("native execFile"),
        });
      if (specifier === "node:timers/promises")
        return synthetic("finite-yield", {
          setTimeout: () => deny("native delay"),
          setImmediate: ports.guard(async (value, options = {}) => {
            options.signal?.throwIfAborted();
            await Promise.resolve();
            options.signal?.throwIfAborted();
            return value;
          }),
        });
      if (specifier === "node:os") return synthetic("pure-os", { homedir: () => "/mcp-fixture" });
      if (specifier === "node:fs/promises") {
        if (worker) return deny("filesystem in schema Worker");
        return synthetic("finite-files", {
          ...Object.fromEntries(
            ["mkdtemp", "opendir", "rmdir", "unlink", "readlink", "symlink", "link", "access"].map(
              (name) => [name, () => deny("unselected filesystem " + name)],
            ),
          ),
          ...ports.files.api,
        });
      }
      if (specifier === "node:fs") {
        if (worker) return deny("filesystem in schema Worker");
        const blocked = () => deny("synchronous business filesystem");
        blocked.native = blocked;
        return synthetic("finite-file-constants", {
          constants: ports.files.constants,
          ...Object.fromEntries(
            [
              "fstatSync",
              "lstatSync",
              "openSync",
              "readFileSync",
              "readSync",
              "realpathSync",
              "closeSync",
              "accessSync",
              "readlinkSync",
              "statSync",
              "realpath",
            ].map((name) => [name, blocked]),
          ),
        });
      }
      if (specifier === "node:crypto")
        return synthetic("crypto", { createHash, createHmac, randomBytes, randomUUID });
      if (specifier === "node:buffer") return synthetic("pure-buffer", { Buffer });
      if (specifier === "node:util")
        return synthetic("pure-util", { getSystemErrorMap, isDeepStrictEqual, promisify });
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
  await main.load("packages/core/src/bus/command-draft.ts");
  return Object.assign(ports, {
    manager,
    owner,
    connection,
    sourcePins,
    clone: main.clone,
    async load(relative) {
      return main.load(relative);
    },
    async retainCaptureFailure(proof) {
      const { authority, result, operation, cause, capture, bus } = proof;
      const audit = await main.load("packages/core/src/ant/mcp-audit.ts");
      assert.ok(audit.hasUnconfirmedMcpCapture(authority) && result.mcpAudit.response);
      assert.ok(capture && bus.actions.size === 1);
      assert.equal([...bus.actions.values()][0].outcome, "unknown");
      const record = { proof, original: operation, rejected: false };
      currentAllocation.captures ??= [];
      assert.ok(currentAllocation.captures.length < 4);
      currentAllocation.captures.push(record);
      record.observer = operation.then(
        (value) => {
          record.value = value;
        },
        (error) => {
          record.rejected = true;
          record.error = error;
        },
      );
      await record.observer;
      assert.ok(record.rejected && record.error === cause);
      assert.ok(audit.hasUnconfirmedMcpCapture(authority));
      if (proof.owned !== undefined) {
        const { owned, consumer, message } = proof;
        assert.ok(state.auditOwners.includes(owned));
        assert.equal(consumer.owner, owned);
        assert.ok(consumer.history.includes(message));
        assert.equal(audit.readMcpAudit(message), result.mcpAudit);
        assert.equal(consumer.observations.get(message).mcp.actionId, result.mcpAudit.actionId);
        assert.equal(owned.hasActiveWork, true);
        currentAllocation.retainedAuditOwners ??= new Set();
        currentAllocation.retainedAuditOwners.add(owned);
      }
    },
    async close() {
      await ports.settle();
      ports.assertIdle();
      ports.files.assertSettled();
      ports.host.assertSettled();
      assert.equal(ports.intervals.size, 0);
      currentAllocation.drains = [];
      for (const owned of state.owners) {
        owned.close();
        const original = owned.drain();
        currentAllocation.drains.push({ owned, original });
        await original;
      }
      for (const owned of state.auditOwners) {
        if (currentAllocation.retainedAuditOwners?.has(owned)) {
          assert.equal(owned.hasActiveWork, true);
          continue;
        }
        const original = owned.drain();
        currentAllocation.drains.push({ owned, original });
        const result = await original;
        if (Array.isArray(result)) assert.equal(result.length, 0);
      }
      ports.assertSettled();
      ports.files.assertSettled();
      ports.host.assertSettled();
      assert.equal(ports.intervals.size, 0);
      state.completed = true;
      state.retainedCaptureCount = currentAllocation.captures?.length ?? 0;
      state.closed = state.retainedCaptureCount === 0;
      for (const owned of currentAllocation.retainedAuditOwners ?? []) {
        assert.equal(owned.hasActiveWork, true);
        assert.equal(state.closed, false);
      }
    },
  });
}
export async function withMcpRuntimeFixture(run) {
  if (retainedFailure)
    throw new Error("Prior MCP S4 original failure retained; no new fixture", {
      cause: retainedFailure.cause,
    });
  let fixture;
  try {
    fixture = await createMcpRuntimeFixture();
    currentAllocation.fixture = fixture;
    await run(fixture);
    await fixture.close();
    if (fixture.state.retainedCaptureCount) retainedFaultFixtures.push(currentAllocation);
    currentAllocation = undefined;
  } catch (cause) {
    retainedFailure = { allocation: currentAllocation, fixture, cause };
    throw cause;
  }
}
