// Local tool fixture only; no installation, product startup, Root or bootstrap.
import { fixtureDependencyRoot, fixtureEvidenceDirectory } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

export { fixtureState } from "./session-protocol-fixture-loader.mjs";
await import("./session-protocol-fixture-loader.mjs");
const tui = new URL("../../../packages/cli/src/tui/", import.meta.url).href;
const tools = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
const compiler = fixtureDependencyRoot("typescript").href;
if (process.env.DEV !== "false") throw new Error("Set DEV=false before importing Ink");
const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
if (json(compiler + "package.json").version !== "5.9.3")
  throw new Error("Fixture requires the reviewed TypeScript 5.9.3 tool");
for (const [name, version] of [
  ["react", "19.3.0"],
  ["ink", "7.1.1"],
  ["string-width", "8.2.2"],
]) {
  if (json(tools + "node_modules/" + name + "/package.json").version !== version)
    throw new Error("Locked rendering tool version changed: " + name);
}
const ts = createRequire(import.meta.url)(fileURLToPath(compiler + "lib/typescript.js"));
// transpileModule has an in-memory compilerHost; deny dormant ts.sys disk mutations.
for (const method of ["deleteFile", "writeFile", "createDirectory"]) {
  ts.sys[method] = () => {
    throw new Error("Compiler filesystem mutation is forbidden: " + method);
  };
}
const runtime = json(tools + "acquisition-report.json");
if (
  runtime.status !== "verified" ||
  runtime.packages.length !== 38 ||
  runtime.packages.some((pkg) => pkg.integrity !== pkg.computedIntegrity)
)
  throw new Error("The reviewed 38-package runtime is unavailable");
const packageRoots = runtime.packages.map((pkg) => tools + "node_modules/" + pkg.name + "/");
const files = new Map(
  [
    ["view", "tsx"],
    ["draft-view", "ts"],
    ["history-browser", "ts"],
    ["history-view", "ts"],
    ["memory-browser", "ts"],
    ["memory-view", "ts"],
    ["daemon-memory", "ts"],
    ["daemon-sessions", "ts"],
    ["conversation-view", "ts"],
    ["screen-text", "ts"],
    ["list-view", "ts"],
    ["swarm-view", "ts"],
    ["relative-time", "ts"],
    ["composer", "ts"],
    ["transcript", "ts"],
    ["approval", "tsx"],
    ["brand", "ts"],
    ["layout", "ts"],
    ["messages", "ts"],
  ].map(([name, extension]) => [name, new URL(name + "." + extension, tui).href]),
);
const allowed = new Set(files.values());
const protocolTui = new Set(
  ["connection", "connection-memory", "daemon-handshake"].map(
    (name) => new URL(name + ".ts", tui).href,
  ),
);
const externals = new Map(
  [
    ["react", "react/index.js"],
    ["react/jsx-runtime", "react/jsx-runtime.js"],
    ["ink", "ink/build/index.js"],
    ["string-width", "string-width/index.js"],
  ].map(([name, path]) => [name, tools + "node_modules/" + path]),
);
const denialUrl = "codant:ddd11-feedback-terminal-size-denial";
export const renderAudit = { terminalFallbacks: 0, loadedUi: [] };
globalThis[Symbol.for("codant.ddd11.feedback-render")] = renderAudit;
const forbidden = new Set([
  "child_process",
  "node:child_process",
  "sqlite",
  "node:sqlite",
  "koffi",
  "net",
  "node:net",
  "tls",
  "node:tls",
  "http",
  "node:http",
  "https",
  "node:https",
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    const toolParent = parent.startsWith(tools + "node_modules/");
    if (toolParent && forbidden.has(specifier))
      throw new Error("Forbidden rendering dependency: " + specifier);
    // This denial boundary cannot execute a native terminal probe even on failure.
    if (toolParent && specifier === "terminal-size") return { url: denialUrl, shortCircuit: true };
    if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
    if (allowed.has(parent) && specifier.startsWith(".") && specifier.endsWith(".js")) {
      const name = new URL(specifier, parent).pathname.split("/").at(-1).slice(0, -3);
      const url = files.get(name);
      if (!url || new URL(specifier, parent).href !== new URL(name + ".js", tui).href)
        throw new Error("Unaudited UI dependency: " + specifier);
      return { url, shortCircuit: true };
    }
    if (allowed.has(parent)) throw new Error("Unaudited UI import: " + specifier);
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === denialUrl)
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export default function () { globalThis[Symbol.for("codant.ddd11.feedback-render")].terminalFallbacks++; throw new Error("Terminal-size fallback is forbidden"); }',
      };
    if (
      url.startsWith(tools + "node_modules/") &&
      !packageRoots.some((root) => url.startsWith(root))
    )
      throw new Error("Unlocked rendering module: " + url);
    if (!url.startsWith(tui) || protocolTui.has(url)) return nextLoad(url, context);
    if (!allowed.has(url))
      throw new Error("Unaudited UI source (Root/bootstrap forbidden): " + url);
    renderAudit.loadedUi.push(url);
    const output = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: fileURLToPath(url),
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    if (output.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error))
      throw new Error("UI fixture transpilation failed: " + url);
    return { format: "module", source: output.outputText, shortCircuit: true };
  },
});
