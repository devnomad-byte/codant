// Only the two S5 NEW collections. No old loader or suite is evaluated.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createNetworkGetPorts } from "./network-get-current-ports.mjs";
import { networkGetSourcePins, networkGetFixturePins } from "./network-get-current-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const common = [
  "sandbox/network-access",
  "sandbox/network-policy",
  "sandbox/network-dns",
  "sandbox/network-proxy",
  "sandbox/network-forward",
  "sandbox/proxy-resources",
  "sandbox/sandbox-network",
  "sandbox/linux-network-artifact",
  "sandbox/linux-network-source",
  "sandbox/network-get",
  "sandbox/network-get-body",
  "sandbox/network-get-resources",
  "ant/web-fetch",
  "ant/exec-tools",
  "ant/safe-command",
];
const worker = [
  "ant/worker-tool-execution",
  "ant/web-fetch-action",
  "ant/permission",
  "ant/tool-read",
  "ant/file-version",
  "ant/tool-step",
  "ant/worker-read-only",
];
export const networkGetActualSourceNames = Object.freeze(
  [...common, ...worker].map((name) => "packages/core/src/" + name + ".ts"),
);
async function initialize(ports, group) {
  const { state, deny } = ports;
  assert.ok(["A", "C"].includes(group));
  assert.equal(Object.keys(networkGetSourcePins).length, 22, "S5 source pins are not frozen");
  assert.deepEqual(
    Object.keys(networkGetSourcePins).sort(),
    [...networkGetActualSourceNames].sort(),
  );
  assert.equal(Object.keys(networkGetFixturePins).length, 6, "S5 fixture pins are not frozen");
  const read = (relative, pin, maximum = 128 * 1024) => {
    assert.match(pin, /^[a-f0-9]{64}$/u);
    const file = new URL(relative, repo),
      info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(hash(bytes), pin, relative);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  for (const [relative, pin] of Object.entries(networkGetFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-(?:get|fetch-worker)-current\.test\.mjs|fixtures\/network-(?:get-current-(?:loader|ports)|transport-ports|policy-ports)\.mjs)$/u,
    );
    read(relative, pin);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  const info = lstatSync(compiler),
    bytes = readFileSync(compiler);
  assert.ok(
    info.isFile() &&
      !info.isSymbolicLink() &&
      bytes.length === info.size &&
      info.size <= 10 * 1024 * 1024,
  );
  assert.equal(hash(bytes), compilerPin);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const sources = new Map(),
    raw = new Map(),
    writes = new Map();
  const selected = [...common, ...(group === "C" ? worker : [])];
  try {
    for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
      writes.set(name, ts.sys[name]);
      ts.sys[name] = () => deny("S5 compiler " + name);
    }
    for (const name of selected) {
      const relative = "packages/core/src/" + name + ".ts",
        url = new URL(relative, repo);
      const text = read(relative, networkGetSourcePins[relative]);
      raw.set(relative, text);
      const compiled = ts.transpileModule(text, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        compiled.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error)
          .length ?? 0,
        0,
        relative,
      );
      sources.set(url.href, compiled.outputText);
    }
  } finally {
    for (const [name, original] of writes) ts.sys[name] = original;
  }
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
  const source = (url) => {
    if (modules.has(url)) return modules.get(url);
    if (!sources.has(url)) return deny("unknown S5 source " + url);
    const unit = new SourceTextModule(sources.get(url), {
      context,
      identifier: url,
      initializeImportMeta(meta) {
        meta.url = url;
      },
      importModuleDynamically: () => deny("S5 dynamic import"),
    });
    modules.set(url, unit);
    state.loaded.add(url.slice(repo.href.length));
    return unit;
  };
  const link = (specifier, parent) => {
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (!specifier.startsWith(".")) return deny("unknown S5 import " + specifier);
    const url = new URL(specifier, parent.identifier).href.replace(/\.js$/u, ".ts");
    if (sources.has(url)) return source(url);
    const relative = url
      .slice(new URL("packages/core/src/", repo).href.length)
      .replace(/\.ts$/u, "");
    const caller = parent.identifier.slice(repo.href.length);
    const namedIsolationAllowed =
      (group === "C" &&
        [
          "packages/core/src/ant/worker-tool-execution.ts",
          "packages/core/src/ant/tool-step.ts",
          "packages/core/src/ant/worker-read-only.ts",
        ].includes(caller)) ||
      caller === "packages/core/src/ant/exec-tools.ts";
    if (namedIsolationAllowed && Object.hasOwn(ports.relative, relative))
      return synthetic("finite:" + relative, ports.relative[relative]);
    return deny("unknown S5 relative import " + relative);
  };
  const load = async (relative) => {
    assert.ok(raw.has(relative));
    const unit = source(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return { ports, load, raw };
}
export async function withNetworkGetSource(group, run) {
  const ports = createNetworkGetPorts();
  let primary;
  try {
    await run(await initialize(ports, group));
  } catch (error) {
    primary = error ?? new Error("Nullish S5 failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary) {
        const messages = [primary, error].map((cause) =>
          (cause && typeof cause.message === "string"
            ? cause.message
            : "Non-message failure"
          ).slice(0, 512),
        );
        throw new AggregateError(
          [primary, error],
          "S5 body and original-memory failure: " + messages.join(" | "),
          { cause: primary },
        );
      }
      throw error;
    }
  }
  if (primary) throw primary;
}
