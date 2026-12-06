import {
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
// DDD17 S2 only: actual panel hook, renderer and Root key branches.
// Root Ink hooks expose its original callback; native stdin parsing and S1 sync are outside scope.
// Trusted setup reads pinned tools/source; product IO is DENY. Only new dedicated wx TXT frames persist.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const KEY = Symbol.for("codant.ddd17.swarm-navigation-fixture");
const NOW = Date.UTC(2026, 9, 3, 0, 0, 0);
const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
const tick = () => new Promise((resolve) => realImmediate(resolve));
async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = realTimeout(() => reject(new Error("Navigation fixture deadline exceeded")), 3000);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}
const plain = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => plain(text).replace(/\s+/gu, "");

test("DDD17 S2 actual swarm navigation with isolated IO", async (t) => {
  const tui = new URL("../../packages/cli/src/tui/", import.meta.url).href;
  const repo = new URL("../../", import.meta.url).href;
  const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
  const compiler = fixtureDependencyRoot("typescript").href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  assert.equal(json(compiler + "package.json").version, "5.9.3");
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ])
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
  assert.equal(
    createHash("sha256").update(yogaSource).digest("hex"),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
    "Only the reviewed pinned Yoga binary source may supply embedded WASM",
  );
  const yogaPayload = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  );
  assert.ok(yogaPayload, "Pinned Yoga must contain its reviewed inline binary");
  const yogaUri = yogaPayload[1];
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(yogaBytes.subarray(0, 8).toString("hex"), "0061736d01000000");
  assert.equal(
    createHash("sha256").update(yogaBytes).digest("hex"),
    "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b",
  );
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const ts = createRequire(import.meta.url)(fileURLToPath(compiler + "lib/typescript.js"));
  const tsMethods = new Map(
    ["deleteFile", "writeFile", "createDirectory"].map((name) => [name, ts.sys[name]]),
  );
  const names = [
    "skill-browser",
    "skill-panel",
    "skill-view",
    "skill-commands",
    "mcp-actions",
    "mcp-browser",
    "mcp-commands",
    "mcp-detail",
    "mcp-panel",
    "mcp-view",
    "root",
    "swarm-panel",
    "swarm-view",
    "view",
    "draft-view",
    "approval",
    "composer",
    "layout",
    "conversation-view",
    "screen-text",
    "list-view",
    "relative-time",
    "transcript",
    "brand",
    "history-view",
    "memory-view",
    "daemon-messages",
    "daemon-draft",
    "messages",
    "mention",
    "init-prompt",
    "inventory-commands",
    "palette",
    "history-browser",
    "memory-browser",
    "root-memory-command",
    "memory-usage-command",
    "image-draft",
    "mention-suggestions",
    "workspace-diff-browser",
    "root-input",
    "network-commands",
    "sandbox-commands",
    "queue-mode",
    "queue-panel",
    "queue-originals",
    "scheduler-commands",
    "error-boundary",
    "computer-command",
    "use-copy",
    "copy-controller",
    "copy-source",
    "copy-command",
    "file-mention-syntax",
    "workspace-diff-actions",
    "mention-actions",
    "task-browser",
    "task-history-browser",
    "task-change-browser",
    "status-view",
    "workspace-diff-view",
    "image-draft-view",
    "mention-view",
    "queue-view",
    "copy-view",
    "computer-view",
    "task-view",
    "task-history-view",
    "task-change-view",
    "task-plans",
    "task-live-history",
    "plan-projection",
  ];
  const files = new Map(
    names.map((name) => [
      name,
      tui + name + (["root", "view", "approval", "error-boundary"].includes(name) ? ".tsx" : ".ts"),
    ]),
  );
  const mcpPins = new Map(
    [
      [
        "packages/cli/src/tui/skill-browser.ts",
        "eb0829a7c37b33c1cd5927ecc83bf75d68be3b152106ff3ef551b9ab3f98719b",
      ],
      [
        "packages/cli/src/tui/skill-panel.ts",
        "d2bd0050a0ab8a22859b9e9bdda6f2459ec794a6b26741ba6708762d165c7184",
      ],
      [
        "packages/cli/src/tui/skill-view.ts",
        "7e5b3bba1410721c5070050d5c2ce6bcc1f9744d8d2861e7811fb73896329d61",
      ],
      [
        "packages/cli/src/tui/skill-commands.ts",
        "2344eb5073d6d365f84f66b362c7d91da22d5aa89728ba2623c95b3a5aafa187",
      ],
      [
        "packages/cli/src/tui/mcp-actions.ts",
        "ad83a6d9904c090b0c0a522a85cc473e0792df5f2e8225d2a1de3a79203d3be5",
      ],
      [
        "packages/cli/src/tui/mcp-browser.ts",
        "d69223ccc3e7337fabe3241a360f307ee35e078bc72b9721d0ea6bead7a031a2",
      ],
      [
        "packages/cli/src/tui/mcp-commands.ts",
        "225345abd422e53a8de1a91580d810eda66afc127da748abb56836a1136e3a60",
      ],
      [
        "packages/cli/src/tui/mcp-detail.ts",
        "9f19a4311d21357230e32f1846b1f948d3446b712044fbc365bea3f81e50addf",
      ],
      [
        "packages/cli/src/tui/mcp-panel.ts",
        "b9f564e2031184caecdef8380078988a9bd9d195d6044de65e70432090e0f1d1",
      ],
      [
        "packages/cli/src/tui/mcp-view.ts",
        "7d17a963eb98954baab9524bc33e2c7988ab49e4c45c2c87987c29cc1d0356e1",
      ],
      [
        "packages/api/src/mcp-client.ts",
        "d585605fdf858cb3a953247296c59b1c68a84b6e9622e69580698d735b676722",
      ],
      [
        "packages/api/src/mcp-protocol.ts",
        "6bc97e5ffa5f8936f33aa8d527e225d010527872a29bb5606f2afc0162883a10",
      ],
    ].map(([name, pin]) => [new URL(name, repo).href, pin]),
  );
  for (const [url, pin] of mcpPins)
    assert.equal(
      createHash("sha256")
        .update(readFileSync(new URL(url)))
        .digest("hex"),
      pin,
    );
  for (const name of ["mcp-client", "mcp-protocol"])
    files.set(name, new URL("packages/api/src/" + name + ".ts", repo).href);
  // Current original Root/View leaves; unselected host actuators remain explicit DENY ports.
  for (const name of [
    "rules-command",
    "network-status-view",
    "sandbox-args",
    "sandbox-status-view",
    "task-target",
    "task-history-args",
    "task-change-args",
    "computer-command",
    "memory-usage",
  ])
    files.set("cli/" + name, new URL("packages/cli/src/" + name + ".ts", repo).href);
  const publicSources = new Map();
  for (const name of [
    "image-input-protocol",
    "workspace-diff-decoder",
    "command-rule-protocol",
    "daily-input-protocol",
    "session-queue-protocol",
    "session-queue-client",
    "task-history-protocol",
    "task-change-protocol",
    "workspace-diff-stats",
    "memory-usage-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "framing",
    "sandbox-protocol",
  ]) {
    const url = new URL("packages/api/src/" + name + ".ts", repo).href;
    files.set("api/" + name, url);
    publicSources.set("@codant/api/" + name, url);
  }
  for (const [name, source] of [
    ["workspace-diff", "context/workspace-diff-schema"],
    ["command-rules/schema", "sandbox/command-rule-schema"],
    ["file-attachment", "context/file-attachment-schema"],
    ["task-history", "context/task-history-schema"],
    ["task-change", "context/task-change-schema"],
    ["memory-usage", "context/memory-usage-schema"],
  ]) {
    const url = new URL("packages/core/src/" + source + ".ts", repo).href;
    files.set("core/" + name, url);
    publicSources.set("@codant/core/" + name, url);
  }
  publicSources.set("@codant/api/sandbox", files.get("api/sandbox-protocol"));
  const compiledSources = new Map(
    [...files.values()].map((url) => [url.replace(/\.tsx?$/u, ".js"), url]),
  );
  const allowed = new Set(files.values());
  const loaded = new Set();
  const zod = fixtureDependencyRoot("zod").href;
  const hash = (raw) => createHash("sha256").update(raw).digest("hex");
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

  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
    ["zod", zod + "index.js"],
  ]);
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, KEY);
  const oldNow = Object.getOwnPropertyDescriptor(Date, "now");
  const envKeys = ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"];
  const oldEnv = new Map(envKeys.map((name) => [name, process.env[name]]));
  const oldTimers = new Map(
    ["setTimeout", "clearTimeout", "setInterval", "clearInterval"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const zero = {
    fs: 0,
    native: 0,
    imports: 0,
    compiler: 0,
    rpc: 0,
    terminal: 0,
    rawInput: 0,
    network: 0,
  };
  const audit = { ...zero };
  const timers = new Map();
  const wasmOperations = [];
  let active,
    hook,
    frameRoot,
    bodyFailure,
    cleanupFailure,
    wasmFetches = 0;
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("Forbidden navigation fixture " + kind + ": " + detail);
  };
  const current = () => {
    assert.ok(active && !active.closed, "Only the active mounted fixture is usable");
    return active;
  };
  const sourceKey = "codant.ddd17.swarm-navigation-fixture";
  const bridge = "const f=globalThis[Symbol.for(" + JSON.stringify(sourceKey) + ")];";
  const virtual = new Map([
    [
      "codant:ddd17-s2-ink-hooks",
      'import {useEffect} from "react";' +
        bridge +
        "function capture(name,callback){const ctx=f.current();ctx[name]=callback;" +
        "useEffect(()=>{ctx.subscriptions++;return()=>{ctx.subscriptions--;ctx[name]=undefined;};},[ctx]);}" +
        "export function useInput(callback){capture('input',callback);}" +
        "export function usePaste(callback){capture('paste',callback);}" +
        "export function useWindowSize(){return f.current().size;}" +
        "export function useCursor(){return f.current().cursor;}" +
        "export function useIsScreenReaderEnabled(){return false;}",
    ],
    [
      "codant:ddd17-s2-controller",
      'import {useEffect} from "react";' +
        bridge +
        "export function useDaemon(){const ctx=f.current();" +
        "useEffect(()=>{ctx.subscriptions++;return()=>{ctx.subscriptions--;};},[ctx]);" +
        "return ctx.controller;}",
    ],
    [
      "codant:ddd17-s2-probe",
      bridge +
        "export function daemonEndpoint(){return 'fixture-endpoint';}" +
        "export function pingDaemon(){const ctx=f.current();ctx.probes++;" +
        "return ctx.track(Promise.resolve({instanceId:'fixture-instance'}));}",
    ],
    [
      "codant:ddd17-s2-images",
      bridge +
        `export class LocalImageInputs {
      hasActiveWork=false;
      readFile(){return f.deny("fs","image read");}
      readClipboard(){return f.deny("native","clipboard read");}
      readScreen(){return f.deny("native","screen capture");}
      screenTargets(){return f.deny("native","screen targets");}
      cancelScreen(){return f.deny("native","screen cancel");}
      constructor(){this.owner=f.current();}
      async drain(){this.owner.imageDrains++;return [];}
    }`,
    ],
    [
      "codant:ddd17-s2-history-copy",
      bridge + 'export const copyHistoryField=()=>f.deny("rpc","history copy");',
    ],
    [
      "codant:ddd17-s2-unused-task-schema",
      bridge +
        'export const taskInspectParamsSchema={parse:()=>f.deny("rpc","unselected task slash parser")};',
    ],
    [
      "codant:ddd17-s2-crypto",
      bridge + 'export const randomUUID=()=>f.deny("rpc","unselected mutation UUID");',
    ],
    [
      "codant:ddd17-s2-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}" +
        "export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export function readFile(){return f.deny('fs','readFile');}" +
        "export function writeFile(){return f.deny('fs','writeFile');}" +
        "export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:ddd17-s2-model",
      bridge + "export function inferImageMime(){return f.deny('native','model/image boundary');}",
    ],
    [
      "codant:ddd17-s2-diff",
      bridge + "export function getWorkspaceDiff(){return f.deny('native','git/diff execution');}",
    ],
    [
      "codant:ddd17-s2-terminal",
      bridge + "export default function(){return f.deny('terminal','terminal-size');}",
    ],
    [
      "codant:ddd17-s2-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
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
  const ant = (id, caste = "worker", status = "running", detail = "固定动作") => ({
    id,
    caste,
    status,
    depth: 1,
    agentPath: "/fixture/" + id,
    spawnedAt: NOW - 240000,
    lastActiveAt: NOW - 60000,
    detail,
  });
  const interleaved = () => ({
    seq: 10,
    loaded: true,
    ants: [
      ant("worker-first"),
      ant("queen-second", "queen", "pending-init"),
      ant("worker-third", "worker", "completed"),
      ant("soldier-fourth", "soldier", "interrupted"),
      ant("queen-fifth", "queen", "shutdown"),
    ],
    tasks: [
      { id: "task-one", title: "首张真实任务", status: "queued" },
      {
        id: "task-two",
        title: "第二张真实任务",
        status: "running",
        claimedBy: "worker-third",
      },
    ],
    pheromones: [{ taskId: "task-two", type: "trail", effective: 12.5, count: 3 }],
  });
  try {
    Object.assign(process.env, {
      DEV: "false",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      NODE_ENV: "production",
    });
    Object.defineProperty(globalThis, KEY, {
      configurable: true,
      value: { current, deny },
    });
    Object.defineProperty(Date, "now", { ...oldNow, value: () => NOW });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (url, options) => {
        // Pinned Yoga ya() fetches H even for its inline data URI. This returns
        // only those verified bytes in memory; no host fetch or filesystem fallback exists.
        if (
          url !== yogaUri ||
          options === null ||
          typeof options !== "object" ||
          Reflect.ownKeys(options).length !== 1 ||
          options.credentials !== "same-origin" ||
          wasmFetches !== 0
        )
          return deny("network", "fetch outside the single pinned embedded WASM load");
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
    for (const name of tsMethods.keys()) ts.sys[name] = () => deny("compiler", name);
    const schedule = (kind, fn, delay = 0, ...args) => {
      assert.equal(typeof fn, "function");
      assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 30000 && timers.size < 8);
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
      timers.set(timer, timer);
      return timer;
    };
    for (const kind of ["Timeout", "Interval"]) {
      Object.defineProperty(globalThis, "set" + kind, {
        ...oldTimers.get("set" + kind),
        value: (...args) => schedule(kind, ...args),
      });
      Object.defineProperty(globalThis, "clear" + kind, {
        ...oldTimers.get("clear" + kind),
        value: (timer) => {
          if (timer !== undefined && timer !== null) {
            assert.ok(timers.has(timer), "Only owned timers may be cleared");
            timers.delete(timer);
          }
        },
      });
    }
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? "";
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (zodCode.has(parent)) {
          const target = new URL(specifier, parent).href;
          if (zodCode.has(target)) return { url: target, shortCircuit: true };
          return deny("imports", "unreviewed Zod import");
        }
        if ([files.get("root"), files.get("root-input")].includes(parent) && specifier === "ink")
          return { url: "codant:ddd17-s2-ink-hooks", shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (allowed.has(parent)) {
          const replacements = new Map([
            ["./useDaemon.js", "codant:ddd17-s2-controller"],
            ["@codant/api/local-image-input", "codant:ddd17-s2-images"],
            ["@codant/api/history-copy", "codant:ddd17-s2-history-copy"],
            ["@codant/api/protocol", "codant:ddd17-s2-unused-task-schema"],
            ["node:crypto", "codant:ddd17-s2-crypto"],
            ["@codant/api/client", "codant:ddd17-s2-probe"],
            ["@codant/api/mcp-client", files.get("mcp-client")],
            ["@codant/api/mcp-protocol", files.get("mcp-protocol")],
            ["@codant/core/model", "codant:ddd17-s2-model"],
            ["@codant/api/workspace-diff", "codant:ddd17-s2-diff"],
            ["node:fs", "codant:ddd17-s2-fs"],
            ["node:fs/promises", "codant:ddd17-s2-fs"],
          ]);
          const replacement = replacements.get(specifier) ?? publicSources.get(specifier);
          if (replacement) return { url: replacement, shortCircuit: true };
          if (specifier === "node:path") return nextResolve(specifier, context);
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const target = compiledSources.get(new URL(specifier, parent).href);
            if (target) return { url: target, shortCircuit: true };
          }
          return deny("imports", "product: " + specifier);
        }
        if (inRuntime(parent)) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:ddd17-s2-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:ddd17-s2-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:ddd17-s2-terminal", shortCircuit: true };
          if (forbidden.has(builtin)) return deny("native", "runtime import: " + specifier);
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports", "runtime escape: " + resolved.url);
          return resolved;
        }
        const resolved = nextResolve(specifier, context);
        if (resolved.url.startsWith(repo) && !allowed.has(resolved.url))
          return deny("imports", "unreviewed product source: " + resolved.url);
        return resolved;
      },
      load(url, context, nextLoad) {
        if (zodCode.has(url))
          return { format: "module", source: zodCode.get(url), shortCircuit: true };
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (allowed.has(url)) {
          if (mcpPins.has(url))
            assert.equal(
              createHash("sha256")
                .update(readFileSync(new URL(url)))
                .digest("hex"),
              mcpPins.get(url),
            );
          loaded.add(url);
          const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
            fileName: fileURLToPath(url),
            reportDiagnostics: true,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          assert.ok(
            !result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error),
          );
          return { format: "module", source: result.outputText, shortCircuit: true };
        }
        if (url.startsWith(runtime + "node_modules/") && !inRuntime(url))
          return deny("imports", "unlocked rendering module");
        return nextLoad(url, context);
      },
    });
    const { createElement } = await import("react");
    const { render } = await import("ink");
    const { default: stringWidth } = await import("string-width");
    const { useSwarmPanel } = await import("../../packages/cli/src/tui/swarm-panel.ts");
    const { TuiView, fitScreenModel, draftTextWidth } =
      await import("../../packages/cli/src/tui/view.tsx");
    const { computeLayout } = await import("../../packages/cli/src/tui/layout.ts");
    const { Composer } = await import("../../packages/cli/src/tui/composer.ts");
    const { Root } = await import("../../packages/cli/src/tui/root.tsx");
    const { CopyController } = await import("../../packages/cli/src/tui/copy-controller.ts");
    frameRoot = await mkdtemp(join(tmpdir(), "codant-ddd17-navigation-frames-"));
    t.diagnostic("Preserved dedicated mounted Ink frames: " + frameRoot);

    async function mounted(kind, swarm, body) {
      const ctx = {
        kind,
        swarm,
        size: { columns: 120, rows: 40 },
        chunks: [],
        errors: [],
        operations: [],
        exits: [],
        fatals: [],
        responses: [],
        refreshes: 0,
        probes: 0,
        scans: 0,
        taskReads: [],
        capturedTasks: new Map(),
        imageDrains: 0,
        copyCloses: 0,
        computerCloses: 0,
        keystrokes: 0,
        subscriptions: 0,
        closed: false,
        exitConfirm: false,
        closing: { current: false },
        cursor: {
          setCursorPosition: (position) => {
            ctx.cursorPosition = position;
          },
        },
      };
      active = ctx;
      ctx.track = (operation) => {
        ctx.operations.push(operation);
        operation.catch(() => {});
        return operation;
      };
      const refresh = () => {
        assert.ok(!ctx.closed, "No refresh may start after unmount");
        ctx.refreshes++;
        return ctx.track(Promise.resolve());
      };
      const forbiddenController = (method) => () => deny("rpc", method);
      const unsupportedMcp = createUnsupportedMcpFacade(forbiddenController("mcp"));
      const unsupportedSkills = createUnsupportedSkillsPorts(forbiddenController("skills"));
      ctx.controller = {
        state: {
          status: "connected",
          model: "fixture-model",
          sessionId: "fixture-session",
          permissionMode: "confirm",
          busy: false,
          phase: undefined,
          contextRatio: undefined,
          reconnectAttempt: 0,
          elapsedMs: 0,
          usageTotals: { input: 0, output: 0, turns: 0 },
        },
        swarm,
        approval: undefined,
        refreshSwarm: refresh,
        noteKeystroke: () => {
          ctx.keystrokes++;
        },
        respondApproval: (decision) => {
          assert.ok(!ctx.closed && ctx.controller.approval);
          ctx.responses.push({ id: ctx.controller.approval.approvalId, decision });
        },
        history: Object.fromEntries(
          ["catalog", "open", "read", "close"].map((name) => [
            name,
            forbiddenController("history/" + name),
          ]),
        ),
        scheduler: {
          status: () =>
            ctx.track(
              Promise.resolve({
                source: "runtime",
                enabled: true,
                maxParallelAnts: 1,
                maxTurnsPerSubtask: 1,
                thresholdPersist: false,
                stopped: false,
                failed: false,
                observedAt: NOW,
                threshold: {
                  loaded: true,
                  source: "fixture",
                  unsaved: false,
                  pendingSaves: 0,
                  saveFailed: false,
                },
              }),
            ),
          inspect: ({ taskId, ...extra }) => {
            assert.deepEqual(extra, {});
            assert.equal(typeof taskId, "string");
            ctx.taskReads.push(taskId);
            const task = ctx.swarm.tasks.find((item) => item.id === taskId);
            const prefix = {
              source: "task-store-journal",
              version: 1,
              throughSeq: ctx.swarm.seq,
              fingerprint: "1".repeat(64),
            };
            if (!task)
              return ctx.track(
                Promise.resolve({
                  status: "not-found",
                  ...prefix,
                  reason: "固定查询水位未找到任务",
                }),
              );
            ctx.capturedTasks.set(taskId, structuredClone(task));
            return ctx.track(
              Promise.resolve({
                status: "found",
                ...prefix,
                task: {
                  id: task.id,
                  rootTaskId: task.id,
                  status: task.status,
                  createdAt: NOW,
                  updatedAt: NOW,
                  titlePreview: task.title,
                  acceptancePreview: "固定验收",
                  logicalTaskId: task.id,
                  attempt: 0,
                  effective: true,
                },
                children: [],
                childrenComplete: true,
                fullTaskCursor: "fixture-fields",
                effectiveDependencies: [],
                dependenciesComplete: true,
                dependencyCount: 0,
                budget: {
                  state: "uninitialized",
                  rootId: taskId,
                  source: "root-token-budget",
                  version: 1,
                },
                live: { source: "cold-unknown", observedAt: NOW, owned: false },
                latestDecisions: ["queue", "file", "threshold", "budget"].map((category) => ({
                  category,
                  state: "unknown",
                  reason: "固定夹具未记录决定",
                })),
              }),
            );
          },
          evidence: ({ taskId, cursor }) => {
            assert.equal(cursor, "fixture-fields");
            const task = ctx.capturedTasks.get(taskId);
            assert.ok(task);
            const text = JSON.stringify(task, null, 2);
            return ctx.track(
              Promise.resolve({
                status: "found",
                source: "task-store-journal",
                version: 1,
                throughSeq: ctx.swarm.seq,
                fingerprint: "1".repeat(64),
                taskId,
                rootId: taskId,
                projectionVersion: 1,
                completePage: true,
                data: [
                  {
                    journalSeq: 1,
                    factIndex: 0,
                    recordedAt: NOW,
                    command: "task.create",
                    ownerTaskId: taskId,
                    source: "task.create",
                    version: 1,
                    complete: true,
                    recordDigest: createHash("sha256").update(text).digest("hex"),
                    offset: 0,
                    endOffset: text.length,
                    recordLength: text.length,
                    fragmentComplete: true,
                    text,
                  },
                ],
              }),
            );
          },
          catalog: forbiddenController("task.catalog"),
          history: forbiddenController("task.history"),
          changeList: forbiddenController("task.changeList"),
          changeRead: forbiddenController("task.changeRead"),
        },
        inputQueue: {
          supported: false,
          state: { phase: "unsupported" },
          capture: forbiddenController("queue.capture"),
          check: forbiddenController("queue.check"),
        },
        durableInputs: { list: forbiddenController("draft.list") },
        workspaceDiff: {
          owner: {},
          supported: false,
          isCurrent: () => !ctx.closed,
          query: forbiddenController("diff.query"),
        },
        fileSuggestions: {
          owner: {},
          supported: true,
          isCurrent: () => !ctx.closed,
          query: ({ query, revision, cursor }) => {
            assert.equal(query, "src");
            assert.equal(cursor, undefined);
            assert.ok(Number.isSafeInteger(revision));
            ctx.scans++;
            return ctx.track(
              Promise.resolve({
                revision,
                items: Array.from({ length: 12 }, (_, i) => ({
                  path: "src/fixture-" + i + ".ts",
                  kind: "file",
                })),
                sessionId: "fixture-session",
                queryId: "11111111-1111-4111-8111-111111111111",
                visitedEntries: 12,
                accountedPathBytes: 200,
                scanMilliseconds: 0,
                excludedDirectoryNames: [],
                excludesHostDataRoots: true,
                complete: true,
                reasons: [],
              }),
            );
          },
        },
        computer: {
          state: { phase: "idle" },
          command: forbiddenController("computer.command"),
          close: () => {
            ctx.computerCloses++;
            return ctx.track(Promise.resolve());
          },
        },
        mcp: unsupportedMcp,
        skills: unsupportedSkills.skills,
        submitSkill: unsupportedSkills.submitSkill,
        memory: Object.fromEntries(
          ["catalog", "read"].map((name) => [name, forbiddenController("memory/" + name)]),
        ),
      };
      for (const method of [
        "submit",
        "exitSession",
        "resumeSession",
        "newSession",
        "setMode",
        "compactNow",
        "contextBreakdown",
        "refresh",
        "memorySave",
        "mcpStatus",
        "skillsList",
        "antMessage",
        "memoryRollback",
        "memorySet",
        "memoryForget",
        "interruptTurn",
      ])
        ctx.controller[method] = forbiddenController(method);
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          return deny("rawInput", "setRawMode");
        },
      });
      const memoryStream = (chunks, isOutput) =>
        Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              const text = String(chunk);
              chunks.push(text);
              // Ink 7.1.1 debug onRender writes one entire frame per write.
              if (isOutput && text.trim()) ctx.lastFrame = text;
              done();
            },
          }),
          { columns: 120, rows: 40, isTTY: false },
        );
      const output = memoryStream(ctx.chunks, true);
      const stderr = memoryStream(ctx.errors, false);
      const composer = new Composer("");
      ctx.copy = new CopyController({
        copy: forbiddenController("clipboard.copy"),
        close: () => {
          ctx.copyCloses++;
          return ctx.track(Promise.resolve());
        },
      });
      function Harness() {
        ctx.panel = useSwarmPanel(ctx.swarm, refresh, ctx.controller.scheduler);
        const layout = computeLayout({ ...ctx.size, hasMessages: true });
        const width = draftTextWidth(layout.usableColumns);
        ctx.props = {
          layout,
          ascii: true,
          accent: undefined,
          brandFrame: 0,
          cwd: "fixture",
          version: "fixture",
          probe: { status: "ok", instanceId: "fixture" },
          daemon: ctx.controller.state,
          messages: [{ id: 1, kind: "user", text: "导航验证", at: new Date(NOW) }],
          messageScroll: 0,
          draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
          cursorVisual: composer.cursorVisual(width),
          pasteMode: false,
          mentionPanel: undefined,
          approval: ctx.controller.approval,
          helpOpen: false,
          helpScroll: 0,
          statusOpen: false,
          contextOpen: false,
          compactCount: undefined,
          contextData: undefined,
          memoryOpen: false,
          sessionsOpen: false,
          sessionList: [],
          sessionCursor: 0,
          swarm: ctx.swarm,
          ...ctx.panel.props,
          exitConfirm: ctx.exitConfirm,
          screenReader: false,
        };
        ctx.model = fitScreenModel(ctx.props);
        return createElement(TuiView, { model: ctx.model, accent: undefined });
      }
      const node = () =>
        kind === "root"
          ? createElement(Root, {
              copy: ctx.copy,
              options: { ascii: true, animation: false, mode: "confirm", continueLast: false },
              version: "fixture",
              cwd: () => "fixture",
              closing: ctx.closing,
              onExit: (code) => ctx.exits.push(code),
              onFatal: (error) => ctx.fatals.push(error),
            })
          : createElement(Harness);
      let app, failure;
      ctx.flush = async () => {
        await bounded(app.waitUntilRenderFlush());
        await tick();
        assert.deepEqual(ctx.fatals, []);
      };
      ctx.settle = async () => {
        for (let step = 0; step < 3; step++) await ctx.flush();
      };
      ctx.rerender = async () => {
        output.columns = ctx.size.columns;
        output.rows = ctx.size.rows;
        app.rerender(node());
        await ctx.settle();
      };
      ctx.resize = async (columns, rows = 40) => {
        ctx.size = { columns, rows };
        await ctx.rerender();
      };
      ctx.replace = async (next) => {
        ctx.swarm = next;
        ctx.controller.swarm = next;
        await ctx.rerender();
      };
      ctx.key = async (text = "", key = {}, model) => {
        if (kind === "root") {
          assert.equal(typeof ctx.input, "function");
          ctx.input(text, key);
        } else ctx.panel.handleKey(text, key, model ?? ctx.model);
        await ctx.settle();
      };
      ctx.text = () => plain(ctx.lastFrame ?? "");
      ctx.expect = (expected, absent = []) => {
        const frame = ctx.text();
        assert.ok(frame.trim(), "Actual mounted Ink must produce a complete frame");
        for (const text of expected)
          assert.ok(compact(frame).includes(compact(text)), "Frame missing: " + text);
        for (const text of absent)
          assert.ok(!compact(frame).includes(compact(text)), "Unexpected frame content: " + text);
        assert.ok(frame.split("\n").length <= ctx.size.rows - 1, "Frame height bound");
        assert.ok(
          frame.split("\n").every((line) => stringWidth(line) <= ctx.size.columns - 1),
          "Frame display width bound",
        );
        return frame;
      };
      ctx.frame = async (name, expected, absent = []) => {
        await ctx.settle();
        const frame = ctx.expect(expected, absent);
        assert.match(name, /^[a-z0-9-]+$/);
        const path = join(frameRoot, name + ".txt");
        const rel = relative(frameRoot, path);
        assert.ok(rel && !rel.startsWith("..") && !rel.includes(":"));
        await writeFile(path, ctx.lastFrame, { flag: "wx" });
        return frame;
      };
      ctx.close = async () => {
        if (ctx.closed) return;
        ctx.closed = true;
        ctx.closing.current = true;
        const before = ctx.refreshes;
        const errors = [];
        const attempt = async (operation) => {
          try {
            await operation();
          } catch (error) {
            errors.push(error);
          }
        };
        let exited;
        await attempt(async () => {
          exited = app.waitUntilExit();
          app.unmount();
        });
        await attempt(() => (ctx.copyCloses === 0 ? ctx.copy.close() : undefined));
        await attempt(() => bounded(Promise.allSettled(ctx.operations)));
        for (let step = 0; step < 8; step++) await tick();
        if (exited) await attempt(() => bounded(exited));
        await attempt(async () => {
          assert.equal(ctx.refreshes, before, "No request may start after unmount");
          assert.equal(ctx.subscriptions, 0, "Owned hook subscriptions must close");
          assert.equal(ctx.input, undefined);
          assert.equal(ctx.paste, undefined);
          assert.equal(ctx.cursorPosition, undefined);
          assert.equal(timers.size, 0, "No owned product or Ink timer may remain");
          assert.equal(ctx.errors.join(""), "");
          assert.deepEqual(ctx.fatals, []);
          assert.equal(ctx.copyCloses, 1, "Original copy owner closes once");
          if (kind === "root") assert.equal(ctx.imageDrains, 1, "Original image owner drains once");
          assert.deepEqual(audit, zero);
        });
        // These are owned in-memory streams; no filesystem cleanup or delete exists.
        input.destroy();
        output.destroy();
        stderr.destroy();
        active = undefined;
        if (errors.length) throw new AggregateError(errors, "Navigation fixture settlement failed");
      };
      try {
        app = render(node(), {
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
        });
        await ctx.settle();
        await body(ctx);
      } catch (error) {
        failure = error;
      } finally {
        try {
          await ctx.close();
        } catch (error) {
          failure = failure
            ? new AggregateError([failure, error], "Body and settlement failed")
            : error;
        }
      }
      if (failure) throw failure;
    }

    await t.test(
      "grouped IDs survive regroup/reorder/removal and Enter requires the visible current item",
      () =>
        mounted("panel", interleaved(), async (ctx) => {
          ctx.panel.openPanel();
          await ctx.settle();
          assert.equal(ctx.refreshes, 1);
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "worker-third");
          assert.deepEqual(ctx.model.swarmSelection, { kind: "ant", id: "worker-third" });
          await ctx.frame("01-grouped-selection", ["▶ ○ completed · worker-third", "worker × 2"]);
          await ctx.key("", { return: true });
          ctx.expect(
            ["蚁群 · 详情", "路径：/fixture/worker-third"],
            ["路径：/fixture/queen-second"],
          );
          await ctx.key("", { escape: true });
          await ctx.key("m");
          assert.equal(ctx.panel.props.swarmGroup, "status");
          assert.equal(ctx.panel.props.swarmSelectedId, "worker-third");
          await ctx.key("", { upArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "queen-second");
          await ctx.key("m");
          assert.equal(ctx.panel.props.swarmSelectedId, "queen-second");
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "queen-fifth");
          const original = ctx.swarm;
          await ctx.replace({ ...original, seq: 11, ants: [...original.ants].reverse() });
          assert.equal(ctx.panel.props.swarmSelectedId, "queen-fifth");
          await ctx.replace({
            ...ctx.swarm,
            seq: 12,
            ants: ctx.swarm.ants.filter((item) => item.id !== "queen-fifth"),
          });
          assert.equal(ctx.panel.props.swarmSelectedId, "soldier-fourth");
          await ctx.replace({
            ...ctx.swarm,
            seq: 13,
            ants: [original.ants[4], ...ctx.swarm.ants],
          });
          assert.equal(
            ctx.panel.props.swarmSelectedId,
            "soldier-fourth",
            "Reappearing deleted ID cannot take selection back",
          );
          const many = Array.from({ length: 100 }, (_, i) =>
            ant("ant-" + String(i).padStart(3, "0"), i % 2 ? "queen" : "worker"),
          );
          await ctx.replace({
            ...ctx.swarm,
            seq: 14,
            ants: many,
            tasks: [
              { id: "ant-002", title: "相同ID的真实任务", status: "blocked" },
              original.tasks[1],
            ],
          });
          await ctx.key("", { end: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "ant-099");
          assert.deepEqual(ctx.model.swarmSelection, { kind: "ant", id: "ant-099" });
          await ctx.frame("02-rear-selection", ["▶ ● running · ant-099"]);
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "ant-099");
          await ctx.key("", { home: true });
          await ctx.key("", { upArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "ant-000");
          const oldModel = ctx.model;
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, "ant-002");
          await ctx.key("", { return: true }, oldModel);
          assert.equal(ctx.panel.props.swarmDetail, undefined, "Old selection model refused");
          ctx.controller.approval = { tool: "fixture-only", path: "memory://hidden" };
          await ctx.rerender();
          assert.equal(ctx.model.swarmSelection, undefined);
          ctx.expect(["待审批"], ["▶ ● running"]);
          await ctx.key("", { return: true });
          assert.equal(ctx.panel.props.swarmDetail, undefined, "Actually hidden selection refused");
          ctx.controller.approval = undefined;
          await ctx.rerender();
          const antModel = ctx.model;
          await ctx.key("", { tab: true });
          assert.deepEqual(ctx.model.swarmSelection, { kind: "task", id: "ant-002" });
          await ctx.key("", { return: true }, antModel);
          assert.equal(ctx.panel.props.swarmDetail, undefined, "Same ID from another view refused");
          await ctx.key("", { return: true });
          ctx.expect(["相同ID的真实任务", "状态：blocked"]);
          await ctx.key("", { escape: true });
          await ctx.key("", { tab: true });
          assert.equal(
            ctx.panel.props.swarmSelectedId,
            "ant-002",
            "Main and matrix selection are independent",
          );
        }),
    );

    await t.test(
      "Unicode summaries fit, matrix facts are labeled and real detail viewports reach their tail",
      () =>
        mounted("panel", interleaved(), async (ctx) => {
          const statuses = [
            "running",
            "interrupted",
            "completed",
            "failed",
            "pending-init",
            "shutdown",
          ];
          const longAction = "界🐜e\u0301 长动作\n".repeat(180) + "动作末尾唯一标记";
          const ants = statuses.map((status, index) =>
            ant(
              "蚁" + index + "-界🐜e\u0301".repeat(60),
              "worker",
              status,
              "\u001b[31m" + longAction,
            ),
          );
          const taskId = "task-界🐜e\u0301".repeat(400) + "-任务ID尾标";
          const title = "真实任务标题：认证边界🐜";
          const owner = "实际归属worker-other";
          const types = ["trail", "intent", "doubt", "alarm", "success"];
          const values = [12.5, 0, 25, 50, 99];
          const counts = [3, 0, 4, 2, 7];
          await ctx.replace({
            ...ctx.swarm,
            seq: 20,
            ants,
            tasks: [
              { id: "task-one", title: "首张真实任务", status: "queued" },
              { id: taskId, title, status: "blocked", claimedBy: owner },
            ],
            pheromones: types.map((type, i) => ({
              taskId,
              type,
              effective: values[i],
              count: counts[i],
            })),
          });
          ctx.panel.openPanel();
          await ctx.settle();
          await ctx.frame("03-unicode-wide", statuses);
          await ctx.resize(40);
          const narrow = await ctx.frame("04-unicode-narrow", statuses);
          for (const [dot, status] of [
            ["●", "running"],
            ["⊘", "interrupted"],
            ["○", "completed"],
            ["✗", "failed"],
            ["○", "pending-init"],
            ["○", "shutdown"],
          ])
            assert.ok(narrow.split("\n").some((line) => line.includes(dot + " " + status)));
          assert.ok(
            ctx.model.lines.every((line) =>
              line.every(
                (segment) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(segment.text),
              ),
            ),
            "Product text is sanitized before Ink",
          );
          await ctx.key("", { return: true });
          assert.ok(ctx.model.swarmDetailViewport.maxStart > 0);
          const view = ctx.panel.props.swarmView,
            group = ctx.panel.props.swarmGroup;
          await ctx.key("m");
          await ctx.key("", { tab: true });
          assert.equal(ctx.panel.props.swarmView, view);
          assert.equal(ctx.panel.props.swarmGroup, group);
          assert.ok(ctx.panel.props.swarmDetail.includes(longAction));
          await ctx.key("", { end: true });
          assert.equal(ctx.model.swarmDetailViewport.start, ctx.model.swarmDetailViewport.maxStart);
          await ctx.frame("05-ant-detail-tail", ["动作末尾唯一标记", "蚁群 · 详情"]);
          const end = ctx.model.swarmDetailViewport.start;
          await ctx.key("", { upArrow: true });
          assert.equal(ctx.model.swarmDetailViewport.start, end - 1);
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.model.swarmDetailViewport.start, end);
          await ctx.key("", { home: true });
          assert.equal(ctx.model.swarmDetailViewport.start, 0);
          const capacity = ctx.model.swarmDetailViewport.capacity;
          await ctx.key("", { pageDown: true });
          assert.equal(ctx.model.swarmDetailViewport.start, Math.min(capacity, end));
          await ctx.key("", { pageUp: true });
          assert.equal(ctx.model.swarmDetailViewport.start, 0);
          ctx.exitConfirm = true;
          await ctx.replace({
            ...ctx.swarm,
            loaded: true,
            phase: "failed",
            error: "固定读取失败",
          });
          await ctx.resize(24, 10);
          assert.ok(ctx.model.swarmDetailViewport.capacity >= 1);
          await ctx.key("", { end: true });
          assert.equal(ctx.model.swarmDetailViewport.start, ctx.model.swarmDetailViewport.maxStart);
          await ctx.frame("05b-minimum-failed-detail-tail", [
            "蚁群 · 上次快照详情",
            "动作末尾唯一标记",
            "再次 Ctrl+C",
          ]);
          ctx.exitConfirm = false;
          await ctx.replace({ ...ctx.swarm, phase: undefined, error: undefined });
          await ctx.resize(40);
          await ctx.replace({ ...ctx.swarm, seq: 21, ants: ants.slice(1) });
          assert.ok(ctx.panel.props.swarmDetail.includes("已不在最近快照中"));
          await ctx.key("", { end: true });
          ctx.expect(["已不在最近快照中"]);
          await ctx.key("", { escape: true });
          await ctx.key("", { tab: true });
          await ctx.resize(120);
          await ctx.key("", { downArrow: true });
          assert.equal(ctx.panel.props.swarmSelectedId, taskId, "Matrix arrows select tasks");
          assert.deepEqual(ctx.model.swarmSelection, { kind: "task", id: taskId });
          await ctx.frame("06-matrix-wide", [
            "T I D A S",
            "T=trail I=intent D=doubt A=alarm S=success",
            "░ · ▒ ▓ █",
          ]);
          await ctx.resize(40);
          await ctx.frame("07-matrix-narrow", [
            "T I D A S",
            "T=trail I=intent D=doubt A=alarm S=success",
            "░ · ▒ ▓ █",
          ]);
          await ctx.key("", { return: true });
          // DDD21+ now opens the same task's full query, rather than snapshot detail text.
          assert.equal(ctx.taskReads.at(-1), taskId);
          assert.equal(ctx.panel.props.taskQuery.inspection.task.titlePreview, title);
          assert.equal(ctx.panel.props.taskQuery.inspection.task.status, "blocked");
          assert.equal(ctx.panel.props.swarmDetail, undefined);
          await ctx.key("f");
          assert.equal(ctx.panel.props.taskQuery.mode, "fields");
          assert.deepEqual(
            JSON.parse(ctx.panel.props.taskQuery.evidence.data[0].text),
            ctx.swarm.tasks[1],
          );
          assert.ok(ctx.model.swarmDetailViewport.maxStart > 0);
          await ctx.key("", { end: true });
          await ctx.frame("08-task-detail-tail", [
            title,
            '"status": "blocked"',
            owner,
            "本范围已到末页",
          ]);
          const taskEnd = ctx.model.swarmDetailViewport.start;
          await ctx.key("m");
          await ctx.key("", { tab: true });
          assert.equal(ctx.panel.props.swarmView, "matrix");
          assert.equal(ctx.model.swarmDetailViewport.start, taskEnd);
          await ctx.key("", { home: true });
          assert.equal(ctx.model.swarmDetailViewport.start, 0);
          await ctx.key("", { pageDown: true });
          assert.ok(ctx.model.swarmDetailViewport.start > 0);
          await ctx.key("", { pageUp: true });
          assert.equal(ctx.model.swarmDetailViewport.start, 0);
          await ctx.replace({
            ...ctx.swarm,
            seq: 22,
            tasks: ctx.swarm.tasks.filter((item) => item.id !== taskId),
          });
          await ctx.key("", { end: true });
          // Removing a live preview must not erase the captured original task query.
          assert.equal(ctx.panel.props.taskQuery.inspection.task.id, taskId);
          await ctx.frame("09-task-disappeared", [owner, "本范围已到末页"], ["已不在最近快照中"]);
          await ctx.key("", { escape: true });
          await ctx.resize(24, 10);
          assert.deepEqual(ctx.model.swarmSelection, { kind: "task", id: "task-one" });
          await ctx.frame("10-minimum-matrix", [
            "T I D A S",
            "T=trail I=intent D=doubt A=alarm S=success",
            "▶ task-one",
          ]);
          await ctx.key("", { tab: true });
          await ctx.replace({
            ...ctx.swarm,
            seq: 23,
            loaded: true,
            phase: "failed",
            error: "固定读取失败",
            ants: [ant("short-selected")],
            tasks: Array.from({ length: 4 }, (_, i) => ({
              id: "overview-" + i,
              title: "真实概览" + i,
              status: "queued",
            })),
          });
          await ctx.resize(100, 12);
          assert.deepEqual(ctx.model.swarmSelection, { kind: "ant", id: "short-selected" });
          await ctx.frame("11-short-failed-main", [
            "读取失败",
            "以下为上次成功快照",
            "固定读取失败",
            "▶ ● running · short-selected",
          ]);
          await ctx.key("", { return: true });
          ctx.expect(["蚁群 · 上次快照详情", "short-selected"]);
        }),
    );

    await t.test(
      "actual Root routes open/navigation/refresh/escape, approval priority and guarded keys",
      () =>
        mounted("root", interleaved(), async (ctx) => {
          assert.equal(typeof ctx.input, "function");
          assert.equal(typeof ctx.paste, "function");
          assert.ok(ctx.probes > 0);
          ctx.expect(["码蚁 / codant", "fixture-model"]);
          await ctx.key("/ants");
          await ctx.key("", { return: true });
          assert.equal(ctx.refreshes, 1);
          await ctx.key("", { downArrow: true });
          await ctx.frame("12-root-command-and-grouped", [
            "▶ ○ completed · worker-third",
            "worker × 2",
          ]);
          await ctx.key("", { return: true });
          ctx.expect(
            ["蚁群 · 详情", "路径：/fixture/worker-third"],
            ["路径：/fixture/queen-second"],
          );
          await ctx.key("r");
          assert.equal(ctx.refreshes, 2);
          const detail = ctx.text();
          await ctx.key("m");
          await ctx.key("", { tab: true });
          assert.equal(ctx.text(), detail);
          await ctx.key("", { escape: true });
          await ctx.key("", { upArrow: true });
          ctx.expect(["▶ ● running · worker-first"]);
          await ctx.key("", { tab: true });
          await ctx.key("", { downArrow: true });
          ctx.expect(["▶ task-two"]);
          await ctx.key("", { return: true });
          assert.equal(ctx.taskReads.at(-1), "task-two");
          ctx.expect(["第二张真实任务", "状态：running", "原任务只读查询"]);
          await ctx.key("f");
          ctx.expect(["第二张真实任务", '"claimedBy": "worker-third"', "完整授权且已脱敏内容"]);
          await ctx.key("", { escape: true });
          await ctx.key("", { tab: true });
          ctx.expect(["▶ ● running · worker-first"]);
          await ctx.key("", { escape: true });
          ctx.expect(["码蚁 / codant"], ["最近一次读取快照"]);
          for (const extra of [
            { eventType: "release" },
            { meta: true },
            { shift: true },
            { super: true },
            { hyper: true },
          ]) {
            await ctx.key("a", { ctrl: true, ...extra });
            assert.equal(ctx.refreshes, 2);
            ctx.expect(["码蚁 / codant"], ["最近一次读取快照"]);
          }
          await ctx.key("@src");
          assert.equal(ctx.scans, 1);
          // Current Root obtains suggestions from the finite daemon port; hiding them behind the swarm panel remains the selected behavior.
          ctx.expect(["> @src"]);
          await ctx.key("a", { ctrl: true });
          assert.equal(ctx.refreshes, 3);
          await ctx.frame(
            "13-root-ctrl-a-with-mentions",
            ["蚁群", "▶ ● running · worker-first", "> @src"],
            ["@文件", "src/fixture-0.ts"],
          );
          const list = ctx.text();
          for (const extra of [
            { eventType: "release" },
            { ctrl: true },
            { meta: true },
            { shift: true },
            { super: true },
            { hyper: true },
          ]) {
            for (const [text, key] of [
              ["m", {}],
              ["r", {}],
              ["", { tab: true }],
              ["", { downArrow: true }],
              ["", { return: true }],
              ["", { escape: true }],
            ]) {
              await ctx.key(text, { ...key, ...extra });
              assert.equal(ctx.text(), list, "Guarded panel key must preserve actual frame");
              assert.equal(ctx.refreshes, 3);
              assert.deepEqual(ctx.exits, []);
            }
          }
          await ctx.key("", { downArrow: true });
          ctx.expect(["▶ ○ completed · worker-third"]);
          ctx.controller.approval = {
            approvalId: "approval-fixed",
            tool: "fixture-only",
            path: "memory://approval",
            preview: "固定审批预览",
          };
          await ctx.rerender();
          await ctx.frame(
            "14-root-approval-priority",
            ["待审批", "固定审批预览", "▶ 拒绝"],
            ["蚁群"],
          );
          await ctx.key("r");
          await ctx.key("m");
          await ctx.key("", { tab: true });
          assert.equal(ctx.refreshes, 3);
          await ctx.key("", { downArrow: true });
          ctx.expect(["▶ 中止"]);
          await ctx.key("", { upArrow: true });
          await ctx.key("", { return: true });
          assert.deepEqual(ctx.responses, [{ id: "approval-fixed", decision: "denied" }]);
          ctx.controller.approval = undefined;
          await ctx.rerender();
          ctx.expect(["蚁群", "▶ ○ completed · worker-third"], ["蚁群 · 详情"]);
          ctx.controller.approval = {
            approvalId: "approval-escape",
            tool: "fixture-only",
            path: "memory://approval",
          };
          await ctx.rerender();
          await ctx.key("", { escape: true });
          assert.deepEqual(ctx.responses.at(-1), { id: "approval-escape", decision: "denied" });
          ctx.controller.approval = undefined;
          await ctx.rerender();
          ctx.expect(["蚁群", "▶ ○ completed · worker-third"]);
          await ctx.key("c", { ctrl: true, eventType: "release" });
          await ctx.key("c", { ctrl: true, shift: true });
          assert.deepEqual(ctx.exits, []);
          await ctx.key("c", { ctrl: true });
          assert.deepEqual(ctx.exits, []);
          await ctx.frame("15-root-exit-confirmation", [
            "再次 Ctrl+C 退出",
            "▶ ○ completed · worker-third",
          ]);
          await ctx.key("c", { ctrl: true });
          assert.deepEqual(ctx.exits, [0]);
          assert.equal(ctx.closing.current, true);
          await ctx.key("c", { ctrl: true });
          assert.deepEqual(ctx.exits, [0]);
        }),
    );
    assert.deepEqual([...loaded].sort(), [...allowed].sort(), "Exact reviewed S2 source closure");
    assert.equal(wasmFetches, 1, "Only one pinned Yoga memory load is required");
  } catch (error) {
    bodyFailure = error;
  } finally {
    const errors = [];
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };
    await attempt(async () => {
      if (active && !active.closed && active.close) await active.close();
    });
    await attempt(() => bounded(Promise.allSettled(wasmOperations)));
    await attempt(async () => {
      assert.equal(timers.size, 0);
      assert.deepEqual(audit, zero);
    });
    await attempt(async () => hook?.deregister());
    for (const [name, value] of tsMethods)
      await attempt(async () => {
        ts.sys[name] = value;
      });
    for (const [name, descriptor] of oldTimers)
      await attempt(async () => Object.defineProperty(globalThis, name, descriptor));
    await attempt(async () => Object.defineProperty(Date, "now", oldNow));
    await attempt(async () => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    await attempt(async () => {
      if (oldSymbol) Object.defineProperty(globalThis, KEY, oldSymbol);
      else Reflect.deleteProperty(globalThis, KEY);
    });
    for (const [name, value] of oldEnv)
      await attempt(async () => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
    if (errors.length)
      cleanupFailure = new AggregateError(errors, "Navigation fixture restoration failed");
  }
  if (bodyFailure && cleanupFailure)
    throw new AggregateError(
      [bodyFailure, cleanupFailure],
      "Navigation body/import and restoration failed",
      { cause: bodyFailure },
    );
  if (bodyFailure) throw bodyFailure;
  if (cleanupFailure) throw cleanupFailure;
});
