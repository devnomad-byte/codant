// DDD33 S5: run the original single view test in a closed VM, without Vitest/Vite.
// Vitest 5 closes each project with recursive rm(tmpDir), even with config/cache off.
// Only its seven assertion methods and two display-env helpers are substituted.
// Product screen functions, React, Ink Box/Text and renderToString are actual sources.
// The only write is one fixed snapshot file, with exclusive create (wx), after all
// assertions succeed. Existing snapshots are read/compared; there is no update/delete.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
assert.equal(ts.version, "5.9.3");
const source = (name) => new URL(`../../src/tui/${name}`, import.meta.url).href;
const fixtureUrl = new URL("./session-queue-view.test.tsx", import.meta.url);
const snapshotUrl = new URL("./session-queue-view.r1.snapshot.json", import.meta.url);
const sourceNames = [
  "view.tsx",
  "draft-view.ts",
  "layout.ts",
  "brand.ts",
  "status-view.ts",
  "conversation-view.ts",
  "screen-text.ts",
  "list-view.ts",
  "swarm-view.ts",
  "history-view.ts",
  "memory-view.ts",
  "skill-view.ts",
  "workspace-diff-view.ts",
  "mcp-view.ts",
  "relative-time.ts",
  "composer.ts",
  "image-draft-view.ts",
  "mention-view.ts",
  "queue-view.ts",
  "approval.tsx",
  "transcript.ts",
  "task-view.ts",
  "skill-browser.ts",
  "mcp-actions.ts",
];
const allowed = new Set([...sourceNames.map(source), fixtureUrl.href]);
const plain = (value) => JSON.parse(JSON.stringify(value));
const title =
  "S5 queue renders original states and complete-body tail with bounded Ink frames and keeps approval priority";

