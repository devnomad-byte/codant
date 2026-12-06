// DDD22 S6 NEW. Locked real renderer/compiler and actual source import allowlist.
import { fixtureDependencyRoot, fixtureEvidenceDirectory } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rootSourcePins } from "./skills-management-root-pins.mjs";
export const KEY = Symbol.for("codant.ddd22.s6-root-profile");
const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
export const tick = () => new Promise((resolve) => realImmediate(resolve));
export const attempt = async (fn, failures) => {
  try {
    await fn();
  } catch (error) {
    failures.push(error);
  }
};
export async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = realTimeout(() => reject(new Error("S6 finite observation deadline")), 3000);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repo = new URL("../../../", import.meta.url).href,
  tui = new URL("packages/cli/src/tui/", repo).href;
const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
const compiler = fixtureDependencyRoot("typescript").href;
const zod = fixtureDependencyRoot("zod").href;
export async function withSkillRootEnvironment(t, body) {
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  assert.equal(json(compiler + "package.json").version, "5.9.3");
  const compilerFile = compiler + "lib/typescript.js";
  assert.equal(
    hash(readFileSync(new URL(compilerFile))),
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
  );
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
    ["yoga-layout", "3.2.1"],
  ])
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((value) => value.integrity === value.computedIntegrity));
  const packageRoots = report.packages.map((value) => runtime + "node_modules/" + value.name + "/");
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const yogaSource = readFileSync(
    new URL(runtime + "node_modules/yoga-layout/dist/binaries/yoga-wasm-base64-esm.js"),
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
  assert.equal(json(zod + "package.json").version, "4.6.5");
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
  const ts = createRequire(import.meta.url)(fileURLToPath(compilerFile));
  const allowed = new Map(
    Object.entries(rootSourcePins).map(([name, pin]) => {
      const url = new URL(name, repo).href;
      assert.match(pin, /^[a-f0-9]{64}$/);
      assert.equal(hash(readFileSync(new URL(url))), pin, name);
      return [url, pin];
    }),
  );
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
  const oldEnv = new Map(
    ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"].map((name) => [name, process.env[name]]),
  );
  const zero = { fs: 0, native: 0, imports: 0, compiler: 0, rawInput: 0, network: 0 };
  const audit = { ...zero },
    timers = new Map(),
    timerTokens = new WeakSet(),
    loaded = new Set(),
    wasmOperations = [];
  const frameRoot = await mkdtemp(join(tmpdir(), "codant-ddd22-s6-ink-frames-"));
  t.diagnostic("Actual Root React19.3/Ink7.1.1 wx frames: " + frameRoot);
  let active,
    hook,
    failure,
    wasmFetches = 0,
    uuidCount = 0;
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("S6 denied " + kind + ": " + detail);
  };
  const current = () => {
    assert.ok(active && !active.closed);
    return active;
  };
  // Forward through the current owner, so module caching cannot retain a prior closed fixture.
  const bridge =
    "const f=new Proxy({}, {get(_target,key){return globalThis[Symbol.for('codant.ddd22.s6-root-profile')][key];}});";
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
      "codant:skills-ink",
      'import {useEffect} from "react";' +
        bridge +
        "function capture(name,value){const ctx=f.current();ctx[name]=value;useEffect(()=>{ctx.subscriptions++;return()=>{ctx.subscriptions--;ctx[name]=undefined;};},[ctx]);}" +
        "export function useInput(value){capture('input',value);}export function usePaste(value){capture('paste',value);}" +
        "export function useWindowSize(){return f.current().size;}export function useCursor(){return f.current().cursor;}export function useIsScreenReaderEnabled(){return false;}",
    ],
    ["codant:skills-daemon", observe("daemon", "useDaemon.ts", "useDaemon")],
    ["codant:skills-input", observe("rootInput", "root-input.ts", "useRootInput", true)],
    ["codant:skills-panel", observe("skillPanel", "skill-panel.ts", "useSkillPanel")],
    [
      "codant:skills-net",
      bridge +
        "export function createConnection(endpoint){return f.current().peer.connect(endpoint);}",
    ],
    ["codant:skills-crypto", bridge + "export function randomUUID(){return f.uuid();}"],
    [
      "codant:skills-probe",
      bridge +
        "export function daemonEndpoint(){return 'finite-skill-endpoint';}export function pingDaemon(){return f.current().track(Promise.resolve({instanceId:'fixture-daemon'}));}",
    ],
    [
      "codant:skills-index",
      bridge + "export function scanWorkspaceFiles(){return f.deny('fs','workspace-scan');}",
    ],
    [
      "codant:skills-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export async function readFile(path){const value=f.current().images.get(path);if(!value)return f.deny('fs','readFile');return Buffer.from(value);}" +
        "export function writeFile(){return f.deny('fs','writeFile');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:skills-diff",
      bridge + "export function getWorkspaceDiff(){return f.deny('native','git');}",
    ],
    [
      "codant:skills-spawn",
      bridge + "export function ensureDaemon(){return f.deny('native','daemon-spawn');}",
    ],
    [
      "codant:skills-terminal",
      bridge + "export default function(){return f.deny('rawInput','terminal-size');}",
    ],
    [
      "codant:skills-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
    [
      "codant:skills-clipboard",
      bridge + "export function readClipboardImage(){return f.deny('native','clipboard');}",
    ],
  ]);
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
    ["zod", zod + "index.js"],
  ]);
  const replacements = new Map([
    ["node:net", "codant:skills-net"],
    ["node:crypto", "codant:skills-crypto"],
    ["./file-index.js", "codant:skills-index"],
    ["@codant/api/client", "codant:skills-probe"],
    ["@codant/api/workspace-diff", "codant:skills-diff"],
    ["../daemon-spawn.js", "codant:skills-spawn"],
    ["node:fs", "codant:skills-fs"],
    ["node:fs/promises", "codant:skills-fs"],
    ["@codant/core/ant", "codant:skills-clipboard"],
    ["@codant/core/model", new URL("packages/core/src/model/image.ts", repo).href],
  ]);
  for (const name of [
    "protocol",
    "framing",
    "session-handshake",
    "skill-client",
    "skills-protocol",
    "mcp-client",
    "mcp-protocol",
  ])
    replacements.set("@codant/api/" + name, new URL("packages/api/src/" + name + ".ts", repo).href);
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
  try {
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
        uuid: () => {
          assert.ok(uuidCount < 128);
          return "77777777-7777-4777-8777-" + (++uuidCount).toString(16).padStart(12, "0");
        },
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
          operation.catch(() => {});
          return operation;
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
        value: (fn, delay = 0, ...args) => {
          assert.equal(typeof fn, "function");
          assert.ok(
            Number.isInteger(delay) &&
              ((delay >= 0 && delay <= 2000) || [4000, 5000, 8000, 30000, 600000].includes(delay)),
          );
          assert.ok(timers.size < 32);
          const timer = {
            kind,
            fn,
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
        },
      });
      Object.defineProperty(globalThis, "clear" + kind, {
        ...oldTimers.get("clear" + kind),
        value: (timer) => {
          if (timer !== undefined && timer !== null) {
            assert.ok(timerTokens.has(timer));
            timers.delete(timer);
          }
        },
      });
    }
    hook = registerHooks({
      resolve(specifier, context, next) {
        const parent = context.parentURL ?? "";
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (allowed.has(parent)) {
          if ([tui + "root.tsx", tui + "root-input.ts"].includes(parent) && specifier === "ink")
            return { url: "codant:skills-ink", shortCircuit: true };
          if (parent === tui + "root.tsx")
            for (const [name, url] of [
              ["./useDaemon.js", "codant:skills-daemon"],
              ["./useRootInput.js", "codant:skills-input"],
              ["./root-input.js", "codant:skills-input"],
              ["./skill-panel.js", "codant:skills-panel"],
            ])
              if (specifier === name) return { url, shortCircuit: true };
          if (replacements.has(specifier))
            return { url: replacements.get(specifier), shortCircuit: true };
          if (["node:path", "node:events"].includes(specifier)) return next(specifier, context);
          if (externals.has(specifier))
            return { url: externals.get(specifier), shortCircuit: true };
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
            return { url: "codant:skills-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:skills-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:skills-terminal", shortCircuit: true };
          if (forbidden.has(builtin)) return deny("native", builtin);
          if (pure.has(builtin)) return next(specifier, context);
          const result = next(specifier, context);
          if (!inRuntime(result.url)) return deny("imports", "renderer escape " + result.url);
          return result;
        }
        const result = next(specifier, context);
        if (result.url.startsWith(repo) && !allowed.has(result.url))
          return deny("imports", "unreviewed product " + result.url);
        return result;
      },
      load(url, context, next) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (allowed.has(url)) {
          loaded.add(url);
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
          return { format: "module", source: output.outputText, shortCircuit: true };
        }
        if (zodCode.has(url))
          return { format: "module", source: zodCode.get(url), shortCircuit: true };
        return next(url, context);
      },
    });
    const React = await import("react"),
      ink = await import("ink"),
      { default: stringWidth } = await import("string-width");
    const { Root } = await import(new URL("root.tsx", tui));
    const protocol = await import(new URL("packages/api/src/protocol.ts", repo));
    await body({
      React,
      ink,
      Root,
      protocol,
      stringWidth,
      timers,
      loaded,
      frameRoot,
      deny,
      setActive(value) {
        active = value;
      },
      advanceTime(ms) {
        assert.ok(Number.isInteger(ms) && ms > 0 && ms <= 2000 && clockOffset + ms <= 60000);
        clockOffset += ms;
      },
      uuidCount: () => uuidCount,
    });
    assert.ok(
      loaded.has(tui + "root.tsx") &&
        loaded.has(tui + "useDaemon.ts") &&
        loaded.has(tui + "connection.ts"),
    );
  } catch (error) {
    failure = error;
  }
  const failures = [];
  await attempt(() => bounded(Promise.allSettled(wasmOperations)), failures);
  await attempt(async () => {
    assert.equal(timers.size, 0);
    assert.deepEqual(audit, zero);
  }, failures);
  await attempt(async () => hook?.deregister(), failures);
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
  if (failure && failures.length)
    throw new AggregateError(
      [failure, ...failures],
      "S6 Root body and original restoration failed",
      { cause: failure },
    );
  if (failure) throw failure;
  if (failures.length) throw new AggregateError(failures, "S6 Root original restoration failed");
}
