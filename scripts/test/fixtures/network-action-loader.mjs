// S4 C2 exact actual action closure; ROOT alone may evaluate this source.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler } from "./mcp-fixture-source.mjs";
import { runtimeVendorPins, runtimeVendorRoots } from "./mcp-runtime-vendors.mjs";
import { createNetworkActionPorts } from "./network-action-ports.mjs";
import {
  networkActionSourcePins,
  networkActionFixturePins,
  networkActionStaticPins,
  networkActionVendorTablePin,
} from "./network-action-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function initialize(ports) {
  const { deny } = ports;
  const read = (file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/u);
    const info = lstatSync(file),
      raw = readFileSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    assert.equal(raw.length, info.size);
    assert.equal(hash(raw), pin, String(file));
    return new TextDecoder("utf8", { fatal: true }).decode(raw);
  };
  for (const [relative, pin] of Object.entries(networkActionFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-action-current\.test\.mjs|fixtures\/(?:mcp-fixture-source|network-(?:action-(?:loader|ports)|transport-ports|policy-ports))\.mjs)$/u,
    );
    read(new URL(relative, repo), pin, 128 * 1024);
  }
  read(
    new URL("scripts/test/fixtures/mcp-runtime-vendors.mjs", repo),
    networkActionVendorTablePin,
    64 * 1024,
  );
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  read(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const rawSources = new Map();
  const { compileSource } = createPinnedSourceCompiler({
    repo,
    sourcePins: networkActionSourcePins,
    sourcePathPattern: /^packages\/core\/src\/[a-z0-9/-]+\.ts$/u,
    ts,
    deny,
  });
  for (const [relative, pin] of Object.entries(networkActionStaticPins)) {
    assert.match(relative, /^packages\/(?:api\/src|core\/src\/ant)\/[a-z-]+\.ts$/u);
    rawSources.set(relative, read(new URL(relative, repo), pin, 256 * 1024));
  }
  const vendorSources = new Map();
  assert.equal(Object.keys(runtimeVendorPins).length, 96);
  for (const [id, [size, pin]] of Object.entries(runtimeVendorPins)) {
    assert.match(id, /^(?:zod|smol-toml)\/[a-zA-Z0-9_./-]+\.cjs$/u);
    assert.equal(id.split("/").includes(".."), false);
    const root = id.startsWith("zod/") ? "zod" : "smol-toml";
    const raw = read(runtimeVendorRoots[root] + id.slice(root.length + 1), pin, 128 * 1024);
    assert.equal(Buffer.byteLength(raw), size);
    vendorSources.set(id, raw);
  }
  const context = createContext(ports.globals, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map(),
    cjs = new Map();
  const synthetic = (id, exports) => {
    if (modules.has(id)) return modules.get(id);
    const names = [...new Set(["default", ...Object.keys(exports)])];
    const unit = new SyntheticModule(
      names,
      function () {
        this.setExport("default", exports);
        for (const name of names) if (name !== "default") this.setExport(name, exports[name]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  };
  const requireVendor = (id) => {
    if (cjs.has(id)) return cjs.get(id).exports;
    const raw = vendorSources.get(id);
    if (raw === undefined) return deny("unknown action vendor " + id);
    const unit = { exports: {} };
    cjs.set(id, unit);
    const require = (specifier) => {
      if (!specifier.startsWith(".")) return deny("action vendor native import " + specifier);
      return requireVendor(
        path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier)),
      );
    };
    new Script("(function(exports,require,module,__filename,__dirname){\n" + raw + "\n})", {
      filename: "locked:" + id,
      importModuleDynamically: () => deny("action vendor dynamic import"),
    }).runInContext(context, { timeout: 1000 })(
      unit.exports,
      require,
      unit,
      id,
      path.posix.dirname(id),
    );
    return unit.exports;
  };
  const sourceUnit = (url) => {
    if (modules.has(url)) return modules.get(url);
    const raw = compileSource(url);
    const unit = new SourceTextModule(raw, {
      context,
      identifier: url,
      initializeImportMeta(meta) {
        meta.url = url;
      },
      importModuleDynamically: () => deny("action dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (specifier === "zod") return synthetic("locked:zod", requireVendor("zod/index.cjs"));
    if (!specifier.startsWith(".")) return deny("unknown action import " + specifier);
    const url = new URL(specifier, parent.identifier).href.replace(/\.js$/u, ".ts");
    const relative = url.slice(repo.href.length);
    if (url.startsWith(repo.href) && Object.hasOwn(ports.peripheral, relative)) {
      compileSource(url);
      return synthetic("finite:" + relative, ports.peripheral[relative]);
    }
    return sourceUnit(url);
  };
  const load = async (relative) => {
    assert.ok(Object.hasOwn(networkActionSourcePins, relative));
    const unit = sourceUnit(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return {
    ports,
    load,
    raw(relative) {
      assert.ok(rawSources.has(relative));
      return rawSources.get(relative);
    },
  };
}
export async function withNetworkActionSource(run) {
  const ports = createNetworkActionPorts();
  let primary;
  try {
    await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S4 action failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary)
        throw new AggregateError(
          [primary, error],
          "S4 action body and memory failure: " +
            [primary, error]
              .map((cause) =>
                typeof cause?.message === "string"
                  ? cause.message.slice(0, 512)
                  : "Non-message failure",
              )
              .join(" | "),
          { cause: primary },
        );
      throw error;
    }
  }
  if (primary) throw primary;
}
