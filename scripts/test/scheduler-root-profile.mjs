// DDD21 S6 D only. Actual Root/hooks/client/API; bounded external IO observer.
// Trusted setup verifies locked renderer/compiler bytes. Product native effects are DENY.
import {
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const KEY = Symbol.for("codant.ddd21.s6-root-profile");
const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
const tick = () => new Promise((resolve) => realImmediate(resolve));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const clean = (value) => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (value) => clean(value).replace(/\s+/gu, "");
const sourcePins = [
  [
    "packages/cli/src/tui/root.tsx",
    "5ad927fc6ddcec2ce05c8504b453a4be4781ac9ab20e0cf9d4d5d8480ca43f11",
  ],
  [
    "packages/cli/src/tui/root-input.ts",
    "44af76cc555a3000fdd03262e4493b635b809c2b9ac3fffaa24a77ccd1188131",
  ],
  [
    "packages/cli/src/tui/useDaemon.ts",
    "445176da9015dc60e6366f057362def83b701a39a96bfeaa3acefd83a8884c2d",
  ],
  [
    "packages/cli/src/tui/swarm-panel.ts",
    "99d883ef03570f8c36f0b4f2a25ecc32f4c3a34e647916ce8f86cf1bfa28dccd",
  ],
  [
    "packages/cli/src/tui/swarm-view.ts",
    "4a0b77581803298845caf0cc2c8c5a85af04362a1baf28e6282cb997d054929a",
  ],
  [
    "packages/cli/src/tui/task-browser.ts",
    "569db148988530733e75d46d00f4b441819576fae68eaee799e93409af83a681",
  ],
  [
    "packages/cli/src/tui/task-view.ts",
    "82b34dc7768926b95d688660da6ff634db5519705a1775c7cf4efc7967643940",
  ],
  [
    "packages/cli/src/tui/scheduler-commands.ts",
    "99ad64cce4490ff2b6458840fb1ec6c4b2fd707c64c3e032a0d678aa79f17de8",
  ],
  [
    "packages/cli/src/tui/view.tsx",
    "6abecf8b7713fea63a937b5798a67d131a17f854ca02309480ca9c6ffd0bb0a7",
  ],
  [
    "packages/cli/src/tui/approval.tsx",
    "e3839be4fd48ea6c174172d841ce7adcf12aa0050b2a4b47e9d852ebd18b2ae2",
  ],
  [
    "packages/cli/src/tui/composer.ts",
    "de5ea0f5a32b27145a9e4faf1a2ac0f2cbe17c2145971897699ccefc16492585",
  ],
  [
    "packages/cli/src/tui/layout.ts",
    "1f16363f13b612d5477b0160964a0dcb0d73ae0e33228c2061cc43cff1498c20",
  ],
  [
    "packages/cli/src/tui/conversation-view.ts",
    "79130cd276276d2ba1f6ab937f0ee983e06e0eb529275ba1ba7f1bbb0e2682e1",
  ],
  [
    "packages/cli/src/tui/screen-text.ts",
    "912d9608d9494dd95834486cc62eff50d2d36a4986c3a2fdce8934367cc2ff65",
  ],
  [
    "packages/cli/src/tui/list-view.ts",
    "9bc818c798b9f58e98944f39447968e059f67cfad911117976f3ff28483ebd2b",
  ],
  [
    "packages/cli/src/tui/relative-time.ts",
    "317f97f729f3849df8c77eeea84600e544e7d26673e03adf855d5d8057c31b53",
  ],
  [
    "packages/cli/src/tui/transcript.ts",
    "abd0becf4f9e77d9163ca7d4d3de51d5ec8a0c4a5c6701d3d42b1e20127c1d2e",
  ],
  [
    "packages/cli/src/tui/brand.ts",
    "2cc01647be31523edb5926c0ce72b4448839df7ece0d12ad6978376b84cd0a18",
  ],
  [
    "packages/cli/src/tui/history-view.ts",
    "092feadc1d050ef51bcd1ee4cb7f82dabefbf26b652cee3a6b8cb993e6f9d348",
  ],
  [
    "packages/cli/src/tui/memory-view.ts",
    "a9ec0bdb58b0a77dc1de1206526f4820cdd8c8142eb55ac9332ce5decb9762f7",
  ],
  [
    "packages/cli/src/tui/history-browser.ts",
    "53da489f954f35bb098db68f14039b45f31b37dcf67e4b92df53e0eaa02373fd",
  ],
  [
    "packages/cli/src/tui/memory-browser.ts",
    "54bb6fd4b6e6b9c896aa984f0dd6089443858cd9ffc5ee756dcad8161e8b1115",
  ],
  [
    "packages/cli/src/tui/daemon-messages.ts",
    "fe955eec281f905c3c17a2a9e469a06443590c1614f826a1622f31aeabb27328",
  ],
  [
    "packages/cli/src/tui/daemon-draft.ts",
    "43f7d339a53d7e50dfb9c9c6f6cd6d0c3f1055f6ca7d80c3393884d34efa259d",
  ],
  [
    "packages/cli/src/tui/messages.ts",
    "556e18eb046ac641e825fff14601277d6726eeb157fed1af5edd4e9733db0622",
  ],
  [
    "packages/cli/src/tui/mention.ts",
    "043ed0d96e71e6fcf5a31ac5efe2f1a0af1ba538c61301e0ac88b6d35d016568",
  ],
  [
    "packages/cli/src/tui/init-prompt.ts",
    "75018702bd937797b204b269b7dba772a399a218f727ec41c0716706c1914cdf",
  ],
  [
    "packages/cli/src/tui/inventory-commands.ts",
    "161bea4e102c77f3e83b3b1f88d6f24bda325afeca42cd4795e5c77d73f24930",
  ],
  [
    "packages/cli/src/tui/palette.ts",
    "dd543d06ca1321cf56a945260619cb1b506b6067e366bf037da8397e754ca706",
  ],
  [
    "packages/cli/src/tui/daemon-state.ts",
    "ded4ded8613e6ea59d31fe1a186fa6ea6352139dff1ba4bf30b3bcde67bc2425",
  ],
  [
    "packages/cli/src/tui/daemon-bootstrap.ts",
    "dff340c73fa221776a4a9ac262f62a6144e7bbccd76599e77a1b84fc98d24b5f",
  ],
  [
    "packages/cli/src/tui/daemon-swarm.ts",
    "f1fb78da249455d3f742961d62d18d97bbc7f3c9ef08c1c4a26836f9290bd276",
  ],
  [
    "packages/cli/src/tui/daemon-sender.ts",
    "6b25ce5cb32997f878357b509ad065a795cea849b6b406dcc63688e276fc4ff5",
  ],
  [
    "packages/cli/src/tui/daemon-sessions.ts",
    "2eab4697b522f6171bd69a1b30ed94b1955e265825dcfbcb433504da5cfc3161",
  ],
  [
    "packages/cli/src/tui/daemon-context.ts",
    "93fd962b05115ada38f5baac7934c99a2df47a31b98c37840cf47f7e94dc7eb7",
  ],
  [
    "packages/cli/src/tui/daemon-approvals.ts",
    "0dff09837720d3ef02bf4043c9d6b0f335c089b98b14d67c5730bf96106aa62a",
  ],
  [
    "packages/cli/src/tui/daemon-controls.ts",
    "a19b70773e8efcc2081dad181c4a6d4fd47281f49cfb5406f795050c2274dc93",
  ],
  [
    "packages/cli/src/tui/daemon-inventory.ts",
    "14efafd64b94180dccf2491b3bf00b3f8a6b091444234716bc4c27da17414853",
  ],
  [
    "packages/cli/src/tui/daemon-recovery.ts",
    "9f6fc5a410a57376212ee2235e98d4f05caf3dcb55b050393b2b915908d19b06",
  ],
  [
    "packages/cli/src/tui/daemon-history.ts",
    "e96777ba1cba4ecbee394155f935d92b755de6cb4b403083d8c42771eeecf108",
  ],
  [
    "packages/cli/src/tui/daemon-memory.ts",
    "944ee853c8e70ac0c596c412f9c2e1318697ae6b36ba4d34038aae64b062e72c",
  ],
  [
    "packages/cli/src/tui/daemon-scheduler.ts",
    "62f4e5573dacb3e6b9aabe0690215e0354adf668c8b266608311fc028e840f69",
  ],
  [
    "packages/cli/src/tui/daemon-submission.ts",
    "11d54455bb0a30e5644e1ff9048d87f0579427303a1de6d81cd9c821c8ef262b",
  ],
  [
    "packages/cli/src/tui/connection.ts",
    "a3786f52880d12ef1d2851bab341aba54f1d478c4dd2380b8f44db86f5a876c2",
  ],
  [
    "packages/cli/src/tui/connection-memory.ts",
    "a21ec5c699908433c8bfd22683a41ea49a0267933c57bbfb02df3febcea3f4c5",
  ],
  [
    "packages/cli/src/tui/connection-history.ts",
    "4a60c360f37a972d7a44a441816460a6853cd87b81a34e16691848f08ba714ea",
  ],
  [
    "packages/cli/src/tui/connection-session.ts",
    "2558e88a61da0395083469898ee31a2c76e9ec57f328c59d4437ef09dd5accc3",
  ],
  [
    "packages/cli/src/tui/connection-scheduler.ts",
    "caeb30c9f62fee1afb60a23dac90eaa522778b367163e7bb6298b7a6cc23486f",
  ],
  [
    "packages/cli/src/tui/daemon-handshake.ts",
    "e220b7e2747fdea7ab705cdfd397c62ba0281d0ee1dd8c3b8389ec95a12068e3",
  ],
  [
    "packages/cli/src/tui/event-pump.ts",
    "34c55a93e03012c02596f2c89e4dddde239d49a2e5ff14bb8c66c79b05be4877",
  ],
  [
    "packages/cli/src/task-target.ts",
    "1b431d017ffa085642e8515467dc6f321d9a7b75c3bd187974a2262cd5d98acd",
  ],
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
    "de0aef2313010816c2d0e3ed1fa016ede20769a819814aa977415a2fc7e903a9",
  ],
  [
    "packages/cli/src/tui/daemon-skills.ts",
    "c0617393012c29eddbbc9caf87b2c089c0de08aa582ee75cc034ab59c80831dd",
  ],
  [
    "packages/cli/src/tui/daemon-skill-submit.ts",
    "6a0e113a771df9b0f8079c976c8925846f2f2aaa245ccd4d4b5dd106106348df",
  ],
  [
    "packages/cli/src/tui/connection-frame.ts",
    "9853a989599a3fe26c642cd503768ff2ea7bff776a8db9d7ae73f055aecf777b",
  ],
  [
    "packages/cli/src/tui/daemon-mcp.ts",
    "ef86d03fb235ae874ce05b8e69888812d702a4294a0709fb98f82174256300a5",
  ],
  [
    "packages/cli/src/tui/daemon-types.ts",
    "2185c664ad61b1f68f5e08b3a3ba7963f3ace24dc69a832a9cc144c52aea011a",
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
];
const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
const compiler = fixtureDependencyRoot("typescript").href;
const methods = new Set([
  "daemon/initialize",
  "bus/subscribe",
  "swarm/snapshot",
  "swarm/subscribe",
  "model/list",
  "session/start",
  "session/send",
  "session/attach",
  "session/list",
  "session/resume",
  "session/exit",
  "mode/set",
  "scheduler/status",
  "task/inspect",
  "task/evidence",
]);
async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = realTimeout(() => reject(new Error("S6 Root observer deadline exceeded")), 3000);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}

