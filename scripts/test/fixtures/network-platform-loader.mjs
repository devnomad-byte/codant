// ROOT-only source evaluation: locked actual platform/producer graph, bounded IO ports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler } from "./mcp-fixture-source.mjs";
import { createNetworkPlatformPorts } from "./network-platform-ports.mjs";
import {
  networkPlatformSourcePins,
  networkPlatformFixturePins,
  networkPlatformNativePins,
} from "./network-platform-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function initialize(ports) {
  const { deny } = ports;
  assert.equal(
    Object.keys(networkPlatformNativePins).length,
    14,
    "S3 native source admission not frozen",
  );
  const readPinned = (relative, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const file = new URL(relative, repo),
      info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(hash(bytes), pin, relative);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  for (const [relative, pin] of Object.entries(networkPlatformFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-platform-current\.test\.mjs|fixtures\/(?:mcp-fixture-source|network-(?:platform-(?:fs|ports|loader)|transport-ports|policy-ports))\.mjs)$/u,
    );
    readPinned(relative, pin, 128 * 1024);
  }
  const native = new Map();
  for (const [name, pin] of Object.entries(networkPlatformNativePins)) {
    assert.match(
      name,
      /^(?:src\/(?:main|control|exec|inner|metadata|relay|seccomp|supervisor)\.rs|Cargo\.(?:toml|lock)|rust-toolchain\.toml|source-provenance\.json|LICENSE|NOTICE)$/u,
    );
    native.set(name, readPinned("packages/core/native/linux-network/" + name, pin, 65536));
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  const compilerInfo = lstatSync(compiler),
    compilerBytes = readFileSync(compiler);
  assert.ok(
    compilerInfo.isFile() &&
      !compilerInfo.isSymbolicLink() &&
      compilerInfo.size <= 10 * 1024 * 1024,
  );
  assert.equal(hash(compilerBytes), compilerPin);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const { compileSource } = createPinnedSourceCompiler({
    repo,
    sourcePins: networkPlatformSourcePins,
    sourcePathPattern: /^packages\/core\/src\/(?:sandbox\/[a-z-]+|ant\/hunt-check-execution)\.ts$/u,
    ts,
    deny,
  });
  const context = createContext(ports.globals, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map();
  const synthetic = (id, values) => {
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
  };
  const sourceUnit = (url) => {
    if (modules.has(url)) return modules.get(url);
    const code = compileSource(url),
      relative = url.slice(repo.href.length);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      initializeImportMeta: (meta) => {
        meta.url = ports.metaUrl(relative);
      },
      importModuleDynamically: () => deny("S3 dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (!specifier.startsWith(".")) return deny("unknown S3 import " + specifier);
    const url = new URL(specifier, parent.identifier).href.replace(/\.js$/u, ".ts");
    const relative = url.slice(repo.href.length);
    if (url.startsWith(repo.href) && Object.hasOwn(ports.peripheral, relative)) {
      compileSource(url);
      return synthetic("finite:" + relative, ports.peripheral[relative]);
    }
    return sourceUnit(url);
  };
  const load = async (relative) => {
    assert.ok(Object.hasOwn(networkPlatformSourcePins, relative));
    const unit = sourceUnit(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return { ports, load, native };
}
export async function withNetworkPlatformSource(run, options) {
  const ports = createNetworkPlatformPorts(options);
  let primary, result;
  try {
    result = await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S3 failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary) {
        const messages = [primary, error].map((cause) => {
          const message =
            typeof cause === "object" && cause !== null && typeof cause.message === "string"
              ? cause.message
              : "Non-message failure";
          return message.slice(0, 512);
        });
        throw new AggregateError(
          [primary, error],
          "S3 body and original-memory-resource failure: " + messages.join(" | "),
          { cause: primary },
        );
      }
      throw error;
    }
  }
  if (primary) throw primary;
  return result;
}
