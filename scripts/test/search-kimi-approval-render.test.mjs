// DDD18 S3b NEW: one actual Ink approval frame from the real Worker callback artifact.
// Run after author/root same-SHA review AND the lifecycle FIRST creates approval-preview.json.
// Only approval-frame.txt is created (wx). No handcrafted preview, RPC, TTY, or file cleanup.
import {
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const fixture = fixtureEvidenceDirectory("CODANT_TEST_SEARCH_EVIDENCE_DIR").href;
const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
const compiler = fixtureDependencyRoot("typescript").href;
const tui = new URL("../../packages/cli/src/tui/", import.meta.url).href;
const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => withoutAnsi(text).replace(/\s+/gu, "");

async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Approval frame deadline exceeded")), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer); // Only this owned memory timer; never filesystem cleanup.
  }
}

test("DDD18 S3b: actual captured Kimi approval renders one complete Ink frame", async () => {
  const raw = readFileSync(new URL("approval-preview.json", fixture), "utf8");
  assert.ok(Buffer.byteLength(raw) <= 16 * 1024);
  const approval = JSON.parse(raw);
  assert.deepEqual(Object.keys(approval).sort(), ["path", "preview", "tool"]);
  assert.equal(approval.tool, "web_search");
  assert.equal(typeof approval.path, "string");
  assert.ok(approval.path.length > 0);
  assert.equal(typeof approval.preview, "string");
  assert.match(approval.preview, /最多\s*17\s*条/);
  assert.match(approval.preview, /Pro/i);
  assert.match(approval.preview, /正文/);
  assert.match(approval.preview, /片段|chunks/i);
  assert.ok(approval.preview.includes("a.example") && approval.preview.includes("b.example"));
  assert.match(approval.preview, /日期：不限 至 2025（按周期首日）/);

  // The tui directory is nested under src; read only the exact CLI package metadata.
  const cli = json(new URL("../../package.json", tui));
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  }
  assert.equal(json(compiler + "package.json").version, "5.9.3");
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
  assert.equal(
    createHash("sha256").update(yogaSource).digest("hex"),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
  );
  const yogaPayload = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  );
  assert.ok(yogaPayload);
  const yogaUri = yogaPayload[1];
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(
    createHash("sha256").update(yogaBytes).digest("hex"),
    "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b",
  );

  const audit = { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 };
  const deny = (kind) => {
    audit[kind]++;
    throw new Error("Outside the Kimi approval frame fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd18.kimi-approval-frame");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const envKeys = ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"];
  const oldEnv = new Map(envKeys.map((name) => [name, process.env[name]]));
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd18.kimi-approval-frame")];';
  const virtual = new Map([
    [
      "codant:ddd18-kimi-ui-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}" +
        "export function readFileSync(){return f.deny('fs');}" +
        "export function readFile(){return f.deny('fs');}" +
        "export function writeFile(){return f.deny('fs');}" +
        "export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:ddd18-kimi-ui-tty", "export function isatty(){return false;}export default {isatty};"],
    [
      "codant:ddd18-kimi-ui-terminal",
      bridge + "export default function(){return f.deny('terminal');}",
    ],
  ]);
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
  ]);
  const pureBuiltins = new Set([
    "process",
    "os",
    "assert",
    "events",
    "module",
    "util",
    "path",
    "buffer",
    "stream",
  ]);
  const ts = createRequire(import.meta.url)(fileURLToPath(compiler + "lib/typescript.js"));
  assert.equal(ts.version, "5.9.3");
  const input = new PassThrough();
  const chunks = [];
  const errors = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      errors.push(chunk.toString());
      callback();
    },
  });
  Object.assign(input, { isTTY: false, setRawMode: () => deny("terminal") });
  Object.assign(output, { isTTY: false, columns: 100, rows: 30 });
  Object.assign(stderr, { isTTY: false });
  let hook, app, bodyFailure, actualFrame;
  const cleanupFailures = [];
  let wasmFetches = 0;
  const wasmOperations = [];
  try {
    Object.assign(process.env, {
      DEV: "false",
      NODE_ENV: "production",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    Object.defineProperty(globalThis, key, { configurable: true, value: { deny } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (url, options) => {
        if (
          url !== yogaUri ||
          options === null ||
          typeof options !== "object" ||
          Reflect.ownKeys(options).length !== 1 ||
          options.credentials !== "same-origin" ||
          wasmFetches !== 0
        )
          return deny("network");
        wasmFetches++;
        const tracked = (operation) => {
          wasmOperations.push(operation);
          operation.catch(() => {});
          return operation;
        };
        return tracked(
          Promise.resolve({
            ok: true,
            arrayBuffer: () => tracked(Promise.resolve(Uint8Array.from(yogaBytes).buffer)),
          }),
        );
      },
    });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(context.parentURL ?? "")) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:ddd18-kimi-ui-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:ddd18-kimi-ui-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:ddd18-kimi-ui-terminal", shortCircuit: true };
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          if (
            specifier.startsWith("node:") ||
            [
              "net",
              "tls",
              "http",
              "https",
              "child_process",
              "koffi",
              "ws",
              "react-devtools-core",
            ].includes(builtin)
          )
            return deny("native");
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports");
          return resolved;
        }
        return deny("imports");
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (inRuntime(url) || url.startsWith("node:")) return nextLoad(url, context);
        return deny("imports");
      },
    });
    const React = await import("react");
    const jsx = await import("react/jsx-runtime");
    const Ink = await import("ink");
    const stringWidth = await import("string-width");
    const context = createContext(
      {
        Buffer: Object.freeze({
          byteLength: (value, encoding) => Buffer.byteLength(value, encoding),
        }),
        process: new Proxy(
          {},
          {
            get(_target, name) {
              if (name !== "env") return deny("env");
              return new Proxy(
                {},
                {
                  get(_env, field) {
                    return field === "NO_COLOR" ? "1" : deny("env");
                  },
                },
              );
            },
          },
        ),
        fetch: () => deny("network"),
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const modules = new Map();
    for (const [identifier, exports] of [
      ["react/jsx-runtime", jsx],
      ["ink", { Box: Ink.Box, Text: Ink.Text }],
      ["string-width", stringWidth],
    ]) {
      modules.set(
        identifier,
        new SyntheticModule(
          Object.keys(exports),
          function () {
            for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
          },
          { context, identifier },
        ),
      );
    }
    const sources = new Map();
    for (const name of [
      "view",
      "conversation-view",
      "approval",
      "screen-text",
      "composer",
      "layout",
      "brand",
      "transcript",
      "list-view",
      "swarm-view",
      "history-view",
      "memory-view",
      "relative-time",
    ]) {
      const file = tui + name + (["view", "approval"].includes(name) ? ".tsx" : ".ts");
      const result = ts.transpileModule(readFileSync(new URL(file), "utf8"), {
        fileName: fileURLToPath(file),
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
      const module = new SourceTextModule(result.outputText, {
        context,
        identifier: file,
        importModuleDynamically: () => deny("imports"),
      });
      sources.set(tui + name + ".js", module);
      modules.set(file, module);
    }
    const link = (specifier, referencing) => {
      if (modules.has(specifier)) return modules.get(specifier);
      if (specifier.startsWith(".")) {
        const module = sources.get(new URL(specifier, referencing.identifier).href);
        if (module) return module;
      }
      return deny("imports"); // No product Root/daemon/RPC/fs/env/auth/command fallback.
    };
    const view = modules.get(tui + "view.tsx");
    await view.link(link);
    await view.evaluate();
    const layoutModule = modules.get(tui + "layout.ts");
    await layoutModule.link(link);
    await layoutModule.evaluate();
    const layout = layoutModule.namespace.computeLayout({
      columns: 100,
      rows: 30,
      hasMessages: false,
    });
    const screen = modules
      .get(tui + "conversation-view.ts")
      .namespace.buildApprovalScreen({ layout, approval, approvalScroll: 0, exitConfirm: false });
    assert.equal(screen.approvalActionVisible, true);
    assert.equal(
      screen.approvalViewport.maxStart,
      0,
      "The complete effective request must fit this single approval frame",
    );
    assert.ok(screen.lines.length <= layout.maxFrameRows);
    app = Ink.render(
      React.createElement(view.namespace.TuiView, { model: screen, accent: undefined }),
      {
        stdin: input,
        stdout: output,
        stderr,
        debug: true,
        interactive: false,
        patchConsole: false,
        exitOnCtrlC: false,
        alternateScreen: false,
        kittyKeyboard: { mode: "disabled" },
        isScreenReaderEnabled: false,
        concurrent: false,
      },
    );
    await bounded(app.waitUntilRenderFlush());
    const frame = chunks.map(withoutAnsi).findLast((chunk) => chunk.includes("待审批"));
    assert.ok(frame && frame.length > 0, "A complete frame must come from actual Ink stdout");
    assert.equal(
      compact(frame),
      compact(
        screen.lines.map((segments) => segments.map((segment) => segment.text).join("")).join("\n"),
      ),
    );
    assert.match(frame, /Pro/i);
    for (const phrase of [
      "web_search",
      "17",
      "a.example",
      "b.example",
      "2025",
      "正文",
      "本次批准",
      "本会话自动",
      "拒绝",
      "中止",
      "Enter",
      "Esc",
    ])
      assert.ok(frame.includes(phrase), phrase);
    assert.ok(frame.split("\n").length <= 30);
    assert.ok(frame.split("\n").every((line) => stringWidth.default(line) <= 100));
    assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
    assert.equal(errors.join(""), "");
    assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
    actualFrame = frame;
  } catch (error) {
    bodyFailure = error;
  } finally {
    try {
      if (app) {
        const exited = app.waitUntilExit();
        app.unmount();
        await bounded(exited);
      }
      const settled = await bounded(Promise.allSettled(wasmOperations));
      assert.ok(settled.every((operation) => operation.status === "fulfilled"));
    } catch (error) {
      cleanupFailures.push(error);
    }
    const attempt = (operation) => {
      try {
        operation();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    for (const stream of [input, output, stderr]) attempt(() => stream.destroy());
    // Owned memory streams only, no file deletion or cleanup command.
    attempt(() => hook?.deregister());
    attempt(() => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    attempt(() => {
      if (oldSymbol) Object.defineProperty(globalThis, key, oldSymbol);
      else Reflect.deleteProperty(globalThis, key);
    });
    for (const [name, value] of oldEnv) {
      attempt(() => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
    }
  }
  assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  assert.equal(errors.join(""), "");
  if (bodyFailure || cleanupFailures.length)
    throw new AggregateError(
      [...(bodyFailure ? [bodyFailure] : []), ...cleanupFailures],
      "Kimi approval frame or resource settlement failed",
    );
  assert.equal(typeof actualFrame, "string");
  await writeFile(new URL("approval-frame.txt", fixture), actualFrame, {
    encoding: "utf8",
    flag: "wx",
  });
});