export async function withSchedulerRoot(t, h, owned, workspaceRoot, body) {
  const repo = new URL("../../", import.meta.url).href,
    tui = new URL("packages/cli/src/tui/", repo).href;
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
  const ts = createRequire(import.meta.url)(fileURLToPath(compilerFile));
  const tsMethods = new Map(
    ["deleteFile", "writeFile", "createDirectory"].map((name) => [name, ts.sys[name]]),
  );
  const allowed = new Map(
    sourcePins.map(([path, pin]) => {
      const url = new URL(path, repo).href;
      assert.equal(hash(readFileSync(new URL(url))), pin, path);
      return [url, pin];
    }),
  );
  const api = await h.tuiProtocolUnits(); // Only original already-loaded VM namespaces, not a substitute protocol.
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, KEY);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldCwd = Object.getOwnPropertyDescriptor(process, "cwd");
  const oldTimers = new Map(
    ["setTimeout", "clearTimeout", "setInterval", "clearInterval"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const envKeys = ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"];
  const oldEnv = new Map(envKeys.map((name) => [name, process.env[name]]));
  const zero = { fs: 0, native: 0, imports: 0, compiler: 0, rawInput: 0, network: 0 };
  const audit = { ...zero },
    timers = new Map(),
    timerTokens = new WeakSet(),
    loaded = new Set(),
    wasmOperations = [];
  const frameRoot = await mkdtemp(join(tmpdir(), "codant-ddd21-s6-ink-frames-"));
  t.diagnostic("Actual mounted Root/Ink frames preserved wx: " + frameRoot);
  let active,
    hook,
    failure,
    wasmFetches = 0,
    mounts = 0,
    uuidCount = 0;
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("Forbidden S6 Root observer " + kind + ": " + detail);
  };
  const current = () => {
    assert.ok(active && !active.closed);
    return active;
  };
  const key = JSON.stringify(Symbol.keyFor(KEY)),
    bridge = "const f=globalThis[Symbol.for(" + key + ")];";
  const observe = (name, unit, exportName) =>
    bridge +
    "import {" +
    exportName +
    " as actual} from " +
    JSON.stringify(new URL(unit, tui).href) +
    ";export function " +
    exportName +
    "(...args){const value=actual(...args);f.current()." +
    name +
    "=value;return value;}";
  const virtual = new Map([
    [
      "codant:s6-root-ink",
      'import {useEffect} from "react";' +
        bridge +
        "function capture(name,value){const ctx=f.current();ctx[name]=value;useEffect(()=>{ctx.subscriptions++;" +
        "return()=>{ctx.subscriptions--;ctx[name]=undefined;};},[ctx]);}" +
        "export function useInput(value){capture('input',value);}export function usePaste(value){capture('paste',value);}" +
        "export function useWindowSize(){return f.current().size;}export function useCursor(){return f.current().cursor;}" +
        "export function useIsScreenReaderEnabled(){return false;}",
    ],
    ["codant:s6-root-daemon-observer", observe("daemon", "useDaemon.ts", "useDaemon")],
    ["codant:s6-root-panel-observer", observe("panel", "swarm-panel.ts", "useSwarmPanel")],
    [
      "codant:s6-root-net",
      bridge + "export function createConnection(endpoint){return f.current().connect(endpoint);}",
    ],
    ["codant:s6-root-crypto", bridge + "export function randomUUID(){return f.uuid();}"],
    [
      "codant:s6-root-probe",
      bridge +
        "export function daemonEndpoint(){return 'owned-memory-endpoint';}" +
        "export function pingDaemon(){const ctx=f.current();ctx.probes++;return ctx.track(Promise.resolve({instanceId:'owned-memory-instance'}));}",
    ],
    [
      "codant:s6-root-file-index",
      bridge +
        "export function scanWorkspaceFiles(){const ctx=f.current();ctx.scans++;return {files:Array.from({length:12},(_,i)=>'src/fixture-'+i+'.ts'),truncated:false};}",
    ],
    [
      "codant:s6-root-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export function readFile(){return f.deny('fs','readFile');}export function writeFile(){return f.deny('fs','writeFile');}" +
        "export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:s6-root-model",
      bridge + "export function inferImageMime(){return f.deny('native','image');}",
    ],
    [
      "codant:s6-root-diff",
      bridge + "export function getWorkspaceDiff(){return f.deny('native','git/worktree');}",
    ],
    [
      "codant:s6-root-spawn",
      bridge + "export function ensureDaemon(){return f.deny('native','daemon-spawn');}",
    ],
    [
      "codant:s6-root-terminal",
      bridge + "export default function(){return f.deny('rawInput','terminal-size');}",
    ],
    [
      "codant:s6-root-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
  ]);
  for (const name of [
    "protocol",
    "framing",
    "handshake",
    "skillClient",
    "mcpClient",
    "mcpProtocol",
  ])
    virtual.set(
      "codant:s6-root-" + name,
      bridge +
        Object.keys(api[name])
          .map(
            (exportName) =>
              "export const " +
              exportName +
              "=f.api." +
              name +
              "[" +
              JSON.stringify(exportName) +
              "];",
          )
          .join(""),
    );
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
  ]);
  const replacements = new Map([
    ["node:net", "codant:s6-root-net"],
    ["node:crypto", "codant:s6-root-crypto"],
    ["./file-index.js", "codant:s6-root-file-index"],
    ["@codant/api/client", "codant:s6-root-probe"],
    ["@codant/api/protocol", "codant:s6-root-protocol"],
    ["@codant/api/framing", "codant:s6-root-framing"],
    ["@codant/api/session-handshake", "codant:s6-root-handshake"],
    ["@codant/api/skill-client", "codant:s6-root-skillClient"],
    ["@codant/core/model", "codant:s6-root-model"],
    ["@codant/api/mcp-client", "codant:s6-root-mcpClient"],
    ["@codant/api/mcp-protocol", "codant:s6-root-mcpProtocol"],
    ["@codant/api/workspace-diff", "codant:s6-root-diff"],
    ["../daemon-spawn.js", "codant:s6-root-spawn"],
    ["node:fs", "codant:s6-root-fs"],
    ["node:fs/promises", "codant:s6-root-fs"],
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
  const attempt = async (fn, errors) => {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    process.env.DEV = "false";
    process.env.NO_COLOR = "1";
    process.env.NODE_ENV = "production";
    Reflect.deleteProperty(process.env, "FORCE_COLOR");
    Object.defineProperty(process, "cwd", { ...oldCwd, value: () => workspaceRoot });
    Object.defineProperty(globalThis, KEY, {
      configurable: true,
      value: {
        current,
        deny,
        api,
        uuid: () => {
          assert.ok(uuidCount < 16);
          const id = (++uuidCount).toString(16).padStart(12, "0");
          return "55555555-5555-4555-8555-" + id;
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
          return deny("network", "outside verified embedded Yoga bytes");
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
          assert.ok([0, 32, 50, 100, 1000, 2000, 4000, 5000, 8000, 30000, 600000].includes(delay));
          assert.ok(timers.size < 8, "Original finite timer cap remains eight");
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
            return { url: "codant:s6-root-ink", shortCircuit: true };
          if (parent === tui + "root.tsx" && specifier === "./useDaemon.js")
            return { url: "codant:s6-root-daemon-observer", shortCircuit: true };
          if (parent === tui + "root.tsx" && specifier === "./swarm-panel.js")
            return { url: "codant:s6-root-panel-observer", shortCircuit: true };
          if (replacements.has(specifier))
            return { url: replacements.get(specifier), shortCircuit: true };
          if (["node:path", "node:events"].includes(specifier)) return next(specifier, context);
          if (externals.has(specifier))
            return { url: externals.get(specifier), shortCircuit: true };
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const base = new URL(specifier, parent).href.slice(0, -3);
            const target = [base + ".ts", base + ".tsx"].find((url) => allowed.has(url));
            if (target) return { url: target, shortCircuit: true };
          }
          return deny("imports", "product " + specifier);
        }
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(parent)) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:s6-root-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s6-root-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s6-root-terminal", shortCircuit: true };
          if (forbidden.has(builtin)) return deny("native", "runtime " + specifier);
          if (pureBuiltins.has(builtin)) return next(specifier, context);
          const result = next(specifier, context);
          if (!inRuntime(result.url)) return deny("imports", "runtime escape " + result.url);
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
          const result = ts.transpileModule(raw, {
            fileName: fileURLToPath(url),
            reportDiagnostics: true,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          assert.ok(
            !result.diagnostics?.some((value) => value.category === ts.DiagnosticCategory.Error),
          );
          return { format: "module", source: result.outputText, shortCircuit: true };
        }
        if (url.startsWith(runtime + "node_modules/") && !inRuntime(url))
          return deny("imports", "unlocked renderer");
        return next(url, context);
      },
    });
    const { createElement } = await import("react"),
      { render } = await import("ink");
    const { default: stringWidth } = await import("string-width");
    const { Root } = await import(new URL("root.tsx", tui));
    const { runSchedulerCommand } = await import(new URL("scheduler-commands.ts", tui));
    const { Composer } = await import(new URL("composer.ts", tui));
    async function mount(name, mountedBody, { continueLast = false } = {}) {
      assert.ok(mounts++ < 2, "At most two actual Root mounts and finite socket owners");
      const ctx = {
        name,
        size: { columns: 160, rows: 60 },
        subscriptions: 0,
        probes: 0,
        scans: 0,
        frames: [],
        errors: [],
        operations: [],
        fatals: [],
        exits: [],
        requests: [],
        responses: [],
        held: [],
        holds: new Set(),
        closed: false,
        closing: { current: false },
        cursor: {
          setCursorPosition(position) {
            ctx.cursorPosition = position;
          },
        },
      };
      active = ctx;
      ctx.schedulerCommand = runSchedulerCommand;
      ctx.Composer = Composer;
      ctx.track = (operation) => {
        assert.ok(ctx.operations.length < 64);
        ctx.operations.push(operation);
        operation.catch(() => {});
        return operation;
      };
      let client,
        server,
        app,
        completedBody = false;
      const pending = new Map();
      ctx.receive = (frame) => {
        const value = JSON.parse(frame),
          method = typeof value.id === "string" ? pending.get(value.id) : undefined;
        if (method !== undefined) pending.delete(value.id);
        ctx.responses.push(value);
        if (method !== undefined && ctx.holds.delete(method)) {
          assert.ok(ctx.held.length < 16);
          ctx.held.push({ method, frame });
        } else if (client && !client.destroyed) client.emit("data", Buffer.from(frame, "utf8"));
      };
      server = await h.connection(undefined, undefined, owned.factory.swarm, {
        skipInitialize: true,
        onFrame: ctx.receive,
      });
      class ClientSocket extends EventEmitter {
        destroyed = false;
        write(frame, callback) {
          assert.ok(!this.destroyed && !server.destroyed && ctx.requests.length < 64);
          assert.equal(typeof frame, "string");
          assert.ok(frame.endsWith("\n") && Buffer.byteLength(frame) <= 65536);
          const value = JSON.parse(frame);
          assert.equal(value.jsonrpc, "2.0");
          assert.ok(methods.has(value.method));
          assert.ok(typeof value.id === "string" && value.id.length <= 256);
          ctx.requests.push(value);
          pending.set(value.id, value.method);
          if (ctx.dropSend === true && value.method === "session/send") {
            ctx.dropSend = false;
            callback?.();
            this.destroy();
            return true;
          }
          server.emit("data", Buffer.from(frame, "utf8"));
          callback?.();
          return true;
        }
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true;
            server.destroy();
            this.emit("close");
          }
          return this;
        }
        end() {
          return this.destroy();
        }
      }
      ctx.connect = (endpoint) => {
        assert.equal(endpoint, "owned-memory-endpoint");
        assert.equal(client, undefined);
        client = new ClientSocket();
        queueMicrotask(() => {
          if (!client.destroyed) client.emit("connect");
        });
        return client;
      };
      ctx.drop = () => {
        assert.ok(client);
        client.destroy();
      };
      ctx.hold = (method) => {
        assert.ok(methods.has(method));
        ctx.holds.add(method);
      };
      ctx.release = (method) => {
        const index = ctx.held.findIndex((value) => value.method === method);
        assert.ok(index >= 0);
        const [{ frame }] = ctx.held.splice(index, 1);
        assert.ok(client && !client.destroyed);
        client.emit("data", Buffer.from(frame, "utf8"));
      };
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          return deny("rawInput", "setRawMode");
        },
      });
      const memoryStream = (values, output) =>
        Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              const text = String(chunk);
              assert.ok(values.length < 600);
              values.push(text);
              if (output && text.trim()) ctx.lastFrame = text;
              done();
            },
          }),
          { columns: ctx.size.columns, rows: ctx.size.rows, isTTY: false },
        );
      const output = memoryStream(ctx.frames, true),
        stderr = memoryStream(ctx.errors, false);
      const node = () =>
        createElement(Root, {
          options: { ascii: true, animation: false, mode: "confirm", continueLast },
          version: "S6-fixture",
          cwd: () => workspaceRoot,
          closing: ctx.closing,
          onExit: (code) => ctx.exits.push(code),
          onFatal: (error) => ctx.fatals.push(error),
        });
      ctx.flush = async () => {
        for (const [timer] of [...timers])
          if (timer.kind === "Timeout" && [32, 50, 100].includes(timer.delay)) {
            timers.delete(timer);
            timer.fn(...timer.args);
          }
        await bounded(app.waitUntilRenderFlush());
        await tick();
        assert.deepEqual(ctx.fatals, []);
      };
      ctx.wait = async (predicate) => {
        for (let step = 0; step < 120; step++) {
          await ctx.flush();
          if (predicate()) return;
        }
        const original = new Error("S6 Root state observation did not converge");
        const diagnosticPath = join(frameRoot, name + "-wait-failure.json");
        try {
          // Only existing fixture data is observed; getters/functions are never invoked.
          const section = (value) => {
            let nodes = 0;
            const seen = new WeakSet();
            const project = (item, depth = 0) => {
              if (typeof item === "string")
                return item.length <= 4096
                  ? item
                  : { prefix: item.slice(0, 4096), originalChars: item.length };
              if (typeof item === "bigint") return { bigint: String(item) };
              if (item === null || ["number", "boolean"].includes(typeof item)) return item;
              if (typeof item !== "object") return { observedType: typeof item };
              if (++nodes > 512 || depth > 6) return { omitted: "bounded projection", depth };
              if (seen.has(item)) return { omitted: "repeated reference" };
              seen.add(item);
              const descriptors = Object.getOwnPropertyDescriptors(item);
              if (Array.isArray(item)) {
                const length = descriptors.length.value,
                  start = Math.max(0, length - 64);
                return {
                  total: length,
                  from: start,
                  toExclusive: length,
                  data: Array.from({ length: length - start }, (_, index) =>
                    project(descriptors[index + start]?.value, depth + 1),
                  ),
                };
              }
              const keys = Object.keys(descriptors),
                result = {};
              for (const key of keys.slice(0, 32))
                result[key] =
                  "value" in descriptors[key]
                    ? project(descriptors[key].value, depth + 1)
                    : { omitted: "accessor" };
              if (keys.length > 32) result.omittedOwnKeys = keys.length - 32;
              return result;
            };
            const projected = project(value),
              text = JSON.stringify(projected);
            if (Buffer.byteLength(text) <= 7168) return projected;
            let prefix = Buffer.from(text).subarray(0, 6144).toString("utf8"),
              result;
            do {
              result = {
                encoding: "bounded-json-prefix",
                projectedBytes: Buffer.byteLength(text),
                prefix,
              };
              if (Buffer.byteLength(JSON.stringify(result)) <= 7168) return result;
              prefix = prefix.slice(0, Math.floor(prefix.length / 2));
            } while (prefix.length);
            return { omitted: "section byte limit", projectedBytes: Buffer.byteLength(text) };
          };
          const tail = (values) => ({
            total: values.length,
            from: Math.max(0, values.length - 64),
            toExclusive: values.length,
            data: values.slice(-64),
          });
          const recentText = ctx.text();
          const diagnostic = {
            version: 1,
            name,
            completedObservationSteps: 120,
            projectionLimits: {
              sectionBytes: 7168,
              totalBytes: 65536,
              nodesPerSection: 512,
              depth: 6,
              ownKeys: 32,
              arrayTail: 64,
              stringChars: 4096,
            },
            requests: section(tail(ctx.requests)),
            responses: section(tail(ctx.responses)),
            held: section(tail(ctx.held)),
            daemonState: section(ctx.daemon?.state),
            recentText: section({
              totalChars: recentText.length,
              from: Math.max(0, recentText.length - 4096),
              toExclusive: recentText.length,
              text: recentText.slice(-4096),
            }),
            events: section(tail(h.state.events)),
            counters: { danger: h.state.danger, outside: h.state.outside },
            scheduler: section(owned.runtime.schedulerObservation()),
          };
          const text = JSON.stringify(diagnostic);
          assert.ok(
            Buffer.byteLength(text) <= 65536,
            "Readonly diagnostic must remain within 64KiB",
          );
          await writeFile(diagnosticPath, text, { flag: "wx", encoding: "utf8" });
        } catch (error) {
          throw new AggregateError(
            [original, error],
            "S6 Root wait and readonly diagnostic failed",
            { cause: original },
          );
        }
        throw new Error(original.message + "; readonly diagnostic: " + diagnosticPath, {
          cause: original,
        });
      };
      ctx.key = async (text = "", key = {}) => {
        assert.equal(typeof ctx.input, "function");
        ctx.input(text, key);
        await ctx.flush();
      };
      ctx.type = async (text) => {
        assert.equal(typeof ctx.paste, "function");
        ctx.paste(text);
        await ctx.flush();
      };
      ctx.text = () => clean(ctx.lastFrame ?? "");
      ctx.frame = async (label, expected, absent = []) => {
        await ctx.flush();
        const text = ctx.text();
        assert.ok(text.trim());
        for (const part of expected)
          assert.ok(compact(text).includes(compact(part)), "Root frame missing " + part);
        for (const part of absent)
          assert.ok(!compact(text).includes(compact(part)), "Root frame falsely reports " + part);
        assert.ok(text.split("\n").length <= ctx.size.rows - 1);
        assert.ok(text.split("\n").every((line) => stringWidth(line) <= ctx.size.columns - 1));
        assert.match(label, /^[a-z0-9-]+$/);
        await writeFile(join(frameRoot, name + "-" + label + ".txt"), text, {
          flag: "wx",
          encoding: "utf8",
        });
      };
      ctx.resize = async (columns) => {
        ctx.size = { columns, rows: 60 };
        output.columns = columns;
        app.rerender(node());
        await ctx.flush();
      };
      ctx.close = async () => {
        const errors = [],
          exited = app?.waitUntilExit();
        await attempt(async () => app?.unmount(), errors);
        await attempt(() => bounded(Promise.allSettled(ctx.operations)), errors);
        for (let step = 0; step < 8; step++) await tick();
        if (exited) await attempt(() => bounded(exited), errors);
        await attempt(async () => {
          assert.equal(ctx.subscriptions, 0);
          assert.equal(ctx.input, undefined);
          assert.equal(ctx.paste, undefined);
          assert.equal(ctx.cursorPosition, undefined);
          assert.equal(timers.size, 0);
          assert.deepEqual(ctx.fatals, []);
          if (completedBody)
            assert.equal(
              ctx.held.length,
              0,
              "Normal body must release original accepted responses",
            );
        }, errors);
        client?.destroy();
        server.destroy();
        ctx.closed = true;
        input.destroy();
        output.destroy();
        stderr.destroy();
        if (errors.length)
          throw new AggregateError(errors, "Original Root observer cleanup failed");
      };
      let mountedFailure;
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
        await mountedBody(ctx);
        completedBody = true;
      } catch (error) {
        mountedFailure = error;
      }
      const cleanups = [];
      await attempt(ctx.close, cleanups);
      if (mountedFailure && cleanups.length)
        throw new AggregateError([mountedFailure, ...cleanups], "S6 Root body and cleanup failed", {
          cause: mountedFailure,
        });
      if (mountedFailure) throw mountedFailure;
      if (cleanups.length) throw cleanups[0];
    }
    await body({ mount, frameRoot, loaded, timers });
    assert.ok(
      loaded.has(tui + "root.tsx") &&
        loaded.has(tui + "useDaemon.ts") &&
        loaded.has(tui + "connection.ts"),
    );
    assert.equal(wasmFetches, 1);
  } catch (error) {
    failure = error;
  }
  const cleanups = [];
  await attempt(() => bounded(Promise.allSettled(wasmOperations)), cleanups);
  await attempt(async () => {
    assert.equal(timers.size, 0);
    assert.deepEqual(audit, zero);
  }, cleanups);
  await attempt(async () => hook?.deregister(), cleanups);
  for (const [name, value] of tsMethods)
    await attempt(async () => {
      ts.sys[name] = value;
    }, cleanups);
  for (const [name, descriptor] of oldTimers)
    await attempt(async () => Object.defineProperty(globalThis, name, descriptor), cleanups);
  await attempt(async () => Object.defineProperty(process, "cwd", oldCwd), cleanups);
  await attempt(async () => {
    if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
    else Reflect.deleteProperty(globalThis, "fetch");
  }, cleanups);
  await attempt(async () => {
    if (oldSymbol) Object.defineProperty(globalThis, KEY, oldSymbol);
    else Reflect.deleteProperty(globalThis, KEY);
  }, cleanups);
  for (const [name, value] of oldEnv)
    await attempt(async () => {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }, cleanups);
  if (failure && cleanups.length)
    throw new AggregateError([failure, ...cleanups], "S6 Root failure and restoration", {
      cause: failure,
    });
  if (failure) throw failure;
  if (cleanups.length) throw new AggregateError(cleanups, "S6 Root restoration failed");
}
