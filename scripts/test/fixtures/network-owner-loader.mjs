// ROOT-only evaluation of current S4 owner source, with exact pins and persistent IO denial.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { createPinnedSourceCompiler } from "./mcp-fixture-source.mjs";
import { createNetworkOwnerPorts } from "./network-owner-ports.mjs";
import { withNetworkOwnerAssemblyPorts } from "./network-owner-assembly-ports.mjs";
import { networkOwnerSourcePins, networkOwnerFixturePins } from "./network-owner-pins.mjs";

const repo = new URL("../../../", import.meta.url);
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function initialize(ports) {
  const { deny } = ports;
  const readPinned = (relative, pin, maximum) => {
    assert.match(pin, /^[a-f0-9]{64}$/u);
    const file = new URL(relative, repo),
      info = lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
    const bytes = readFileSync(file);
    assert.equal(bytes.length, info.size);
    assert.equal(hash(bytes), pin, relative);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  for (const [relative, pin] of Object.entries(networkOwnerFixturePins)) {
    assert.match(
      relative,
      /^scripts\/test\/(?:network-owner-current\.test\.mjs|fixtures\/(?:mcp-fixture-source|network-(?:owner-(?:ports|assembly-ports|loader)|transport-ports|policy-ports))\.mjs)$/u,
    );
    readPinned(relative, pin, 128 * 1024);
  }
  const projectRequire = createRequire(new URL("packages/core/package.json", repo));
  const compiler = process.env.CODANT_DDD27_TYPESCRIPT_PATH ?? projectRequire.resolve("typescript");
  const info = lstatSync(compiler),
    bytes = readFileSync(compiler);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 10 * 1024 * 1024);
  assert.equal(hash(bytes), compilerPin);
  const ts = projectRequire(compiler);
  assert.equal(ts.version, "5.9.3");
  const { compileSource } = createPinnedSourceCompiler({
    repo,
    sourcePins: networkOwnerSourcePins,
    sourcePathPattern: /^packages\/(?:core|api)\/src\/[a-z0-9/-]+\.ts$/u,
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
    const code = compileSource(url);
    const unit = new SourceTextModule(code, {
      context,
      identifier: url,
      importModuleDynamically: () => deny("S4 owner dynamic import"),
    });
    modules.set(url, unit);
    return unit;
  };
  const link = async (specifier, parent) => {
    if (specifier === "@codant/core/sandbox") {
      if (parent.identifier.endsWith("/api/src/default-swarm.ts"))
        return synthetic("factory sandbox", {
          ...ports.native[specifier],
          ...(await load("packages/core/src/sandbox/network-access.ts")),
        });
      if (parent.identifier.endsWith("/api/src/network-log.ts"))
        return sourceUnit(new URL("packages/core/src/sandbox/network-policy.ts", repo).href);
      return deny("unknown S4 sandbox alias consumer");
    }
    if (
      specifier === "@codant/core/ant" &&
      parent.identifier.endsWith("/api/src/event-redaction.ts")
    )
      return sourceUnit(new URL("packages/core/src/ant/task-history-encoded-path.ts", repo).href);
    if (Object.hasOwn(ports.native, specifier))
      return synthetic("finite:" + specifier, ports.native[specifier]);
    if (!specifier.startsWith(".")) return deny("unknown S4 owner import " + specifier);
    const url = new URL(specifier, parent.identifier).href.replace(/\.js$/u, ".ts");
    const relative = url.slice(repo.href.length);
    if (
      url.startsWith(repo.href) &&
      ["packages/api/src/default-swarm.ts", "packages/api/src/daemon.ts"].includes(
        parent.identifier.slice(repo.href.length),
      ) &&
      Object.hasOwn(ports.relative, relative)
    ) {
      compileSource(url);
      return synthetic("finite:" + relative, ports.relative[relative]);
    }
    return sourceUnit(url);
  };
  const load = async (relative) => {
    assert.ok(Object.hasOwn(networkOwnerSourcePins, relative));
    const unit = sourceUnit(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  return { ports, load };
}
export async function withNetworkOwnerSource(run) {
  const ports = withNetworkOwnerAssemblyPorts(createNetworkOwnerPorts());
  let primary;
  try {
    await run(await initialize(ports));
  } catch (error) {
    primary = error ?? new Error("Nullish S4 owner failure");
  } finally {
    try {
      ports.finish();
    } catch (error) {
      if (primary) {
        const messages = [primary, error].map((cause) =>
          (typeof cause === "object" && cause !== null && typeof cause.message === "string"
            ? cause.message
            : "Non-message failure"
          ).slice(0, 512),
        );
        throw new AggregateError(
          [primary, error],
          "S4 owner body and memory failure: " + messages.join(" | "),
          { cause: primary },
        );
      }
      throw error;
    }
  }
  if (primary) throw primary;
}
