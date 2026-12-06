// Closed production source and the workspace's pinned, noninteractive Ink renderer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { runtimeVendorPins, runtimeVendorRoots } from "./mcp-runtime-vendors.mjs";
import { createNetworkStatusPorts } from "./network-status-ports.mjs";
import {
  networkStatusSourcePins,
  networkStatusFixturePins,
  networkStatusStaticPins,
  networkStatusVendorTablePin,
} from "./network-status-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
async function initialize(ports) {
  const { state, deny } = ports;
  assert.equal(Object.keys(networkStatusFixturePins).length, 5, "S4 status fixtures not frozen");
  assert.equal(
    Object.keys(networkStatusStaticPins).length,
    6,
    "S4 status three-client wiring not frozen",
  );
  const read = (file, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/u);
    const info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const raw = readFileSync(file);
    assert.equal(raw.length, info.size);
    assert.equal(hash(raw), pin, String(file));
    return new TextDecoder("utf8", { fatal: true }).decode(raw);
  };
  for (const [relative, pin] of Object.entries(networkStatusFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-status-current\.test\.mjs|fixtures\/network-(?:status-(?:loader|ports)|transport-ports|policy-ports)\.mjs)$/u,
    );
    read(new URL(relative, repo), pin, 128 * 1024);
  }
  read(
    new URL("scripts/test/fixtures/mcp-runtime-vendors.mjs", repo),
    networkStatusVendorTablePin,
    64 * 1024,
  );
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  read(
    compiler,
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
    10 * 1024 * 1024,
  );
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const sources = new Map(),
    rawSources = new Map(),
    writes = new Map();
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      writes.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("status compiler " + name);
    }
    for (const [relative, pin] of Object.entries(networkStatusSourcePins)) {
      assert.match(
        relative,
        /^packages\/(?:core\/src\/(?:sandbox|ant)|api\/src|cli\/src(?:\/tui)?)\/[a-z-]+\.tsx?$/u,
      );
      const file = new URL(relative, repo),
        raw = read(file, pin, 256 * 1024);
      const output = ts.transpileModule(raw, {
        fileName: fileURLToPath(file),
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      assert.equal(
        output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
        relative,
      );
      sources.set(file.href, output.outputText);
      rawSources.set(relative, raw);
    }
  } finally {
    for (const [name, original] of writes) ts.sys[name] = original;
  }
  for (const [relative, pin] of Object.entries(networkStatusStaticPins)) {
    assert.match(relative, /^packages\/(?:api|sdk|ui|cli)\/src\/(?:tui\/)?[a-zA-Z-]+\.tsx?$/u);
    rawSources.set(relative, read(new URL(relative, repo), pin, 256 * 1024));
  }
  const vendors = new Map();
  assert.equal(Object.keys(runtimeVendorPins).length, 96);
  for (const [id, [size, pin]] of Object.entries(runtimeVendorPins)) {
    assert.match(id, /^(?:zod|smol-toml)\/[a-zA-Z0-9_./-]+\.cjs$/u);
    assert.equal(id.split("/").includes(".."), false);
    const root = id.startsWith("zod/") ? "zod" : "smol-toml";
    const raw = read(runtimeVendorRoots[root] + id.slice(root.length + 1), pin, 128 * 1024);
    assert.equal(Buffer.byteLength(raw), size);
    vendors.set("locked:" + id, raw);
  }
  // Resolve the normal CLI dependencies, then import only Ink's string renderer and its
  // text/box components. The interactive entry and its terminal/stdin hooks are unused.
  const cliRequire = createRequire(new URL("packages/cli/package.json", repo));
  const inkEntry = pathToFileURL(cliRequire.resolve("ink"));
  const inkManifest = JSON.parse(readFileSync(new URL("../package.json", inkEntry), "utf8"));
  assert.equal(inkManifest.version, "7.1.1");
  const rendererRequire = createRequire(inkEntry);
  assert.notEqual(process.env.DEV, "true", "Ink DevTools must be disabled for this fixture");
  read(
    new URL("reconciler.js", inkEntry),
    "8564ed65454e346f9b80a4de06cc01d719090bc6719787587b0cbbd01acc7868",
    128 * 1024,
  );
  read(
    new URL(
      "../binaries/yoga-wasm-base64-esm.js",
      pathToFileURL(rendererRequire.resolve("yoga-layout")),
    ),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
    256 * 1024,
  );
  const reactFile = cliRequire.resolve("react");
  assert.equal(rendererRequire.resolve("react"), reactFile);
  const React = cliRequire(reactFile);
  assert.equal(React.version, "19.3.0");
  const widthFile = cliRequire.resolve("string-width");
  const widthManifest = JSON.parse(
    readFileSync(path.join(path.dirname(widthFile), "package.json"), "utf8"),
  );
  assert.equal(widthManifest.version, "8.2.2");
  const { default: renderToString } = await import(new URL("render-to-string.js", inkEntry).href);
  const { default: Box } = await import(new URL("components/Box.js", inkEntry).href);
  const { default: Text } = await import(new URL("components/Text.js", inkEntry).href);
  const { default: stringWidth } = await import(pathToFileURL(widthFile).href);
  const jsx = cliRequire("react/jsx-runtime");
  const renderer = Object.freeze({
    react: { useCallback: React.useCallback, useRef: React.useRef },
    "react/jsx-runtime": { jsx: jsx.jsx, jsxs: jsx.jsxs, Fragment: jsx.Fragment },
    ink: { Box, Text },
  });
  const context = createContext(ports.globals, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map(),
    cjs = new Map();
  const synthetic = (id, values) => {
    if (modules.has(id)) return modules.get(id);
    const names = [...new Set(["default", ...Object.keys(values)])];
    const unit = new SyntheticModule(
      names,
      function () {
        this.setExport("default", Object.hasOwn(values, "default") ? values.default : values);
        for (const name of names) if (name !== "default") this.setExport(name, values[name]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  };
  const requireCjs = (id) => {
    if (cjs.has(id)) return cjs.get(id).exports;
    const raw = vendors.get(id);
    if (raw === undefined) return deny("unreviewed CJS source " + id);
    const unit = { exports: {} };
    cjs.set(id, unit);
    const require = (specifier) => {
      if (!specifier.startsWith(".")) return deny("vendor native import " + specifier);
      return requireCjs(
        "locked:" +
          path.posix.normalize(path.posix.join(path.posix.dirname(id.slice(7)), specifier)),
      );
    };
    new Script("(function(exports,require,module,__filename,__dirname){\n" + raw + "\n})", {
      filename: id,
      importModuleDynamically: () => deny("status CJS dynamic import"),
    }).runInContext(context, { timeout: 1000 })(
      unit.exports,
      require,
      unit,
      id,
      path.posix.dirname(id),
    );
    return unit.exports;
  };
  const unit = (id) => {
    if (modules.has(id)) return modules.get(id);
    if (id.startsWith("node:"))
      return synthetic(id, ports.native[id] ?? deny("unknown status builtin " + id));
    const code = sources.get(id);
    if (code === undefined) return deny("unknown status source " + id);
    const result = new SourceTextModule(code, {
      context,
      identifier: id,
      initializeImportMeta(meta) {
        meta.url = id;
      },
      importModuleDynamically: () => deny("status dynamic import"),
    });
    modules.set(id, result);
    state.loaded.add(id.slice(repo.href.length));
    return result;
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier)) return unit(specifier);
    if (specifier === "zod") return synthetic("locked:zod", requireCjs("locked:zod/index.cjs"));
    if (Object.hasOwn(renderer, specifier))
      return synthetic("renderer:" + specifier, renderer[specifier]);
    if (specifier === "string-width")
      return synthetic("renderer:string-width", { default: stringWidth });
    if (
      specifier === "@codant/core/sandbox" &&
      parent.identifier.endsWith("/api/src/network-log.ts")
    )
      return unit(new URL("packages/core/src/sandbox/network-policy.ts", repo).href);
    if (
      specifier === "@codant/core/ant" &&
      parent.identifier.endsWith("/api/src/event-redaction.ts")
    )
      return unit(new URL("packages/core/src/ant/task-history-encoded-path.ts", repo).href);
    if (specifier === "@codant/api/network-client")
      return unit(new URL("packages/api/src/network-client.ts", repo).href);
    if (specifier === "@codant/api/workspace-diff-stats")
      return unit(new URL("packages/api/src/workspace-diff-stats.ts", repo).href);
    if (
      specifier === "@codant/api/mcp-ipc" &&
      parent.identifier.endsWith("/cli/src/network-command.ts")
    )
      return synthetic("finite:already-connected-ipc", {
        connectMcpClient: async () => ports.clientConnection(),
      });
    if (specifier === "./protocol.js" && parent.identifier.endsWith("/api/src/network-rpc.ts"))
      return synthetic("actual:network-version-exports", networkRpcVersions);
    if (!specifier.startsWith(".")) return deny("unknown status import " + specifier);
    const stem = new URL(specifier, parent.identifier).href.replace(/\.js$/u, "");
    const target = [stem + ".ts", stem + ".tsx"].find((url) => sources.has(url));
    return unit(target ?? deny("unknown status relative import " + specifier));
  };
  const evaluate = async (id) => {
    const original = unit(id);
    if (original.status === "unlinked") await original.link(link);
    if (original.status === "linked") await original.evaluate({ timeout: 1000 });
    assert.equal(original.status, "evaluated");
    return original.namespace;
  };
  // The API barrel also loads unrelated RPC families. Read its original exports and
  // delegate these two version bindings to the exact source leaves.
  const protocol = rawSources.get("packages/api/src/protocol.ts");
  assert.match(protocol, /export \{ DAILY_PROTOCOL_VERSION \} from "\.\/daily-protocol\.js";/u);
  assert.match(
    protocol,
    /export \{\s*HUNT_PROTOCOL_VERSION,[^}]+\} from "\.\/hunt-protocol\.js";/u,
  );
  const daily = await evaluate(new URL("packages/api/src/daily-protocol.ts", repo).href);
  const hunt = await evaluate(new URL("packages/api/src/hunt-protocol.ts", repo).href);
  const networkRpcVersions = {
    DAILY_PROTOCOL_VERSION: daily.DAILY_PROTOCOL_VERSION,
    HUNT_PROTOCOL_VERSION: hunt.HUNT_PROTOCOL_VERSION,
  };
  return {
    ports,
    React,
    renderToString,
    load(relative) {
      assert.ok(Object.hasOwn(networkStatusSourcePins, relative));
      return evaluate(new URL(relative, repo).href);
    },
    raw(relative) {
      assert.ok(rawSources.has(relative));
      return rawSources.get(relative);
    },
  };
}
export async function withNetworkStatusSource(run) {
  const ports = createNetworkStatusPorts();
  let primary;
  try {
    await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S4 status failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary)
        throw new AggregateError(
          [primary, error],
          "S4 status body and original-memory failure: " +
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
