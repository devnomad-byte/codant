// ROOT alone evaluates this small actual S1 graph; unrelated capabilities always deny.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler } from "./mcp-fixture-source.mjs";
import { runtimeVendorPins, runtimeVendorRoots } from "./mcp-runtime-vendors.mjs";
import { createNetworkPolicyPorts } from "./network-policy-ports.mjs";
import {
  networkPolicySourcePins,
  networkPolicyFixturePins,
  networkPolicyVendorTablePin,
} from "./network-policy-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function policyFixturePorts() {
  const ports = createNetworkPolicyPorts();
  const { state, deny } = ports;
  state.platform = [];
  const blocked = (label) => () => deny(label);
  const blockedConstructor = (label) =>
    function DeniedConstructor() {
      deny(label);
    };
  const baseFs = ports.native["node:fs"];
  const fs = { ...baseFs };
  fs.readFileSync = (file, encoding) => {
    const captured = baseFs.readFileSync(file, encoding);
    return file === "/proc/version" ? "Linux version 6.12-fixture" : captured;
  };
  fs.lstatSync = (file) => {
    assert.equal(state.closed, false);
    if (file !== "/run" && file !== "/run/WSL") return deny("unmapped lstat");
    state.fs.push(file);
    if (file === "/run/WSL")
      throw Object.assign(new Error("Absent WSL directory"), { code: "ENOENT" });
    return { isDirectory: () => true, isSymbolicLink: () => false, uid: 0, mode: 0o755 };
  };
  fs.realpathSync = Object.assign(blocked("realpathSync"), {
    native(file) {
      assert.equal(state.closed, false);
      if (file !== "/run") return deny("unmapped canonical path");
      state.fs.push(file);
      return file;
    },
  });
  const peripheral = {
    "packages/core/src/sandbox/sandbox-execution.ts": {
      runSandboxExecution: blocked("physical sandbox execution"),
    },
    "packages/core/src/sandbox/linux-native-launch.ts": {
      inspectBwrapPath(bwrap, workspace, executionPaths) {
        assert.equal(bwrap, "/network-policy/bwrap");
        assert.equal(workspace, "/network-policy/workspace");
        assert.deepEqual(Array.from(executionPaths), [workspace]);
        state.platform.push("bwrap-installation-fact");
        return bwrap;
      },
    },
    "packages/core/src/sandbox/macos-tree-launch.ts": {
      hasMacosTreeInstallation() {
        state.platform.push("optional-macos-tree-absent");
        return false;
      },
    },
    "packages/core/src/sandbox/metadata-layout.ts": {
      SandboxMetadataLayout: blockedConstructor("layout construction"),
    },
    "packages/core/src/sandbox/linux-read-scope.ts": {
      LinuxReadScope: blockedConstructor("Linux read scope"),
    },
    "packages/core/src/sandbox/macos-read-scope.ts": {
      MacosReadScope: blockedConstructor("macOS read scope"),
    },
    "packages/core/src/sandbox/windows-git-read-scope.ts": {
      WindowsGitReadScope: blockedConstructor("Windows read scope"),
    },
  };
  return {
    ...ports,
    peripheral,
    native: {
      ...ports.native,
      "node:fs": fs,
      "node:fs/promises": {
        ...ports.native["node:fs/promises"],
        lstat: blocked("fs.promises.lstat"),
        mkdir: blocked("fs.promises.mkdir"),
      },
      "node:module": { createRequire: blocked("native loading") },
    },
  };
}

async function initialize(ports) {
  const { deny } = ports;
  const readPinned = (file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(hash(bytes), pin, String(file));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  for (const [relative, pin] of Object.entries(networkPolicyFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-policy-current\.test\.mjs|fixtures\/(?:network-policy-(?:loader|ports)|mcp-fixture-source)\.mjs)$/,
    );
    readPinned(new URL(relative, repo), pin, 128 * 1024);
  }
  readPinned(
    new URL("scripts/test/fixtures/mcp-runtime-vendors.mjs", repo),
    networkPolicyVendorTablePin,
    64 * 1024,
  );
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  readPinned(compiler, compilerPin, 10 * 1024 * 1024);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const { compileSource } = createPinnedSourceCompiler({
    repo,
    sourcePins: networkPolicySourcePins,
    sourcePathPattern: /^packages\/core\/src\/[a-z0-9/-]+\.ts$/,
    ts,
    deny,
  });
  const vendors = new Map();
  assert.equal(Object.keys(runtimeVendorPins).length, 96);
  for (const [id, [bytes, pin]] of Object.entries(runtimeVendorPins)) {
    assert.match(id, /^(?:zod|smol-toml)\/[a-zA-Z0-9_./-]+\.cjs$/);
    assert.equal(id.split("/").includes(".."), false);
    const root = id.startsWith("zod/") ? "zod" : "smol-toml";
    const file = runtimeVendorRoots[root] + id.slice(root.length + 1);
    const raw = readPinned(file, pin, 128 * 1024);
    assert.equal(Buffer.byteLength(raw), bytes);
    vendors.set(id, raw);
  }
  const context = createContext(ports.globals, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map(),
    cjs = new Map();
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
  const requireVendor = (id) => {
    if (cjs.has(id)) return cjs.get(id).exports;
    const code = vendors.get(id);
    if (code === undefined) return deny("unreviewed vendor " + id);
    const unit = { exports: {} };
    cjs.set(id, unit);
    const require = (specifier) => {
      if (!specifier.startsWith(".")) return deny("vendor native import " + specifier);
      return requireVendor(
        path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier)),
      );
    };
    new Script("(function(exports,require,module,__filename,__dirname){\n" + code + "\n})", {
      filename: "locked:" + id,
      importModuleDynamically: () => deny("vendor dynamic import"),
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
    const code = compileSource(url);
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
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (specifier === "zod") return synthetic("locked:zod", requireVendor("zod/index.cjs"));
    if (specifier === "smol-toml")
      return synthetic("locked:smol-toml", requireVendor("smol-toml/dist/index.cjs"));
    if (!specifier.startsWith(".")) return deny("unknown import " + specifier);
    const url = new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href;
    const relative = url.slice(repo.href.length);
    if (url.startsWith(repo.href) && Object.hasOwn(ports.peripheral, relative)) {
      compileSource(url);
      return synthetic("finite:" + relative, ports.peripheral[relative]);
    }
    return sourceUnit(url);
  };
  const load = async (relative) => {
    assert.ok(Object.hasOwn(networkPolicySourcePins, relative));
    const unit = sourceUnit(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return { ports, load };
}

export async function withNetworkPolicySource(run) {
  const ports = policyFixturePorts();
  let primary, result;
  try {
    result = await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S1 failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary)
        throw new AggregateError([primary, error], "S1 body and finite-port failure", {
          cause: primary,
        });
      throw error;
    }
  }
  if (primary) throw primary;
  return result;
}
