// DDD23 S3 NEW. Exact source pins are frozen after authors finish; ROOT alone evaluates.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { domainToASCII, fileURLToPath } from "node:url";
import { BlockList, isIP } from "node:net";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createSchemaPorts } from "./mcp-schema-ports.mjs";
import { runtimeVendorPins } from "./mcp-runtime-vendors.mjs";

const repo = new URL("../../../", import.meta.url);
const packageRequire = createRequire(new URL("packages/core/package.json", repo));
const compiler = packageRequire.resolve("typescript");
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
export const sourcePins = Object.freeze({
  "packages/core/src/context/estimate.ts":
    "02891dc41724b42c6ae8f9be82819859fc7cafd658a143a03b2f8b1bc5346113",
  "packages/core/src/context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "packages/core/src/context/project-doc-config.ts":
    "1d709650139fe387cacecdfd7551fc06f3a71bb339fe86b9b94acc569d159e47",
  "packages/core/src/context/user-file-history.ts":
    "bf991525510a9333cc5444885750095822008cae4ff44dc3fd00467a666fd3e7",
  "packages/core/src/context/user-file-projection.ts":
    "4a81ec11bc2cf35a3a8cf4a10e6e3936e3c5ee4ab0b4d0e21773b8a56f5e15ed",
  "packages/core/src/mcp/background.ts":
    "740bc55b19ac83aa95c8a25d41f3cd6ddf98e3e470ed2fde1bf7e249db3a5872",
  "packages/core/src/mcp/catalog.ts":
    "73c1fc880e8ba47485ccf9ee01cfea6169a236b8f634bea236ac1d1bceae11aa",
  "packages/core/src/mcp/client.ts":
    "2ff1645951c899d74db0683cb22543f974671480afc81bed401f12ab937a337e",
  "packages/core/src/mcp/credentials.ts":
    "624fe9a3baae31e82ecff770d4f615a2b7f3ce47313ca6838397c18541899e68",
  "packages/core/src/mcp/http-headers.ts":
    "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "packages/core/src/mcp/manager-catalog.ts":
    "07947085ad4e02bb84fa13b78007dca930fc94814e03e5e95cf5888d942ac2b1",
  "packages/core/src/mcp/manager-connections.ts":
    "67364cbc7500e90105d516d7ee85be100d7d6903dad81157965099d3bc1c0d50",
  "packages/core/src/mcp/manager-inspection.ts":
    "34bf7aeb7f18c90b49bca3e243f181f101eb42c3c5f14682016c47aa3ee80b32",
  "packages/core/src/mcp/manager-management.ts":
    "0b693badf354d25430f558a7ddbf3b8be9355806eff6786d463fa24927f00e4f",
  "packages/core/src/mcp/manager-state.ts":
    "d27d001597a53ae1f625537f2abb043e33bdaedb5796c1ae22bc6d316a5619fe",
  "packages/core/src/mcp/manager.ts":
    "c09ee99253f52f8a7fef0215bc5003fb44912f0e441c818f59adcbdb817ff77c",
  "packages/core/src/mcp/negotiation.ts":
    "5df67b1bec485c123844444595f2560e39ef4c3fd447a6ce4bb1db06b4a2c132",
  "packages/core/src/mcp/notification.ts":
    "32ac0714a6f5c7224d602acee00c27a7445df56c331500c08f4288b3ae6552c8",
  "packages/core/src/mcp/protocol.ts":
    "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "packages/core/src/mcp/redaction.ts":
    "bccfe7ce42e604ce52bdf12d66900c2c16f023cf25dee867d83136b64eb45a88",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/core/src/mcp/result-view.ts":
    "25386bc1e793782331daa06243549140fe376cd3768fa7273bc3e59675a94db8",
  "packages/core/src/mcp/schema-boundary.ts":
    "34a57974a5633f029e89ab62d6200fedc39e36f9bf30139c23bee8e11c86e409",
  "packages/core/src/mcp/schema-engine.ts":
    "ef3d3959bd7d178cbfbcd839dc3142c09d730df7730633f40a48f477a16c5f11",
  "packages/core/src/mcp/schema-owner.ts":
    "8fa58494964da62378e2fafcc050b5fc4508fd4d7394a75e3f3e56a84bb82c77",
  "packages/core/src/mcp/schema-worker.ts":
    "bcd3ac5444264853f1a6d3e7cb46c3bf2d43561ef382a8e66ce1b2b50cceac3c",
  "packages/core/src/mcp/user-config.ts":
    "8362bbb71a3359245fd8f900552dbc47e147e27370f5d291b7892e6d694e475c",
  "packages/core/src/model/budget-facts.ts":
    "962f279939eba6af36fe342a9a016245925d51a04f67506145c672c6cfb6945e",
  "packages/core/src/model/budget-projection.ts":
    "7d5e40a9e25f66abd3b16e741ac3a20b63662e530263094caeb41d580f2510a9",
  "packages/core/src/model/budget-usage.ts":
    "17f9dc96333183d3fe0d752be620f3fc16a69b478de46f9d087fd59c1c86e5fa",
  "packages/core/src/model/capacity-config.ts":
    "c9dc0692b0470aba0dee1f17b74f6da8601691b8f8c6bf3692780da8f9cd1e04",
  "packages/core/src/model/config.ts":
    "58b0e7a95a2d2281c308362d7d9e4a7a7d9607eb63e416ea50763b6c91508f51",
  "packages/core/src/model/hunt-check-config.ts":
    "888d6e15403abd7918ef9f78099da77f9013208cc5fa05add49e9cfdfab06abe",
  "packages/core/src/model/model-endpoint.ts":
    "368446cfd00796207a3ea19fee0efe01b65103ce715c24bd3b7c6ed84bcceeaf",
  "packages/core/src/model/token-budget.ts":
    "904766af9ee4b2c8d5f1ec8989c4b8cbcfbb89741e05c04585f25e957b8501c3",
  "packages/core/src/model/types.ts":
    "e64076ee26966fe7b3d76ae52b04e441c4d20130370844412f4356fa2a3cfc6d",
  "packages/core/src/native-koffi.ts":
    "31f537786a852feb1a8d08575228e3e423838e14c706c55b190edd4a3e962b2d",
  "packages/core/src/platform.ts":
    "56eb37eba908b376a3d27e83f90a26d22d211485e791c49f3d40c8f6728103b3",
  "packages/core/src/runtime-privacy-win32.ts":
    "adaf1deaf66edf07978d79ca268af455001735f03ad46a3254e693877b1ca507",
  "packages/core/src/sandbox/git-metadata-policy.ts":
    "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "packages/core/src/sandbox/linux-network-artifact.ts":
    "e76864718bc16ba13ba9c8013ed67cb48cbf2f1c5b0956b6e1002e0019bfd3c3",
  "packages/core/src/sandbox/linux-network-source.ts":
    "417cbac812b0d4e56aeeaf3d99217dfe01f57f323599ebe58e5f7f102b9ee4ee",
  "packages/core/src/sandbox/network-policy.ts":
    "ddbe687b417fc2e96fb8078f87f2712b4594f67ad74fee4efe6cccfcfb00473a",
  "packages/core/src/sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
  "packages/core/src/sandbox/win32-abi.ts":
    "8dd2c97fc0f7b3dfa3d8aa5ecc1164372ab07b892457a95558e7312b65d02097",
  "packages/core/src/sandbox/win32-ffi.ts":
    "def1c9c4908aea0175793c912ec2dbef8703af08a495fd075b31ee82accf205a",
  "packages/core/src/sandbox/windows-checker-input.ts":
    "5d6bccab7ac78b0734365aa6ac3c36359ec6c05d7474337683dda9a3d86bae80",
  "packages/core/src/sandbox/windows-native-artifact.ts":
    "5d575bbd5bad72a4334b29dc65793a10e62537cad4b19aa94605b943467eae68",
  "packages/core/src/sandbox/windows-native-source.ts":
    "408571f0693c1bd2ffa5bdd35753d6e89c0e44bc445e77703918e578328f8047",
  "packages/core/src/sandbox/windows-private-directory.ts":
    "1f426e0520174644b07cad8dea18f64ecc9310761d068910d43713ec4275a408",
  "packages/core/src/search/kimi-input.ts":
    "030511b5b281c741705990c75d972c8b6847520d65c36d3baa09c47abb969ba3",
});
// Fixed current lock-package closure; the removed historical manifest is not reconstructed.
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
const retainedFaultFixtures = [];
function readPinned(file, pin, maximum) {
  const info = lstatSync(file);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
  const raw = readFileSync(file);
  assert.equal(raw.length, info.size);
  assert.equal(hash(raw), pin, String(file));
  return raw.toString("utf8");
}

