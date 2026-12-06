// DDD26 D NEW. Locked real renderer/compiler and actual source import allowlist.
import { fixtureEvidenceDirectory, fixtureEvidenceUrl } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { imageTuiFixturePins, imageTuiSourcePins } from "./image-tui-pins.mjs";
export const KEY = Symbol.for("codant.ddd26.image-root-profile");
const sourceLoadPins = new Map();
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
        timer = realTimeout(() => reject(new Error("DDD26 D finite observation deadline")), 3000);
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
export async function withImageTuiEnvironment(t, body) {
  const sourcePinEntries = Object.entries(imageTuiSourcePins);
  assert.ok(
    sourcePinEntries.length > 0 && sourcePinEntries.length <= 192,
    "DDD26 D source pins must be frozen before execution",
  );
  const fixturePinEntries = Object.entries(imageTuiFixturePins);
  assert.ok(
    fixturePinEntries.length > 0 && fixturePinEntries.length <= 12,
    "DDD26 D fixture pins must be frozen before execution",
  );
  for (const [name, pin] of fixturePinEntries) {
    assert.match(
      name,
      /^scripts\/test\/(?:image-tui\.test\.mjs|fixtures\/(?:image-(?:tui|runtime|session)-[a-z-]+|patch-runtime-ports)\.mjs)$/,
    );
    assert.match(pin, /^[a-f0-9]{64}$/);
    assert.equal(
      hash(readFileSync(new URL(name, repo), "utf8").replace(/\r\n?/g, "\n")),
      pin,
      name,
    );
  }
  const require = createRequire(new URL("packages/core/package.json", repo));
  const compilerFile =
    process.env.CODANT_DDD26_TYPESCRIPT_PATH ?? require.resolve("typescript/lib/typescript.js");
  const zod = new URL(
    "./",
    pathToFileURL(process.env.CODANT_DDD26_TUI_ZOD_ENTRY ?? require.resolve("zod")),
  ).href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  assert.equal(json(new URL("../package.json", pathToFileURL(compilerFile)).href).version, "5.9.3");

  assert.equal(
    hash(readFileSync(compilerFile)),
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
  );
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
    ["yoga-layout", "3.2.1"],
  ])
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  const reportBytes = readFileSync(new URL(runtime + "acquisition-report.json"));
  assert.equal(
    hash(reportBytes),
    "64900bfd477b365d0b964ecafb12edcab4321802560b9dee1a4a338f74c8eb02",
  );
  const report = JSON.parse(reportBytes.toString("utf8"));
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((value) => value.integrity === value.computedIntegrity));
  const packageRoots = report.packages.map((value) => runtime + "node_modules/" + value.name + "/");
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const runtimeManifestUrl = fixtureEvidenceUrl("CODANT_TEST_INK_RUNTIME_MANIFEST");
  const runtimeManifestBytes = readFileSync(new URL(runtimeManifestUrl));
  assert.equal(
    hash(runtimeManifestBytes),
    "ed1fea9fa9f1fc65773d97fd79e81cf68010cf742d0370c053f28dfc0f973931",
  );
  const runtimeManifest = JSON.parse(runtimeManifestBytes.toString("utf8"));
  assert.equal(runtimeManifest.files.length, 2321);
  const runtimePins = new Map(
    runtimeManifest.files.map((row) => {
      const url = new URL(row.path, runtime).href;
      assert.ok(inRuntime(url) && /\.(?:cjs|mjs|js|json)$/.test(url));
      assert.match(row.sha256, /^[a-f0-9]{64}$/);
      const bytes = readFileSync(new URL(url));
      assert.equal(bytes.length, row.bytes);
      assert.equal(hash(bytes), row.sha256);
      return [url, row.sha256];
    }),
  );
  assert.equal(runtimePins.size, 2321);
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
  const allowed = new Map(
    sourcePinEntries.map(([name, pin]) => {
      const url = new URL(name, repo).href;
      assert.match(pin, /^[a-f0-9]{64}$/);
      assert.equal(hash(readFileSync(new URL(url), "utf8").replace(/\r\n?/g, "\n")), pin, name);
      return [url, pin];
    }),
  );
  const ts = createRequire(import.meta.url)(compilerFile);
  const assertionFailures = [];
  const checked = (operation) => {
    const remember = (error) => {
      if (error?.name === "AssertionError" && !assertionFailures.includes(error))
        assertionFailures.push(error);
      throw error;
    };
    try {
      const value = operation();
      if (value && typeof value.then === "function")
        void value.then(undefined, (error) => {
          if (error?.name === "AssertionError" && !assertionFailures.includes(error))
            assertionFailures.push(error);
        });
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
  const oldEnv = new Map(
    ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"].map((name) => [name, process.env[name]]),
  );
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
  const cacheReuse = loaded.size;
  t.diagnostic(
    "Actual fixed source module cache reused: " +
      cacheReuse +
      "; each source byte pin checked again, no reevaluation claim",
  );
  const frameRoot = await mkdtemp(join(tmpdir(), "codant-ddd26-image-ink-frames-"));
  t.diagnostic("Actual Root React19.3/Ink7.1.1 wx frames: " + frameRoot);
  let hashes = 0;
  const finiteHash = (algorithm) =>
    checked(() => {
      assert.equal(algorithm, "sha256");
      assert.ok(++hashes <= 128);
      const original = createHash("sha256");
      let used = 0,
        finished = false;
      const handle = {
        update(value) {
          return checked(() => {
            assert.equal(finished, false);
            assert.ok(typeof value === "string" || ArrayBuffer.isView(value));
            used += typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
            assert.ok(used <= 64 * 1024 * 1024);
            original.update(value);
            return handle;
          });
        },
        digest(encoding) {
          return checked(() => {
            assert.equal(encoding, "hex");
            assert.equal(finished, false);
            finished = true;
            return original.digest("hex");
          });
        },
      };
      return handle;
    });
  let active,
    hook,
    failure,
    wasmFetches = 0,
    uuidCount = 0;
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("DDD26 D denied " + kind + ": " + detail);
  };
  const current = () =>
    checked(() => {
      assert.ok(active && !active.closed);
      return active;
    });
  // Forward through the current owner, so module caching cannot retain a prior closed fixture.
  const bridge =
    "const f=new Proxy({}, {get(_target,key){return globalThis[Symbol.for('codant.ddd26.image-root-profile')][key];}});";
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
      "codant:image-tui-ink",
      'import {useEffect} from "react";' +
        bridge +
        "function capture(name,value){const ctx=f.current();ctx[name]=value;useEffect(()=>{ctx.subscriptions++;return()=>{ctx.subscriptions--;ctx[name]=undefined;};},[ctx]);}" +
        "export function useInput(value){capture('input',value);}export function usePaste(value){capture('paste',value);}" +
        "export function useWindowSize(){return f.current().size;}export function useCursor(){return f.current().cursor;}export function useIsScreenReaderEnabled(){return false;}",
    ],
    ["codant:image-tui-daemon", observe("daemon", "useDaemon.ts", "useDaemon")],
    ["codant:image-tui-input", observe("rootInput", "root-input.ts", "useRootInput", true)],
    ["codant:image-tui-panel", observe("skillPanel", "skill-panel.ts", "useSkillPanel")],
    ["codant:image-tui-management", observe("mcpPanel", "mcp-panel.ts", "useMcpPanel")],
    [
      "codant:image-tui-net",
      bridge +
        "export function createConnection(endpoint){return f.current().peer.connect(endpoint);}",
    ],
    [
      "codant:image-tui-crypto",
      bridge +
        "export function randomUUID(){return f.uuid();}export function createHash(algorithm){return f.hash(algorithm);}",
    ],
    [
      "codant:image-tui-probe",
      bridge +
        "export function daemonEndpoint(){return 'finite-image-endpoint';}export function pingDaemon(){return f.current().track(Promise.resolve({instanceId:'fixture-daemon'}));}",
    ],
    [
      "codant:image-tui-index",
      bridge + "export function scanWorkspaceFiles(){return f.deny('fs','workspace-scan');}",
    ],
    [
      "codant:image-tui-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export function open(...args){return f.current().files.fs.open(...args);}export function lstat(...args){return f.current().files.fs.lstat(...args);}export function stat(...args){return f.current().files.fs.stat(...args);}export function realpath(...args){return f.current().files.fs.realpath(...args);}" +
        "export function readFile(){return f.deny('fs','readFile');}" +
        "export function writeFile(){return f.deny('fs','writeFile');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:image-tui-diff",
      bridge + "export function getWorkspaceDiff(){return f.deny('native','git');}",
    ],
    [
      "codant:image-tui-spawn",
      bridge + "export function ensureDaemon(){return f.deny('native','daemon-spawn');}",
    ],
    [
      "codant:image-tui-terminal",
      bridge + "export default function(){return f.deny('rawInput','terminal-size');}",
    ],
    [
      "codant:image-tui-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
    [
      "codant:image-tui-windows-program",
      bridge +
        'export async function resolveWindowsPowerShell(){f.current();return {executable:"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe",systemRoot:"C:\\\\Windows"};}',
    ],
    [
      "codant:image-tui-child",
      bridge +
        "export function spawn(...args){return f.current().clipboard.spawn(...args);}export function execFile(){return f.deny('native','execFile');}",
    ],
    [
      "codant:image-tui-path",
      bridge +
        "export const sep='/';export const posix=new Proxy({}, {get(_t,key){return f.path[key];}});" +
        "export const win32={join(...args){return f.win32.join(...args);},dirname(...args){return f.win32.dirname(...args);}};" +
        ["resolve", "relative", "join", "dirname", "basename", "extname", "isAbsolute", "normalize"]
          .map(
            (name) => "export function " + name + "(...args){return f.path." + name + "(...args);}",
          )
          .join(""),
    ],
    [
      "codant:image-tui-core-image",
      "export {ImageFiles} from " +
        JSON.stringify(new URL("packages/core/src/ant/image-files.ts", repo).href) +
        ";export {ClipboardImages,readClipboardImage} from " +
        JSON.stringify(new URL("packages/core/src/ant/image-clipboard.ts", repo).href) +
        ";export {imageCommandPath,readWorkspaceImage} from " +
        JSON.stringify(new URL("packages/core/src/ant/image-file-input.ts", repo).href) +
        ";",
    ],
    [
      "codant:image-tui-draft",
      bridge +
        "import {ImageDraft as Actual} from " +
        JSON.stringify(new URL("image-draft.ts", tui).href) +
        ";export const ImageDraft=new Proxy(Actual,{construct(target,args){const value=Reflect.construct(target,args);f.current().imageDraft=value;return value;}});",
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
    ["node:net", "codant:image-tui-net"],
    ["node:crypto", "codant:image-tui-crypto"],
    ["./file-index.js", "codant:image-tui-index"],
    ["@codant/api/client", "codant:image-tui-probe"],
    ["@codant/api/workspace-diff", "codant:image-tui-diff"],
    ["../daemon-spawn.js", "codant:image-tui-spawn"],
    ["node:fs", "codant:image-tui-fs"],
    ["node:fs/promises", "codant:image-tui-fs"],
    ["@codant/core/ant", "codant:image-tui-core-image"],
    ["node:path", "codant:image-tui-path"],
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
    "session-image-client",
    "session-input-protocol",
    "image-input-protocol",
    "local-image-input",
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
  const schedule = (kind, fn, delay = 0, ...args) =>
    checked(() => {
      assert.ok(kind === "Timeout" || kind === "Interval");
      assert.equal(typeof fn, "function");
      assert.ok(
        Number.isInteger(delay) &&
          ((delay >= 0 && delay <= 2000) ||
            [4000, 5000, 8000, 10000, 30000, 120000, 600000].includes(delay)),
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
    });
  const clearTimer = (timer) =>
    checked(() => {
      if (timer !== undefined && timer !== null) {
        assert.ok(timerTokens.has(timer));
        timers.delete(timer);
      }
    });
  try {
    Object.defineProperty(Date, "now", { ...oldNow, value: () => oldNow.value() + clockOffset });
    process.env.DEV = "false";
    process.env.NO_COLOR = "1";
    process.env.NODE_ENV = "production";
    Reflect.deleteProperty(process.env, "FORCE_COLOR");
    Object.defineProperty(process, "cwd", { ...oldCwd, value: () => "/image-session/work" });
    Object.defineProperty(globalThis, KEY, {
      configurable: true,
      value: {
        current,
        deny,
        checked,
        schedule,
        clear: clearTimer,
        hash: finiteHash,
        path: path.posix,
        win32: { join: path.win32.join, dirname: path.win32.dirname },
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
        value: (...args) => globalThis[KEY].schedule(kind, ...args),
      });
      Object.defineProperty(globalThis, "clear" + kind, {
        ...oldTimers.get("clear" + kind),
        value: (timer) => globalThis[KEY].clear(timer),
      });
    }
    hook = registerHooks({
      resolve(specifier, context, next) {
        const parent = context.parentURL ?? "";
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (allowed.has(parent)) {
          if (specifier === "../windows-powershell.js") {
            if (parent !== new URL("packages/core/src/ant/image-clipboard.ts", repo).href)
              return deny("native", "unexpected Windows system program importer");
            return { url: "codant:image-tui-windows-program", shortCircuit: true };
          }
          if ([tui + "root.tsx", tui + "root-input.ts"].includes(parent) && specifier === "ink")
            return { url: "codant:image-tui-ink", shortCircuit: true };
          if (parent === tui + "root.tsx")
            for (const [name, url] of [
              ["./useDaemon.js", "codant:image-tui-daemon"],
              ["./useRootInput.js", "codant:image-tui-input"],
              ["./root-input.js", "codant:image-tui-input"],
              ["./skill-panel.js", "codant:image-tui-panel"],
              ["./mcp-panel.js", "codant:image-tui-management"],
              ["./image-draft.js", "codant:image-tui-draft"],
            ])
              if (specifier === name) return { url, shortCircuit: true };
          if (replacements.has(specifier))
            return { url: replacements.get(specifier), shortCircuit: true };
          if (specifier === "node:child_process") {
            if (parent !== new URL("packages/core/src/ant/image-clipboard.ts", repo).href)
              return deny("native", "product child_process");
            return { url: "codant:image-tui-child", shortCircuit: true };
          }
          if (["node:events", "node:util", "node:string_decoder"].includes(specifier))
            return next(specifier, context);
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
            return { url: "codant:image-tui-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:image-tui-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:image-tui-terminal", shortCircuit: true };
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
            assert.equal(hash(raw.replace(/\r\n?/g, "\n")), allowed.get(url));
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
            assert.ok(sourceLoadPins.has(url) || sourceLoadPins.size < 192);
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
    const React = await import("react"),
      ink = await import("ink"),
      { default: stringWidth } = await import("string-width");
    const { Root } = await import(new URL("root.tsx", tui));
    const protocol = await import(new URL("packages/api/src/protocol.ts", repo));
    const initialization = await import(
      new URL("packages/api/src/protocol-initialization.ts", repo)
    );
    await body({
      React,
      ink,
      Root,
      protocol: Object.freeze({ ...protocol, EXEC_CAPABILITIES: initialization.EXEC_CAPABILITIES }),
      mcpProtocol: await import(new URL("packages/api/src/mcp-protocol.ts", repo)),
      mcpClient: await import(new URL("packages/api/src/mcp-client.ts", repo)),
      imageTransfer: await import(new URL("packages/api/src/session-input-transfer.ts", repo)),
      loadActual(name) {
        return checked(() => {
          const url = new URL(name, tui).href;
          assert.ok(allowed.has(url) && url.startsWith(tui));
          return import(url);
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
      setActive(value) {
        active = value;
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
  } catch (error) {
    failure = error;
  }
  const failures = [];
  await attempt(() => bounded(Promise.allSettled(wasmOperations)), failures);
  await attempt(async () => {
    assert.equal(timers.size, 0);
    assert.deepEqual(audit, zero);
    assert.deepEqual(assertionFailures, []);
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
      "DDD26 D Root body and original restoration failed",
      { cause: failure },
    );
  if (failure) throw failure;
  if (failures.length)
    throw new AggregateError(failures, "DDD26 D Root original restoration failed");
}
