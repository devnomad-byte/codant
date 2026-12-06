// DDD23 S6 NEW. Locked real renderer/compiler and actual source import allowlist.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, lstatSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  mcpTuiSourcePins,
  mcpTuiRuntimePins,
  mcpTuiApiAliases,
  mcpTuiCoreAliases,
} from "./mcp-tui-pins.mjs";
export const KEY = Symbol.for("codant.ddd23.s6-root-profile");
const sourceLoadPins = new Map();
let allocation, retainedFailure;
export function ownMcpTuiWork(original, label, owner = allocation, lifecycle = false) {
  assert.ok(owner && original && typeof original.then === "function");
  owner.jobs ??= new Map();
  if (owner.jobs.has(original)) return original;
  assert.ok(owner.jobs.size < 16000);
  const root = allocation;
  const row = { original, label, lifecycle, settled: false, rejected: false };
  owner.jobs.set(original, row);
  row.observer = original.then(
    (value) => {
      row.settled = true;
      row.value = value;
    },
    (cause) => {
      row.settled = true;
      row.rejected = true;
      row.cause = cause;
      if (
        cause?.name === "AssertionError" &&
        root?.assertionFailures &&
        !root.assertionFailures.includes(cause)
      )
        root.assertionFailures.push(cause);
    },
  );
  return original;
}
export function retainMcpTuiFailure(cause, context) {
  retainedFailure = { allocation, context, cause };
}

const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
export const tick = () =>
  ownMcpTuiWork(
    new Promise((resolve) => realImmediate(resolve)),
    "observation tick",
    allocation?.active ?? allocation,
  );
export const attempt = async (fn, failures) => {
  try {
    await fn();
  } catch (error) {
    failures.push(error);
  }
};
export async function bounded(operation) {
  const owner = allocation?.active ?? allocation;
  ownMcpTuiWork(operation, "bounded original", owner);
  let timer, cancel;
  const deadline = ownMcpTuiWork(
    new Promise((resolve, reject) => {
      timer = realTimeout(() => reject(new Error("S6 finite observation deadline")), 3000);
      cancel = () => {
        realClearTimeout(timer);
        resolve();
      };
    }),
    "observation deadline",
    owner,
  );
  const original = ownMcpTuiWork(Promise.race([operation, deadline]), "observation race", owner);
  try {
    return await original;
  } finally {
    cancel();
  }
}
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repo = new URL("../../../", import.meta.url).href,
  tui = new URL("packages/cli/src/tui/", repo).href;