export async function createSchemaFixture() {
  const ports = createSchemaPorts(),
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
  assert.ok(Object.keys(sourcePins).length > 0 && Object.keys(sourcePins).length === 51);
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const sources = new Map(),
    originalWrites = new Map();
  currentAllocation.sources = sources;
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      originalWrites.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("compiler " + name);
    }
    for (const [relative, pin] of Object.entries(sourcePins)) {
      assert.match(relative, /^packages\/core\/src\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.ts$/);
      const url = new URL(relative, repo),
        raw = readPinned(url, pin, 128 * 1024);
      const output = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
        relative,
      );
      sources.set(url.href, output.outputText);
    }
  } finally {
    for (const [name, value] of originalWrites) ts.sys[name] = value;
  }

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
        setInterval: () => deny("interval"),
        fetch: () => deny("native fetch"),
        process: {
          env: Object.freeze({}),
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
      cjsCache = new Map();
    currentAllocation.runtimes.push({ context, modules, cjsCache });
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
      const code = sources.get(url);
      if (code === undefined) return deny("unreviewed source " + url);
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
    function link(specifier, parent) {
      if (specifier === "node:path")
        return synthetic("pure-path", { ...path.posix, win32: path.win32 });
      if (specifier === "node:os") return synthetic("pure-os", { homedir: () => "/mcp-fixture" });
      if (specifier === "node:net") return synthetic("pure-net", { BlockList, isIP });
      if (specifier === "node:url") return synthetic("pure-url", { domainToASCII, fileURLToPath });
      if (specifier === "node:module")
        return synthetic("denied-module", {
          createRequire: () => deny("business createRequire/FFI"),
        });
      if (specifier === "node:child_process")
        return synthetic("denied-child", { spawn: () => deny("business spawn") });
      if (specifier === "node:fs" || specifier === "node:fs/promises")
        return synthetic(
          specifier,
          Object.fromEntries(
            [
              "open",
              "readFile",
              "mkdir",
              "fstatSync",
              "lstatSync",
              "openSync",
              "readFileSync",
              "readSync",
              "realpathSync",
              "closeSync",
            ]
              .map((name) => [name, () => deny("business filesystem " + name)])
              .concat([["constants", Object.freeze({})]]),
          ),
        );
      if (specifier === "zod") return synthetic("zod", requireVendor("zod/index.cjs"));
      if (specifier === "smol-toml")
        return synthetic("smol-toml", requireVendor("smol-toml/dist/index.cjs"));
      if (specifier === "node:crypto") return synthetic("crypto", { createHash, randomUUID });
      if (specifier === "node:worker_threads")
        return synthetic(
          "worker-threads",
          worker
            ? { parentPort: workerRow.parent, workerData: clone({ epoch: workerRow.epoch }, 4096) }
            : { Worker: ports.Worker },
        );
      if (specifier === "ajv") return synthetic("ajv", requireVendor("ajv/dist/ajv.js"));
      if (specifier === "ajv/dist/2019.js")
        return synthetic("ajv2019", requireVendor("ajv/dist/2019.js"));
      if (specifier === "ajv/dist/2020.js")
        return synthetic("ajv2020", requireVendor("ajv/dist/2020.js"));
      if (!specifier.startsWith(".")) return deny("unknown native or external import " + specifier);
      const url = new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts");
      if (url === new URL("packages/core/src/mcp/transport.ts", repo).href)
        return synthetic("finite-transport", {
          HttpTransport: ports.HttpTransport,
          StdioTransport: ports.StdioTransport,
          sanitizeToolName: () => deny("retired sanitize naming"),
        });
      return unitFor(url);
    }
    return {
      clone,
      async load(relative) {
        assert.ok(Object.hasOwn(sourcePins, relative));
        const unit = unitFor(new URL(relative, repo).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
        return unit.namespace;
      },
    };
  }
  const main = createRuntime();
  state.mainClone = main.clone;
  const headers = await main.load("packages/core/src/mcp/http-headers.ts");
  state.HeaderClass = headers.McpHttpHeaders;
  state.startWorker = async (row) => {
    row.parent = new EventEmitter();
    row.parent.postMessage = ports.guard((value) => {
      assert.ok(row.replies.length < 1024);
      row.replies.push(ports.bounded(value, 5 * 1024 * 1024));
      row.message(value);
    });
    row.runtime = createRuntime(row);
    await row.runtime.load("packages/core/src/mcp/schema-worker.ts");
  };
  const manager = await main.load("packages/core/src/mcp/manager.ts");
  const owner = await main.load("packages/core/src/mcp/schema-owner.ts");
  const connection = await main.load("packages/core/src/mcp/client.ts");
  const expectedDrains = new Map();
  return Object.assign(ports, {
    manager,
    owner,
    connection,
    sourcePins,
    async engine() {
      const row = { epoch: 777, parent: new EventEmitter() };
      const runtime = createRuntime(row);
      const namespace = await runtime.load("packages/core/src/mcp/schema-engine.ts");
      const engine = new namespace.McpSchemaEngine();
      return Object.freeze({
        execute(task) {
          const received = runtime.clone(task),
            before = JSON.stringify(received);
          const reply = engine.execute(received);
          assert.equal(
            JSON.stringify(received),
            before,
            "Actual engine must not mutate its received task",
          );
          return reply;
        },
      });
    },
    async load(relative) {
      return main.load(relative);
    },
    async expectDrainFailure(owned, predicate, proof) {
      assert.ok(state.owners.includes(owned) && !expectedDrains.has(owned));
      const originalCause = owned.state?.cause;
      owned.close();
      const original = owned.drain(),
        record = { original, proof, originalCause, rejected: false };
      currentAllocation.faults ??= [];
      currentAllocation.faults.push(record);
      record.observer = original.then(
        (value) => {
          record.value = value;
        },
        (error) => {
          record.rejected = true;
          record.error = error;
        },
      );
      await record.observer;
      assert.ok(
        record.rejected && predicate(record.error),
        "Expected first original drain rejection",
      );
      const includes = (value, target) =>
        value === target ||
        (value instanceof AggregateError &&
          value.errors.some((error) => includes(error, target))) ||
        (value instanceof Error && value.cause !== undefined && includes(value.cause, target));
      if (proof.kind === "worker") {
        const row = proof.row;
        assert.ok(state.workers.includes(row) && row.expectedUnconfirmed);
        assert.equal(owned.state.status, "close_failed");
        assert.equal(owned.state.epoch, row.epoch);
        assert.equal(owned.state.cause, originalCause);
        assert.ok(originalCause instanceof Error && includes(record.error, originalCause));
        assert.equal(row.terminateCalls, 1);
        assert.equal(row.terminateConfirmed, false);
        if (row.plan.terminateError) {
          assert.equal(row.exitConfirmed, false);
          assert.ok(includes(record.error, row.plan.terminateError));
        } else assert.ok(row.plan.holdTerminate && row.exitConfirmed);
        record.row = row;
      } else {
        assert.equal(proof.kind, "retirement");
        const row = proof.row;
        assert.ok(state.transports.includes(row) && row.plan.closeGate.settled);
        assert.equal(row.closeCalls, 1);
        assert.equal(row.drainCalls, 1);
        assert.equal(row.pending.size, 0);
        assert.equal(record.error.message, "MCP original resources close unconfirmed");
        const runtime = record.error.errors.find(
          (error) =>
            error instanceof AggregateError &&
            error.message === "MCP Manager original resources failed to drain",
        );
        assert.ok(
          runtime &&
            runtime.errors.some(
              (error) =>
                error instanceof Error &&
                error.message === "MCP close_failed: original owner did not confirm within 2s",
            ),
        );
        record.runtime = runtime;
        record.row = row;
      }
      expectedDrains.set(owned, record);
    },
    async close() {
      await ports.settle();
      ports.assertIdle();
      for (const row of state.workers.filter((row) => row.expectedUnconfirmed))
        assert.ok(
          [...expectedDrains.values()].some((record) => record.row === row),
          "Exact original worker proof required",
        );
      for (const owned of state.owners) {
        if (expectedDrains.has(owned)) continue;
        owned.close();
        const original = owned.drain();
        currentAllocation.drains ??= [];
        currentAllocation.drains.push({ owned, original });
        await original;
      }
      ports.assertSettled();
      state.completed = true;
      state.retainedFaultCount = expectedDrains.size;
      state.closed = expectedDrains.size === 0;
    },
  });
}
export async function withSchemaFixture(run) {
  if (retainedFailure)
    throw new Error("Prior MCP S3 original failure retained; fixture not allocated", {
      cause: retainedFailure.cause,
    });
  let fixture;
  try {
    fixture = await createSchemaFixture();
    currentAllocation.fixture = fixture;
    await run(fixture);
    await fixture.close();
    if (fixture.state.retainedFaultCount) retainedFaultFixtures.push(currentAllocation);
    currentAllocation = undefined;
  } catch (cause) {
    retainedFailure = { allocation: currentAllocation, fixture, cause };
    throw cause;
  }
}
