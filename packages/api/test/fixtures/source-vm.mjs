// Shared read-only source loader for finite, explicitly reviewed node:test fixtures.
// Does not import/register any test. Host filesystem access is source reading only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const packages = new URL("../../../", import.meta.url);
export const plain = (value) => JSON.parse(JSON.stringify(value));
export const deny = (...args) => {
  throw new Error(`native or undeclared operation denied: ${String(args[0])}`);
};
export const sourceUrl = (name) =>
  new URL(
    `${name.replace("/", "/src/")}.${["cli/tui/view", "cli/tui/approval"].includes(name) ? "tsx" : "ts"}`,
    packages,
  ).href;
export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
export async function until(check) {
  for (let i = 0; i < 20 && !check(); i++) await flush();
  assert.ok(check(), "finite RAM stage reached");
}
export function corePorts(extraFs = {}) {
  const unavailable = Object.fromEntries(
    [
      "copyFile",
      "readdir",
      "lstat",
      "realpath",
      "stat",
      "open",
      "mkdir",
      "rename",
      "writeFile",
      "readFile",
      "opendir",
      "link",
      "unlink",
      "rm",
      "mkdtemp",
    ].map((name) => [name, deny]),
  );
  return new Map([
    [
      "node:fs",
      {
        constants,
        existsSync: deny,
        mkdirSync: deny,
        readFileSync: deny,
        lstatSync: deny,
        realpathSync: deny,
        statSync: deny,
        accessSync: deny,
      },
    ],
    ["node:fs/promises", { ...unavailable, ...extraFs }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => path.resolve("RAM-home") }],
    ["node:module", { createRequire: deny }],
  ]);
}

export function createSourceLoader() {
  const imported = new Map(),
    usedPorts = new Set();
  const aliases = {
    "@codant/core/file-attachment": "core/context/file-attachment-schema",
    "@codant/core/permission-mode": "core/ant/permission",
    "@codant/core/file-suggestion": "core/context/file-suggestion-schema",
    "@codant/core/workspace-diff": "core/context/workspace-diff-schema",
    "@codant/core/task-change": "core/context/task-change-schema",
    "@codant/core/task-history": "core/context/task-history-schema",
    "@codant/core/model-request-log": "core/model/request-log",
    "@codant/core/memory-usage": "core/context/memory-usage-schema",
    "@codant/core/desktop/grant-schema": "core/desktop/grant-schema",
    "@codant/core/command-rules/schema": "core/sandbox/command-rule-schema",
    "@codant/core/history-attachment": "core/context/history-attachment-schema",
  };
  async function sourceGraph(entries, overrides = new Map(), extraGlobals = {}) {
    const context = createContext({
      Buffer,
      AbortController,
      AbortSignal,
      URL,
      TextEncoder,
      TextDecoder,
      setTimeout: deny,
      clearTimeout: deny,
      setInterval: deny,
      clearInterval: deny,
      fetch: deny,
      console: { log: deny, error: deny, warn: deny },
      process: { env: {}, cwd: () => path.resolve("RAM-project") },
      ...extraGlobals,
    });
    const cache = new Map();
    const ports = new Map([
      ["zod", { z }],
      ["node:crypto", { createHash, randomUUID }],
      ["node:path", path],
      ...overrides,
    ]);
    const roots = ["core", "api", "cli"].map((name) => new URL(`${name}/src/`, packages).href);
    function load(id) {
      if (cache.has(id)) return cache.get(id);
      if (ports.has(id)) {
        usedPorts.add(id);
        const values = ports.get(id);
        const module = new SyntheticModule(
          Object.keys(values),
          function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
          },
          { context, identifier: id },
        );
        cache.set(id, module);
        return module;
      }
      assert.ok(
        roots.some((root) => id.startsWith(root)),
        `undeclared import ${id}`,
      );
      assert.ok(/\.tsx?$/.test(id), `source suffix ${id}`);
      assert.ok(cache.size < 180, "finite source graph");
      const raw = readFileSync(new URL(id), "utf8");
      assert.ok(Buffer.byteLength(raw) < 160 * 1024, "bounded source file");
      imported.set(fileURLToPath(id), createHash("sha256").update(raw).digest("hex"));
      const code = ts.transpileModule(raw, {
        fileName: id,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
      const module = new SourceTextModule(code, {
        context,
        identifier: id,
        initializeImportMeta(meta, module) {
          meta.url = module.identifier;
        },
        importModuleDynamically: deny,
      });
      cache.set(id, module);
      return module;
    }
    const entry = new SourceTextModule(
      entries
        .map(([name, module]) => `export {${name}} from ${JSON.stringify(sourceUrl(module))};`)
        .join("\n"),
      {
        context,
        identifier: "ram:///finite-source-entry.js",
        importModuleDynamically: deny,
      },
    );
    await entry.link((specifier, parent) => {
      let resolved = aliases[specifier]
        ? sourceUrl(aliases[specifier])
        : specifier.startsWith(".")
          ? new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts")
          : specifier;
      if (/\/cli\/src\/tui\/(view|approval)\.ts$/.test(resolved)) resolved += "x";
      return load(resolved);
    });
    await entry.evaluate({ timeout: 1000 });
    return entry.namespace;
  }
  return {
    sourceGraph,
    inventory: () => ({ sources: [...imported].sort(), ports: [...usedPorts].sort() }),
  };
}