async function runMcpTuiEnvironment(t, body) {
  const sourcePinEntries = Object.entries(mcpTuiSourcePins);
  assert.ok(sourcePinEntries.length === 225, "S6 source pins must be frozen before execution");
  const cliFile = new URL("packages/cli/package.json", repo),
    coreFile = new URL("packages/core/package.json", repo);
  const cliRequire = createRequire(cliFile),
    coreRequire = createRequire(coreFile);
  const compilerFile = pathToFileURL(coreRequire.resolve("typescript")).href;
  assert.equal(
    hash(readFileSync(new URL(compilerFile))),
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
  );
  const packageRoots = [],
    rootsByName = new Map(),
    runtimePins = new Map();
  const queue = [
    ["react", cliFile],
    ["ink", cliFile],
    ["string-width", cliFile],
    ["zod", coreFile],
  ];
  while (queue.length) {
    const [name, from] = queue.shift();
    let root;
    for (const parent of createRequire(from).resolve.paths(name) ?? []) {
      if (!pathToFileURL(parent + "/").href.startsWith(repo)) continue;
      try {
        root = new URL("./", pathToFileURL(realpathSync(join(parent, name, "package.json")))).href;
        break;
      } catch (cause) {
        if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR") throw cause;
      }
    }
    assert.ok(root, "Installed renderer owner missing: " + name);
    if (packageRoots.includes(root)) continue;
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")),
      pin = mcpTuiRuntimePins[pkg.name];
    assert.ok(pin && packageRoots.length < 39);
    assert.equal(pkg.version, pin[0]);
    packageRoots.push(root);
    rootsByName.set(pkg.name, root);
    const rows = [],
      pending = [fileURLToPath(root)];
    while (pending.length) {
      const directory = pending.pop();
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.isSymbolicLink()) continue;
        const file = join(directory, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && /\.(?:cjs|mjs|js|json)$/.test(entry.name)) {
          const info = lstatSync(file);
          assert.ok(info.size <= 2 * 1024 * 1024 && !info.isSymbolicLink());
          const bytes = readFileSync(file),
            local = relative(fileURLToPath(root), file).replaceAll("\\", "/");
          assert.equal(bytes.length, info.size);
          const digest = hash(bytes);
          rows.push([local, bytes.length, digest]);
          runtimePins.set(pathToFileURL(file).href, digest);
        }
      }
    }
    rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    assert.equal(rows.length, pin[1]);
    assert.equal(hash(JSON.stringify(rows)), pin[2], pkg.name);
    for (const dependency of Object.keys(pkg.dependencies ?? {}))
      queue.push([dependency, new URL("package.json", root)]);
  }
  assert.equal(packageRoots.length, 39);
  assert.equal(runtimePins.size, 2579);
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const zod = rootsByName.get("zod");
  const yogaSource = readFileSync(
    new URL("dist/binaries/yoga-wasm-base64-esm.js", rootsByName.get("yoga-layout")),
    "utf8",
  );
  assert.equal(
    hash(yogaSource),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
  );
  const yogaUri = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  )?.[1];
  assert.ok(yogaUri);
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(hash(yogaBytes), "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b");
  assert.equal(mcpTuiRuntimePins.zod[0], "4.6.5");
  const zodCode = new Map();
  function collectZod(url) {
    if (zodCode.has(url)) return;
    assert.ok(url.startsWith(zod) && url.endsWith(".js") && zodCode.size < 128);
    const raw = readFileSync(new URL(url), "utf8");
    assert.ok(Buffer.byteLength(raw) < 512 * 1024);
    zodCode.set(url, raw);
    for (const match of raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)) {
      assert.ok(match[1].startsWith("."));
      collectZod(new URL(match[1], url).href);
    }
  }
  collectZod(zod + "index.js");
  assert.equal(zodCode.size, 95);
  assert.equal(
    hash(
      [...zodCode]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([url, raw]) => url.slice(zod.length) + "\0" + hash(raw) + "\n")
        .join(""),
    ),
    "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
  );
  const allowed = new Map(
    sourcePinEntries.map(([name, pin]) => {
      const url = new URL(name, repo).href;
      assert.match(pin, /^[a-f0-9]{64}$/);
      assert.equal(hash(readFileSync(new URL(url))), pin, name);
      return [url, pin];
    }),
  );
  const ts = coreRequire(fileURLToPath(compilerFile));
  assert.equal(ts.version, "5.9.3");
  const assertionFailures = [];
  allocation.assertionFailures = assertionFailures;
  const checked = (operation) => {
    const remember = (error) => {
      if (error?.name === "AssertionError" && !assertionFailures.includes(error))
        assertionFailures.push(error);
      throw error;
    };
    try {
      const value = operation();
      if (value && typeof value.then === "function") {
        ownMcpTuiWork(value, "guarded original", allocation.active ?? allocation);
      }
      return value;
    } catch (error) {
      return remember(error);
    }
  };
  const tsMethods = new Map(
    ["deleteFile", "writeFile", "createDirectory"].map((name) => [name, ts.sys[name]]),
  );
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, KEY),
    oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldCwd = Object.getOwnPropertyDescriptor(process, "cwd"),
    oldNow = Object.getOwnPropertyDescriptor(Date, "now");
  let clockOffset = 0;
  const oldTimers = new Map(
    ["setTimeout", "clearTimeout", "setInterval", "clearInterval"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const oldControl = new Map(
    ["exit", "kill"].map((name) => [name, Object.getOwnPropertyDescriptor(process, name)]),
  );
  const oldEnv = new Map(
    ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"].map((name) => [name, process.env[name]]),
  );
  allocation.originals = {
    oldControl,
    oldSymbol,
    oldFetch,
    oldCwd,
    oldNow,
    oldTimers,
    oldEnv,
    tsMethods,
  };
  const zero = { fs: 0, native: 0, imports: 0, compiler: 0, rawInput: 0, network: 0 };
  const audit = { ...zero },
    timers = new Map(),
    timerTokens = new WeakSet(),
    loaded = new Set(
      [...sourceLoadPins].map(([url, pin]) => {
        assert.equal(allowed.get(url), pin, "Previously compiled actual source pin changed");
        return url;
      }),
    ),
    wasmOperations = [];
  Object.assign(allocation, {
    allowed,
    runtimePins,
    sourceLoadPins,
    loaded,
    timers,
    wasmOperations,
  });
  const cacheReuse = loaded.size;
  t.diagnostic(
    "Actual fixed source module cache reused: " +
      cacheReuse +
      "; each source byte pin checked again, no reevaluation claim",
  );
  const frameRoot = await ownMcpTuiWork(
    mkdtemp(
      join(process.env.CODANT_MCP_TUI_EVIDENCE_ROOT ?? tmpdir(), "codant-ddd23-s6-ink-frames-"),
    ),
    "original frame directory creation",
    allocation,
  );
  allocation.frameRoot = frameRoot;
  t.diagnostic("Actual Root React19.3/Ink7.1.1 wx frames: " + frameRoot);
  let active,
    hook,
    wasmFetches = 0,
    uuidCount = 0;
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("S6 denied " + kind + ": " + detail);
  };
  const current = () =>
    checked(() => {
      assert.ok(active && !active.closed);
      return active;
    });
  // Forward through the current owner, so module caching cannot retain a prior closed fixture.
  const bridge =
    "const f=new Proxy({}, {get(_target,key){return globalThis[Symbol.for('codant.ddd23.s6-root-profile')][key];}});";
  const observe = (name, unit, exportName, captureArgs = false) =>
    bridge +
    "import {" +
    exportName +
    " as actual} from " +
    JSON.stringify(new URL(unit, tui).href) +
    ";export function " +
    exportName +
    "(...args){" +
    (captureArgs ? "f.current()." + name + "Args=args;" : "") +
    "const value=actual(...args);f.current()." +
    name +
    "=value;return value;}";
  const virtual = new Map([
    [
      "codant:mcp-tui-ink",
      'import {useEffect} from "react";' +
        bridge +
        "function capture(name,value){const ctx=f.current();ctx[name]=value;useEffect(()=>{ctx.subscriptions++;return()=>{ctx.subscriptions--;ctx[name]=undefined;};},[ctx]);}" +
        "export function useInput(value){capture('input',value);}export function usePaste(value){capture('paste',value);}" +
        "export function useWindowSize(){return f.current().size;}export function useCursor(){return f.current().cursor;}export function useIsScreenReaderEnabled(){return false;}",
    ],
    ["codant:mcp-tui-daemon", observe("daemon", "useDaemon.ts", "useDaemon")],
    [
      "codant:mcp-tui-bootstrap",
      bridge +
        "import {bootstrapDaemon as actual} from " +
        JSON.stringify(new URL("daemon-bootstrap.ts", tui).href) +
        ";export function bootstrapDaemon(...args){return f.checked(()=>actual(...args));}",
    ],
    ["codant:mcp-tui-input", observe("rootInput", "root-input.ts", "useRootInput", true)],
    ["codant:mcp-tui-panel", observe("skillPanel", "skill-panel.ts", "useSkillPanel")],
    ["codant:mcp-tui-management", observe("mcpPanel", "mcp-panel.ts", "useMcpPanel")],
    [
      "codant:mcp-tui-net",
      bridge +
        "export function createConnection(endpoint){return f.current().peer.connect(endpoint);}",
    ],
    ["codant:mcp-tui-crypto", bridge + "export function randomUUID(){return f.uuid();}"],
    [
      "codant:mcp-tui-probe",
      bridge +
        "export function daemonEndpoint(){return 'finite-mcp-endpoint';}export function pingDaemon(){return f.current().track(Promise.resolve({instanceId:'fixture-daemon'}));}",
    ],
    [
      "codant:mcp-tui-index",
      bridge + "export function scanWorkspaceFiles(){return f.deny('fs','workspace-scan');}",
    ],
    [
      "codant:mcp-tui-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export async function readFile(path){const value=f.current().images.get(path);if(!value)return f.deny('fs','readFile');return Buffer.from(value);}" +
        "export function writeFile(){return f.deny('fs','writeFile');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:mcp-tui-diff",
      bridge + "export function getWorkspaceDiff(){return f.deny('native','git');}",
    ],
    [
      "codant:mcp-tui-spawn",
      bridge + "export function ensureDaemon(){return f.deny('native','daemon-spawn');}",
    ],
    [
      "codant:mcp-tui-terminal",
      bridge + "export default function(){return f.deny('rawInput','terminal-size');}",
    ],
    [
      "codant:mcp-tui-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
    [
      "codant:mcp-tui-local-image",
      bridge +
        "export class LocalImageInputs { constructor(){return f.current().createImageInputs();} }",
    ],
    [
      "codant:mcp-tui-history-copy",
      bridge +
        "export function copyHistoryField(){return f.deny('native','unselected-history-copy');}",
    ],
  ]);
  virtual.set(
    "codant:mcp-tui-sandbox",
    "export {createSandboxClient} from " +
      JSON.stringify(new URL("packages/api/src/sandbox-client.ts", repo).href) +
      ";export {sandboxStatusParamsSchema,sandboxResourcesParamsSchema} from " +
      JSON.stringify(new URL("packages/api/src/sandbox-protocol.ts", repo).href) +
      ";",
  );
  const externals = new Map([
    ["react", pathToFileURL(cliRequire.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(cliRequire.resolve("react/jsx-runtime")).href],
    ["ink", pathToFileURL(cliRequire.resolve("ink")).href],
    ["string-width", pathToFileURL(cliRequire.resolve("string-width")).href],
    ["zod", zod + "index.js"],
  ]);
  const replacements = new Map([
    ["node:net", "codant:mcp-tui-net"],
    ["node:crypto", "codant:mcp-tui-crypto"],
    ["./file-index.js", "codant:mcp-tui-index"],
    ["@codant/api/client", "codant:mcp-tui-probe"],
    ["@codant/api/local-image-input", "codant:mcp-tui-local-image"],
    ["@codant/api/history-copy", "codant:mcp-tui-history-copy"],
    ["../daemon-spawn.js", "codant:mcp-tui-spawn"],
    ["./daemon-bootstrap.js", "codant:mcp-tui-bootstrap"],
    ["node:fs", "codant:mcp-tui-fs"],
    ["node:fs/promises", "codant:mcp-tui-fs"],
  ]);
  for (const [specifier, target] of Object.entries({ ...mcpTuiApiAliases, ...mcpTuiCoreAliases }))
    replacements.set(specifier, new URL(target, repo).href);
  replacements.set("@codant/api/sandbox", "codant:mcp-tui-sandbox");
  const pure = new Set([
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
  const forbidden = new Set([
    "net",
    "tls",
    "http",
    "https",
    "child_process",
    "sqlite",
    "koffi",
    "ws",
    "react-devtools-core",
  ]);
  const schedule = (kind, fn, delay = 0, ...args) =>
    checked(() => {
      assert.ok(kind === "Timeout" || kind === "Interval");
      assert.equal(typeof fn, "function");
      assert.ok(
        Number.isInteger(delay) &&
          ((delay >= 0 && delay <= 2000) || [4000, 5000, 8000, 30000, 600000].includes(delay)),
      );
      assert.ok(timers.size < 32);
      const timer = {
        kind,
        original: fn,
        fn: (...values) => checked(() => fn(...values)),
        delay,
        args,
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      };
      timerTokens.add(timer);
      timers.set(timer, timer);
      return timer;
    });
  const clearTimer = (timer) =>
    checked(() => {
      if (timer !== undefined && timer !== null) {
        assert.ok(timerTokens.has(timer));
        timers.delete(timer);
      }
    });
  for (const [name, descriptor] of oldControl)
    Object.defineProperty(process, name, {
      ...descriptor,
      value: () => deny("native", "process." + name),
    });
  Object.defineProperty(Date, "now", { ...oldNow, value: () => oldNow.value() + clockOffset });
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  process.env.NODE_ENV = "production";
  Reflect.deleteProperty(process.env, "FORCE_COLOR");
  Object.defineProperty(process, "cwd", { ...oldCwd, value: () => "D:/fixture/codant-project" });
  Object.defineProperty(globalThis, KEY, {
    configurable: true,
    value: {
      current,
      deny,
      checked,
      schedule,
      clear: clearTimer,
      uuid: () =>
        checked(() => {
          assert.ok(uuidCount < 128);
          return "77777777-7777-4777-8777-" + (++uuidCount).toString(16).padStart(12, "0");
        }),
    },
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (url, options) => {
      if (
        url !== yogaUri ||
        options?.credentials !== "same-origin" ||
        Reflect.ownKeys(options).length !== 1 ||
        wasmFetches !== 0
      )
        return deny("network", "outside embedded Yoga");
      wasmFetches++;
      const track = (operation) => {
        wasmOperations.push(operation);
        return ownMcpTuiWork(operation, "embedded Yoga", allocation);
      };
      return track(
        Promise.resolve({
          ok: true,
          arrayBuffer: () => track(Promise.resolve(Uint8Array.from(yogaBytes).buffer)),
        }),
      );
    },
  });
  for (const name of tsMethods.keys()) ts.sys[name] = () => deny("compiler", name);
  for (const kind of ["Timeout", "Interval"]) {
    Object.defineProperty(globalThis, "set" + kind, {
      ...oldTimers.get("set" + kind),
      value: (...args) => globalThis[KEY].schedule(kind, ...args),
    });
    Object.defineProperty(globalThis, "clear" + kind, {
      ...oldTimers.get("clear" + kind),
      value: (timer) => globalThis[KEY].clear(timer),
    });
  }
  allocation.hook = hook = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL ?? "";
      if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
      if (allowed.has(parent)) {
        if ([tui + "root.tsx", tui + "root-input.ts"].includes(parent) && specifier === "ink")
          return { url: "codant:mcp-tui-ink", shortCircuit: true };
        if (parent === tui + "root.tsx")
          for (const [name, url] of [
            ["./useDaemon.js", "codant:mcp-tui-daemon"],
            ["./useRootInput.js", "codant:mcp-tui-input"],
            ["./root-input.js", "codant:mcp-tui-input"],
            ["./skill-panel.js", "codant:mcp-tui-panel"],
            ["./mcp-panel.js", "codant:mcp-tui-management"],
          ])
            if (specifier === name) return { url, shortCircuit: true };
        if (replacements.has(specifier))
          return { url: replacements.get(specifier), shortCircuit: true };
        if (["node:path", "node:events"].includes(specifier)) return next(specifier, context);
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const base = new URL(specifier, parent).href.slice(0, -3),
            target = [base + ".ts", base + ".tsx"].find((url) => allowed.has(url));
          if (target) return { url: target, shortCircuit: true };
        }
        return deny("imports", "product " + specifier);
      }
      if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
      if (zodCode.has(parent)) {
        const url = new URL(specifier, parent).href;
        if (!zodCode.has(url)) return deny("imports", "zod escape");
        return { url, shortCircuit: true };
      }
      if (inRuntime(parent)) {
        const builtin = specifier.replace(/^node:/, "");
        if (builtin === "fs" || builtin === "fs/promises")
          return { url: "codant:mcp-tui-fs", shortCircuit: true };
        if (builtin === "tty") return { url: "codant:mcp-tui-tty", shortCircuit: true };
        if (specifier === "terminal-size")
          return { url: "codant:mcp-tui-terminal", shortCircuit: true };
        if (forbidden.has(builtin)) return deny("native", builtin);
        if (pure.has(builtin)) return next(specifier, context);
        const result = next(specifier, context);
        if (!inRuntime(result.url)) return deny("imports", "renderer escape " + result.url);
        return result;
      }
      const result = next(specifier, context);
      if (!allowed.has(result.url) && !inRuntime(result.url) && !zodCode.has(result.url))
        return deny("imports", "unreviewed closure " + result.url);
      return result;
    },
    load(url, context, next) {
      return checked(() => {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (allowed.has(url)) {
          const raw = readFileSync(new URL(url), "utf8");
          assert.equal(hash(raw), allowed.get(url));
          const output = ts.transpileModule(raw, {
            fileName: fileURLToPath(url),
            reportDiagnostics: true,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          assert.ok(
            !output.diagnostics?.some((value) => value.category === ts.DiagnosticCategory.Error),
          );
          assert.ok(sourceLoadPins.has(url) || sourceLoadPins.size < 225);
          sourceLoadPins.set(url, allowed.get(url));
          loaded.add(url);
          return { format: "module", source: output.outputText, shortCircuit: true };
        }
        if (zodCode.has(url))
          return { format: "module", source: zodCode.get(url), shortCircuit: true };
        if (inRuntime(url)) {
          const pin = runtimePins.get(url);
          assert.ok(pin, "Renderer source outside fixed cache manifest");
          assert.equal(hash(readFileSync(new URL(url))), pin);
        }
        return next(url, context);
      });
    },
  });
  const load = (url) => ownMcpTuiWork(import(url), "load:" + url, allocation);
  const React = await load("react"),
    ink = await load("ink"),
    { default: stringWidth } = await load("string-width");
  const connection = await load(new URL("connection.ts", tui).href);
  const methodOriginals = [];
  allocation.methodOriginals = methodOriginals;
  const { ImageDraft } = await load(new URL("image-draft.ts", tui).href);
  const observedMethods = ["connect", "call", "initialize", "busSubscribe"].map((name) => [
    connection.TuiDaemonClient.prototype,
    name,
  ]);
  observedMethods.push([ImageDraft.prototype, "drain"]);
  for (const [target, name] of observedMethods) {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    assert.equal(typeof descriptor?.value, "function");
    methodOriginals.push({ target, name, descriptor });
    Object.defineProperty(target, name, {
      ...descriptor,
      value: function (...args) {
        return checked(() => Reflect.apply(descriptor.value, this, args));
      },
    });
  }
  const imageDescriptor = Object.getOwnPropertyDescriptor(ImageDraft.prototype, "images");
  assert.equal(typeof imageDescriptor?.get, "function");
  methodOriginals.push({
    target: ImageDraft.prototype,
    name: "images",
    descriptor: imageDescriptor,
  });
  Object.defineProperty(ImageDraft.prototype, "images", {
    ...imageDescriptor,
    get: function () {
      const value = Reflect.apply(imageDescriptor.get, this, []);
      current().imageDraft = this;
      return value;
    },
  });
  const { Root } = await load(new URL("root.tsx", tui).href);
  const { CopyController } = await load(new URL("copy-controller.ts", tui).href);
  const { inputImageSchema } = await load(
    new URL("packages/api/src/image-input-protocol.ts", repo).href,
  );
  const protocol = await load(new URL("packages/api/src/protocol.ts", repo).href);
  await body({
    React,
    ink,
    Root,
    CopyController,
    inputImageSchema,
    protocol,
    mcpProtocol: await load(new URL("packages/api/src/mcp-protocol.ts", repo).href),
    mcpClient: await load(new URL("packages/api/src/mcp-client.ts", repo).href),
    loadActual(name) {
      return checked(() => {
        const url = new URL(name, tui).href;
        assert.ok(allowed.has(url) && url.startsWith(tui));
        return load(url);
      });
    },
    checked,
    assertionFailures,
    stringWidth,
    timers,
    loaded,
    cacheReuse,
    frameRoot,
    deny,
    own: ownMcpTuiWork,
    assertHealthy() {
      assert.equal(
        audit.fs + audit.native + audit.imports + audit.compiler + audit.rawInput + audit.network,
        0,
      );
      assert.deepEqual(assertionFailures, []);
    },
    setActive(value) {
      if (retainedFailure)
        throw new Error("Prior S6 failure retained; no next mount", {
          cause: retainedFailure.cause,
        });
      active = value;
      allocation.active = value;
      allocation.contexts.push(value);
    },
    advanceTime(ms) {
      return checked(() => {
        assert.ok(Number.isInteger(ms) && ms > 0 && ms <= 2000 && clockOffset + ms <= 60000);
        clockOffset += ms;
      });
    },
    uuidCount: () => uuidCount,
  });
  assert.ok(
    loaded.has(tui + "root.tsx") &&
      loaded.has(tui + "useDaemon.ts") &&
      loaded.has(tui + "connection.ts"),
  );
  const failures = [];
  allocation.hook = hook;
  assert.ok([...allocation.jobs.values()].every((row) => row.settled && !row.rejected));
  assert.ok(allocation.contexts.every((ctx) => ctx.closed));
  assert.ok(wasmOperations.every((original) => allocation.jobs.get(original)?.settled));
  await attempt(async () => {
    assert.equal(timers.size, 0);
    assert.deepEqual(audit, zero);
    assert.deepEqual(assertionFailures, []);
  }, failures);
  for (const { target, name, descriptor } of methodOriginals)
    await attempt(async () => Object.defineProperty(target, name, descriptor), failures);
  await attempt(async () => hook?.deregister(), failures);
  for (const [name, descriptor] of oldControl)
    await attempt(async () => Object.defineProperty(process, name, descriptor), failures);
  for (const [name, value] of tsMethods)
    await attempt(async () => {
      ts.sys[name] = value;
    }, failures);
  for (const [name, descriptor] of oldTimers)
    await attempt(async () => Object.defineProperty(globalThis, name, descriptor), failures);
  await attempt(async () => Object.defineProperty(process, "cwd", oldCwd), failures);
  await attempt(async () => Object.defineProperty(Date, "now", oldNow), failures);
  await attempt(async () => {
    if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
    else Reflect.deleteProperty(globalThis, "fetch");
  }, failures);
  await attempt(async () => {
    if (oldSymbol) Object.defineProperty(globalThis, KEY, oldSymbol);
    else Reflect.deleteProperty(globalThis, KEY);
  }, failures);
  for (const [name, value] of oldEnv)
    await attempt(async () => {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }, failures);
  if (failures.length)
    throw new AggregateError(failures, "S6 Root original restoration failed", {
      cause: failures[0],
    });
}

export async function withMcpTuiEnvironment(t, body) {
  if (retainedFailure)
    throw new Error("Prior S6 failure retained; no new environment", {
      cause: retainedFailure.cause,
    });
  assert.equal(allocation, undefined);
  allocation = { jobs: new Map(), contexts: [] };
  try {
    await runMcpTuiEnvironment(t, body);
    allocation = undefined;
  } catch (cause) {
    retainMcpTuiFailure(cause, allocation?.active);
    throw cause;
  }
}