test(title, async () => {
  const previousEnv = { DEV: process.env.DEV, NO_COLOR: process.env.NO_COLOR };
  // Ink's reconciler imports network DevTools only with DEV=true. Guard before
  // importing these three concrete render-only modules, never Ink's terminal entry.
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  try {
    assert.equal(
      JSON.parse(readFileSync(new URL("../../node_modules/ink/package.json", import.meta.url)))
        .version,
      "7.1.1",
    );
    const [react, jsx, width, renderer, box, text] = await Promise.all([
      import("react"),
      import("react/jsx-runtime"),
      import("string-width"),
      import("../../node_modules/ink/build/render-to-string.js"),
      import("../../node_modules/ink/build/components/Box.js"),
      import("../../node_modules/ink/build/components/Text.js"),
    ]);
    const env = { DEV: "false", NO_COLOR: "1" };
    const context = createContext(
      { Error, TypeError, process: Object.freeze({ env }) },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const cache = new Map();
    const callbacks = [];
    const snapshots = Object.create(null);
    const labels = new Set([
      "original queue list",
      "complete original body tail",
      "narrow queue frame",
    ]);
    const expect = (actual) => ({
      toBe(expected) {
        assert.equal(actual, expected);
      },
      toBeUndefined() {
        assert.equal(actual, undefined);
      },
      toBeLessThanOrEqual(expected) {
        assert.ok(actual <= expected, `${actual} exceeds ${expected}`);
      },
      toEqual(expected) {
        assert.deepEqual(plain(actual), plain(expected));
      },
      toContain(expected) {
        assert.equal(typeof actual, "string");
        assert.ok(actual.includes(expected), `Rendered frame lacks ${expected}`);
      },
      not: {
        toContain(expected) {
          assert.equal(typeof actual, "string");
          assert.ok(!actual.includes(expected), `Rendered frame exposes ${expected}`);
        },
      },
      toMatchSnapshot(label) {
        assert.ok(labels.has(label));
        assert.equal(Object.hasOwn(snapshots, label), false);
        assert.equal(typeof actual, "string");
        assert.ok(Buffer.byteLength(actual) < 16 * 1024);
        snapshots[label] = actual;
      },
    });
    const vi = {
      stubEnv(key, value) {
        assert.ok((key === "DEV" && value === "false") || (key === "NO_COLOR" && value === "1"));
        env[key] = value;
      },
      unstubAllEnvs() {
        env.DEV = "false";
        env.NO_COLOR = "1";
      },
    };
    const inject = (name, values) => {
      const exports = Object.keys(values);
      cache.set(
        name,
        new SyntheticModule(
          exports,
          function () {
            for (const key of exports) this.setExport(key, values[key]);
          },
          { identifier: name, context },
        ),
      );
    };
    inject("react", { createElement: react.createElement });
    inject("react/jsx-runtime", { jsx: jsx.jsx, jsxs: jsx.jsxs, Fragment: jsx.Fragment });
    inject("string-width", { default: width.default });
    inject("ink", { Box: box.default, Text: text.default, renderToString: renderer.default });
    inject("vitest", {
      expect,
      vi,
      it(name, callback) {
        assert.equal(name, title);
        assert.equal(callbacks.length, 0);
        callbacks.push(callback);
      },
    });
    const resolve = (name, parent) => {
      if (!name.startsWith(".")) return name;
      const url = new URL(name, parent).href;
      const tsUrl = url.replace(/\.js$/u, ".ts");
      return allowed.has(tsUrl) ? tsUrl : url.replace(/\.js$/u, ".tsx");
    };
    const load = (url) => {
      if (cache.has(url)) return cache.get(url);
      assert.ok(allowed.has(url), `Unapproved view import: ${url}`);
      const content = readFileSync(new URL(url), "utf8");
      assert.ok(content.length < 128 * 1024);
      const module = new SourceTextModule(
        ts.transpileModule(content, {
          fileName: url,
          compilerOptions: {
            target: ts.ScriptTarget.ES2023,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
          },
        }).outputText,
        {
          identifier: url,
          context,
          importModuleDynamically(name, parent) {
            assert.equal(parent.identifier, fixtureUrl.href);
            assert.ok(
              ["ink", "../../src/tui/layout.js", "../../src/tui/view.js"].includes(name),
              `Unapproved fixture dynamic import: ${name}`,
            );
            const module = cache.get(resolve(name, parent.identifier));
            assert.equal(module?.status, "evaluated");
            return module;
          },
        },
      );
      cache.set(url, module);
      return module;
    };
    const link = (name, parent) => load(resolve(name, parent.identifier));
    // Link/evaluate the pure graph once before the test's parallel dynamic imports;
    // this avoids concurrent VM linking of the shared brand/screen-text modules.
    const entry = new SourceTextModule(
      `export * from ${JSON.stringify(source("view.tsx"))};
       export * from ${JSON.stringify(source("layout.ts"))};`,
      { identifier: "fixture:queue-view-entry", context },
    );
    await entry.link(link);
    await entry.evaluate({ timeout: 1000 });
    const originalTest = load(fixtureUrl.href);
    await originalTest.link(link);
    await originalTest.evaluate({ timeout: 1000 });
    assert.equal(callbacks.length, 1);
    assert.equal(context.process.exit, undefined);
    assert.equal(context.setTimeout, undefined);
    await callbacks[0]();
    assert.deepEqual(Object.keys(snapshots).sort(), [...labels].sort());
    const snapshot =
      JSON.stringify({ version: 1, renderer: "Ink 7.1.1", snapshots }, null, 2) + "\n";
    assert.ok(Buffer.byteLength(snapshot) < 32 * 1024);
    let previous;
    try {
      previous = readFileSync(snapshotUrl, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (previous === undefined)
      writeFileSync(snapshotUrl, snapshot, { flag: "wx", encoding: "utf8" });
    else
      assert.equal(snapshot, previous, "Ink snapshot changed; no automatic overwrite is permitted");
  } finally {
    // Only process-local flags and Ink's synchronous Yoga memory are released.
    if (previousEnv.DEV === undefined) delete process.env.DEV;
    else process.env.DEV = previousEnv.DEV;
    if (previousEnv.NO_COLOR === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousEnv.NO_COLOR;
  }
});
