// DDD20 S3b1 only: two finite NEW groups; author/root same-SHA FULL gates before FIRST.
// Actual Mailbox/context, Runtime Session/Supervisor/history/Worker and original Lease consumers.
// Exact owned Map FS, fileless SQLite and bounded model/catalog/registry ports; no native business IO.
// Full source user JSON is durable; only model/compact views project bounded system data.
// Fixed real history/TuiView/Ink frames; catalog and page production are bounded memory ports.
// Original controllers/promises/FDs only in finally; no new business recovery or old test registration.
import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { StringDecoder } from "node:string_decoder";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const api = new URL("../../packages/api/src/", import.meta.url);
const root = new URL("../../", import.meta.url);
const fixture = new URL(fixtureEvidenceDirectory("CODANT_TEST_MAILBOX_EVIDENCE_DIR").href);
const productHashes = {
  "api/scout-cancellation": "b61b5944361d8b0eea9e108c56383ae99608e92d077366b54eed1925624655f3",
  "api/scout-evidence": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/scout-execution": "2976e5e3e944588caff79187084124e504aed199824ae59ff079e86925b4d226",
  "api/scout-review": "b4aae69738e8fe317221c4fb3fa8f02fed0035077771ce20bc90e7785cfc5779",
  "api/scout-subtasks": "b3e6588fd2b3362052681df8082b9cc13c8436d88b1f55e74ca4ca9da77144fa",
  "ant/soldier": "e5928c106dd31a9a0f14b2d3d9c42a83e3c880959dca70c782bfa1be6a259bf4",
  "ant/review-diff": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "ant/scheduler": "c32579e6924ccaa78425c87dfd4ac9a51f9a8e6a4324d67f75d4d3a283e3cb39",
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "ant/tools": "4929bc61ee90cb85faa03c35163fc2736f7707e162e1112ef58fdc9b37f96d30",
  "ant/tool-read": "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "ant/tool-step": "a9df29147d1b181a70ce3a74af6a8d9db3d5e56e5c93a2cae4b26a8e8b4d0edd",
  "ant/history-manager": "fac8de5bc144ecc54e1c79b774c6c6d309eea8c9defe10577df33d95365c2201",
  "ant/session-history-persistence":
    "5e86c45284dd0174d200cd28b25dc7e5e0c0c0b9f0990b48e23c33013c5b140b",
  "ant/session-history-writer": "0eea9ddd603b3f7160e9cbc291cdc635ab6212c7b5d3b003d63e7f5e21964d41",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "99a8c3874ab10cf30aa83f452c9223e25509c77c4da6cce6e8c1ff37163eab47",
  "ant/session-turn-supervisor": "59462c50154e08facefe43e929da6222f8efd4bcedf7472a0e0496ce60efc9bc",
  "ant/session-operations": "4b5ecc9ae21115cc1f131d413dd0c0b47381c7437468a8cbc1235525d405acf8",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
  "ant/session-history-reader": "acde91801aafb8c9199223df1dc83a40356e8e7c9a87b9d249dbebf1ac4e212d",
  "ant/session-history-access": "981ba3b4fed7088d7af36695958627b46086f99e11e1dc52a32be1d106a0a73b",
  "ant/session-compaction": "816098f3f942b7a58d0a9f2071b3fc96bc9c39f0a041fd22576e0a2981cf4a5b",
  "ant/compact-session": "b08cb0fff19bb640c646478ecbe13aa8445adce63d8d062e0ee487820a97a60b",
  "ant/compact-enhanced": "8632abeab9f98d68a03500589265ef17517731c20e79b0120d85454a63a7b404",
  "ant/model-view": "826d733971959fbd0bbba50f8f910eb073f9a93994c941eb2c151b1af6f3111b",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/events": "c6280a538378d427c0c0fe640aeb239d51b4e9749781e07eecaedcf594057962",
  "context/model-view-schema": "4132c706cdf4217156c4497b83411cce26ca1c920778242c948da9c899395b47",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compact-request": "d61c7a8760897d4e87b4c4a743f5163e2610c5ae8e94d0ed7f60f786ea604a43",
  "context/request-view": "eed17711c1db0f71cf4b29cc8d7f151f7858614b3f3db7d92110a38c7edf71f9",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "memory/jobs": "be33aadb57a699a77c736dc7d0bb3da61a4c72a1b15628abc651072aeb14f849",
  "context/compaction-attempt-schema":
    "23cf9157b5b45676035d08f8d594edc9f028c2f22054d083c961db5ce2db43b2",
  "ant/session-types": "d52b97c832edff81f2cfbfe61f0e85a00444a01afccf73de03048e45df006eb4",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  hooks: "e1308e3f3c96678bc5b6221000ac632fdf273a22b587ef115119f7d05d7541d5",
  "ant/worker": "630477cfd946da7b5180fdf2768a95a3c0602fd4638670d605f2daeca71b3909",
  "ant/worker-message": "7dbf20219127c950d959a0c44d6ed84cfba5c99cb5fdb2e9cc31808b2785201d",
  "ant/worker-tool-execution": "bb91b14a30adb618c7863bf3e42f05fe2a9351f5f839d75373432ea7e037f3bc",
  "ant/hook-action": "cf5b9b06aee3a996cb5f88fdb0e8f2b96e579d1032c7fef485ff42226737c79c",
  "ant/worker-write-authority": "1ea94f4c641ec3996b09d757121f5288dcc5ae0c7a29c19ca3ecbc9f85103556",
  "ant/worker-policy": "2ca2ac4af7949d41f67eb3187ab5382e8f423d79af8301a2696d4cf1f49ff2b3",
  "ant/permission": "cbd2ae51c1e0b3afe3252ca233c030e9739d2596f2f8e53c5636c61bb94657bd",
  "ant/safe-command": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/scout": "df3b55bfd402b575abaece46815b179a80d6ac1babbe8cc9b06386546c788398",
  "ant/file-version": "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  "ant/model-step": "b019184bdaf8b10610a1ef80cd5d301f0c4fcef72dde0ad0abebe4b0d789f781",
  "ant/interrupt": "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "memory/antibody-source": "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "bus/bus": "8773ddde3337acb8dad84afe6d3effeec95e0c27c952e616b22ba5fc6d61d333",
  "bus/action-commands": "593db90800418c4f6b88305aba8a5ca47280525eb50e5ff33285d7e473629e1a",
  "bus/agent-commands": "eec4e0b74d007882848c7b09a1ca5f95f1d47110020c8f2cd0b5b93f54b78c7e",
  "bus/events": "2737c43a1d5d624295c636af7923fb3a6e6b7e293290d10c5c280f13b25c13cb",
  "bus/evidence-commands": "f199b5e58dd3d701594c6a98f180ccc3cbaf82601d532154033ad250f43b36ba",
  "bus/lease-commands": "3b56dd1625c182a71301b97405333b612984a7d15ff8f59632a1bba8d40c5d34",
  "bus/signal-commands": "feb5c8361893dcf7c78379cfd970b930502e392ee6dffb84123693b5ea91eaae",
  "bus/signals": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "bus/task": "a8cbdedfae08c522efaa9a395046e78ce03d6179e52ffe6496ca3e73d3c1c9ef",
  "bus/views": "df071ac7e3b782f9b5ef5d297d90301c73a976364d2ee468b7c3ee99a2585abe",
  "bus/journal": "8aa4f9bb3ea5e93f73a6828514c4fb35390b5369947e7fefa6899c29dee44571",
  "bus/execution-state": "a9143e77d74e5ade3638098dcb286f40fd312aff86a02100079a05bef5b84458",
  "bus/audit-event": "d3ebd0874b50b5d0e5f19628f24c41fef0cffba634eeac149c5660f6378976c0",
  "ant/write-scope": "262f154e21106f47a071653d357538207ffa340527402b3e692c3b3f4f0d678a",
  "api/scout": "863702b07fc5af878dc4c525278a41b90fc4fdb9822f320f4d568980795d221d",
  "api/scout-task-owner": "2970043c30aaeb26d4d1f5b25cdc43c20615188d7186d71a7b7fd57f15ea07ac",
  "ant/queen": "231a6c85ac56f9d87540d0265b5492b87bca52444c63c022ec3bbfa50ee652c1",
  "ant/caste": "9c53458eb5f9143e541ac5f79ac7cab6e43646a0f45bc9f05f76d9e00a4442c6",
  "ant/mailbox": "0e6cba0ba119d37cd9f203ebde753d14a370e75baaaf709ba08ad846f471ef5a",
  "api/default-swarm-owner": "e0b38ba9a0237c548b94cd7a3bf2dab3185498469e12d8bc458a581dfd8598b2",
  "api/swarm-hub": "612e410f46004ec368b7282ebd254c96f7a356440264a0559b7718961fad72be",
  "ant/worker-tool-specs": "7308857636b1e60db768ebbc9d1314236fc50fdea093941c992c08565b774f53",
  "context/ant-mail-context": "948b09c829cdcec15e5f7775baefa27199eda013e6ccf0e4d34c314523905ce7",
  "ant/plan": "476faaa2ef0904f8e075b97c935fffce24f4548cdb84e6296f2421851584d816",
};
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = name.startsWith("api/")
    ? new URL(name.slice(4) + ".ts", api)
    : new URL(name + ".ts", core);
  const raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
  const compiled = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    compiled.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ??
      0,
    0,
  );
  code.set(url.href, compiled.outputText);
}
const staticPins = [
  [
    "packages/core/src/ant/worker-types.ts",
    "bda67961f49c496fa5529f93f4b4d332171859f67eb1d28b3c4f939e8418e905",
  ],
  [
    "packages/api/src/default-swarm.ts",
    "41f252558ec4834c82d9f2aa0dfb9ac7c5bef641b4715a793c43db963a4ad3d3",
  ],
  [
    "packages/api/src/scout-types.ts",
    "0febc086325fe1beb4d1ae04c72eb091de3e24a19270c17c009a9f81cca0d179",
  ],
];
for (const [file, expected] of staticPins)
  assert.equal(hash(readFileSync(new URL(file, root))), expected, file);
const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const zodCode = new Map();
function readZod(identifier) {
  if (zodCode.has(identifier)) return;
  assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js") && zodCode.size < 128);
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.ok(Buffer.byteLength(raw) < 512 * 1024);
  zodCode.set(identifier, raw);
  const imports = [
    ...raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm),
    ...raw.matchAll(/^\s*import\s*"([^"]+)"/gm),
  ];
  for (const match of imports) {
    assert.ok(match[1].startsWith("."));
    readZod(new URL(match[1], identifier).href);
  }
}
readZod(new URL("index.js", zodRoot).href);
assert.equal(zodCode.size, 95);
assert.equal(
  hash(
    [...zodCode]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([url, raw]) => url.slice(zodRoot.length) + "\0" + hash(raw) + "\n")
      .join(""),
  ),
  "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
);
const dir = path.resolve("/.codant-virtual-ddd20-mailbox-owner");
const workspaceRoot = path.resolve("/.codant-virtual-ddd20-mailbox-workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed(options = {}) {
  let sessionId, rawPath, metadataDir, Lease, bus, hooks, readFileSpec, grepSpec;
  const storage = new Map();
  const ownedOperations = new Set(),
    gates = new Set();
  const state = {
    files: new Map(),
    directories: new Set([dir]),
    allowed: new Set(),
    handles: new Set(),
    events: [],
    faults: [],
    inode: 9_007_199_254_740_993n,
    clock: 1_000_000n,
    now: 21,
    uuids: 0,
    outside: 0,
    danger: 0,
    rawLoads: 0,
    onAppend: undefined,
    plans: [],
    inputs: [],
    workerRuns: 0,
    runningWorkers: 0,
    tasks: new Map(),
    registry: new Map(),
    timers: new Set(),
    submits: 0,
    renewals: 0,
    completes: 0,
    failures: 0,
    cancels: 0,
    workerConstructs: 0,
    hookEvents: [],
    fatal: [],
    executionFailure: undefined,
    terminalFailure: undefined,
    renewalFailure: undefined,
    modelPlans: [],
    modelRequests: [],
    modelCalls: 0,
    binds: 0,
    httpRequests: [],
    runningModels: 0,
    compactEvents: [],
    onIO: undefined,
    viewWrites: 0,
    checkpointCalls: [],
    traceCalls: [],
    adoptedCallbacks: 0,
    legacyCount: 0,
    commandPlans: [],
    commands: [],
    policyReads: [],
    streamRequests: [],
    streamCalls: 0,
    telemetry: [],
    hookLogs: [],
    emittedHooks: [],
    approvals: [],
    projectFiles: new Set(),
    referenceStats: new Set(),
    projectReads: 0,
    streamPlans: [],
    sessionEvents: [],
    preTools: 0,
    postTools: 0,
    runtimeDone: 0,
    runtimeWorkers: [],
    runningTasks: 0,
    leases: new Set(),
    runtimeDrains: 0,
    runtimeDeps: [],
    taskResults: [],
    taskErrors: [],
    deposits: [],
    evidenceWrites: [],
    timeouts: new Set(),
    virtualNow: 0,
    busNow: 1000,
    reviewChanges: new Map(),
    mergeCalls: 0,
    prepareCalls: 0,
    requestedCancels: [],
    registryFailure: undefined,
    resetAborts: 0,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD20 S2c2b owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const register = (session) => {
    assert.ok(storage.size < 2 || storage.has(session.id));
    assert.match(session.id, /^chat-[a-z0-9]+-[0-9a-f-]{36}$/);
    const value = {
      raw: path.join(dir, session.id + ".jsonl"),
      meta: path.join(writesDir, session.id),
    };
    storage.set(session.id, value);
    state.allowed.add(value.raw);
    return value;
  };
  const rawFiles = () => [...storage.values()].map((value) => value.raw);
  const metaDirs = () => [...storage.values()].map((value) => value.meta);
  const directory = (name) => [dir, writesDir, viewsDir, ...metaDirs()].includes(name);
  const project = (name, text) => {
    assert.match(name, /^(?:一|budget|denied|gone|old|a|b)\.txt$/u);
    const filename = path.join(workspaceRoot, name);
    state.projectFiles.add(filename);
    state.allowed.add(filename);
    if (text !== undefined) put(filename, text);
    return filename;
  };
  const put = (name, bytes, extra = {}) => {
    if (state.projectFiles.has(name)) {
      assert.equal(path.dirname(name), workspaceRoot);
    } else if (path.dirname(name) === viewsDir) {
      const owner = [...storage.keys()].find((id) => path.basename(name).startsWith(id + "."));
      assert.ok(storage.has(owner));
      assert.match(path.basename(name), new RegExp(`^${owner}\\.[0-9a-f-]{36}\\.json$`));
      state.allowed.add(name);
      state.directories.add(viewsDir);
    } else if (path.dirname(name) === dir && !rawFiles().includes(name)) {
      const owner = [...storage.keys()].find((id) => path.basename(name).startsWith(id + "."));
      assert.ok(storage.has(owner));
      assert.match(path.basename(name), new RegExp(`^${owner}\\.arc-[1-9]\\d*\\.jsonl$`));
      state.allowed.add(name);
    } else if (!rawFiles().includes(name)) {
      assert.ok(metaDirs().includes(path.dirname(name)));
      assert.match(path.basename(name), /^[0-9a-f-]{36}\.(?:json|done)$/);
      const batchId = path.basename(name).slice(0, -5);
      for (const suffix of ["json", "done"])
        state.allowed.add(path.join(path.dirname(name), `${batchId}.${suffix}`));
      state.directories.add(writesDir);
      state.directories.add(path.dirname(name));
    }
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const old = state.files.get(name),
      stamp = ++state.clock;
    state.files.set(name, {
      bytes: Buffer.from(bytes),
      dev: 18_014_398_509_481_985n,
      ino: old?.ino ?? ++state.inode,
      mtimeNs: stamp,
      ctimeNs: stamp,
      ...extra,
    });
  };
  const info = (cell, bigint, directory = false) => ({
    dev: bigint ? (cell?.dev ?? 1n) : Number(cell?.dev ?? 1n),
    ino: bigint ? (cell?.ino ?? 2n) : Number(cell?.ino ?? 2n),
    size: bigint ? BigInt(cell?.bytes.length ?? 0) : (cell?.bytes.length ?? 0),
    mtimeNs: cell?.mtimeNs ?? 1n,
    ctimeNs: cell?.ctimeNs ?? 1n,
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  });
  const fault = (which, op, options = {}) => {
    const error = options.error ?? new Error(`Owned ${which} ${op} failure`);
    state.faults.push({ which, op, remaining: 1, skip: 0, ...options, error });
    return error;
  };
  const hit = (which, op, data) => {
    const rule = state.faults.find(
      (item) =>
        item.which === which && item.op === op && item.remaining && (!item.when || item.when(data)),
    );
    if (!rule) return undefined;
    if (rule.skip) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const memoryFS = {
    readFile: async (name, encoding) => {
      assert.equal(encoding, "utf8");
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      assert.ok(cell.bytes.length <= 16384 && state.projectReads < 40);
      state.projectReads++;
      state.events.push({ op: "review-read", name });
      return cell.bytes.toString("utf8");
    },
    stat: async (name, options) => {
      if (name === workspaceRoot) return info(undefined, options?.bigint, true);
      if (state.referenceStats.has(name)) throw missing();
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    mkdir: async (name, options) => {
      if (!directory(name) || options?.recursive !== true) return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (name === workspaceRoot) return name;
      if (name === path.join(workspaceRoot, "unreadable") && state.walkUnavailable) return name;
      if (state.projectFiles.has(name)) {
        if (!state.files.has(name)) throw missing();
        return name;
      }
      if (!directory(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if (directory(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (![dir, writesDir, ...metaDirs()].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === dir)
        return [...state.files.keys()]
          .filter((file) => path.dirname(file) === dir)
          .map((file) => path.basename(file));
      if (name === writesDir)
        return [...storage]
          .filter(([, value]) => state.directories.has(value.meta))
          .map(([id]) => id);
      return [...state.files.keys()]
        .filter((file) => path.dirname(file) === name)
        .map((file) => path.basename(file));
    },
    open: async (name, flags, mode) => {
      if (!state.allowed.has(name)) return outside();
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", existingAppend].includes(flags));
      const projectRead = state.projectFiles.has(name);
      if (projectRead) assert.equal(flags, "r");
      const which = projectRead
        ? "project:" + path.basename(name)
        : path.dirname(name) === viewsDir
          ? "view"
          : rawFiles().includes(name)
            ? "raw"
            : name.endsWith(".done")
              ? "done"
              : "intent";
      state.events.push({ op: "open", name, which, flags });
      await state.onIO?.({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx" || flags === "wx+" || flags === "ax+") {
        assert.equal(flags === "ax+", rawFiles().includes(name));
        if (cell) throw Object.assign(new Error("Owned entry exists"), { code: "EEXIST" });
        put(name, "");
        cell = state.files.get(name);
      } else if (!cell) throw missing();
      let ended = false,
        cursor = 0;
      const live = () => {
        if (ended) return outside();
      };
      const handle = {
        stat: async (options) => {
          live();
          await state.onIO?.({ op: "fd-stat", which, name });
          const failure = hit(which, "stat");
          if (failure) throw failure.error;
          return info(cell, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(
            Buffer.isBuffer(buffer) &&
              Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 1024 * 1024 &&
              ((projectRead && position === null) ||
                (Number.isSafeInteger(position) && position >= 0)),
          );
          if (projectRead) {
            assert.ok(state.projectReads < 40 && cell.bytes.length <= 16384);
            state.projectReads++;
          }
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const start = position === null ? cursor : position;
          await state.onIO?.({ op: "read", which, name, position: start, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - start));
          cell.bytes.copy(buffer, offset, start, start + count);
          if (position === null) cursor += count;
          state.events.push({ op: "read", which, name, position: start, length, count, handle });
          return { bytesRead: count, buffer };
        },
        writeFile: async (text, encoding) => {
          live();
          assert.equal(which, "view");
          assert.equal(flags, "wx");
          assert.equal(encoding, "utf8");
          assert.equal(typeof text, "string");
          assert.ok(Buffer.byteLength(text) <= 512 * 1024);
          const rule = hit(which, "write"),
            count = rule ? (rule.partial ?? 0) : Buffer.byteLength(text);
          cell.bytes = Buffer.from(text).subarray(0, count);
          cell.mtimeNs = cell.ctimeNs = ++state.clock;
          state.viewWrites++;
          state.events.push({ op: "write", which, name, count });
          await state.onIO?.({ op: "write", which, name });
          if (rule) throw rule.error;
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append", bytes),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(count >= 0 && count <= bytes.length && cell.bytes.length + count <= 512 * 1024);
          if (count) {
            cell.bytes = Buffer.concat([cell.bytes, bytes.subarray(0, count)]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count });
          await state.onIO?.({ op: "append", which, name, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which });
          await state.onIO?.({ op: "sync", which, name });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which, handle });
          await state.onIO?.({ op: "close", which, name, handle });
          const rule = hit(which, "close", handle);
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    copyFile: async (source, target, flag) => {
      assert.ok(rawFiles().includes(source));
      assert.equal(flag, constants.COPYFILE_EXCL);
      assert.equal(path.dirname(target), dir);
      const owner = path.basename(source).slice(0, -6);
      assert.match(path.basename(target), new RegExp(`^${owner}\\.arc-[1-9]\\d*\\.jsonl$`));
      if (state.files.has(target))
        throw Object.assign(new Error("Owned arc exists"), { code: "EEXIST" });
      const cell = state.files.get(source);
      if (!cell) throw missing();
      put(target, cell.bytes);
      state.events.push({ op: "copy", source, target });
    },
    async opendir(name) {
      if (name === path.join(workspaceRoot, "unreadable") && state.walkUnavailable)
        throw state.walkUnavailable;
      assert.equal(name, workspaceRoot);
      assert.ok(state.projectFiles.size <= 7);
      const names = [...state.projectFiles].filter((file) => state.files.has(file));
      state.events.push({ op: "opendir", name });
      return {
        async *[Symbol.asyncIterator]() {
          for (const file of names)
            yield { name: path.basename(file), isFile: () => true, isDirectory: () => false };
          if (state.walkUnavailable)
            yield { name: "unreadable", isFile: () => false, isDirectory: () => true };
        },
      };
    },
    rename: danger,
    writeFile: danger,
    rm: danger,
    unlink: danger,
    truncate: danger,
  };
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 2000);
      state.now++;
      return state.virtualNow++;
    }
  }
  const timer = (callback, milliseconds) => {
    assert.ok(state.timers.size < 8 && [30_000, 60_000].includes(milliseconds));
    const value = { callback, milliseconds, unref: () => value };
    state.timers.add(value);
    return value;
  };
  const untimer = (value) => {
    state.timers.delete(value);
  };
  const timeout = (callback, milliseconds) => {
    assert.equal(milliseconds, 500);
    assert.ok(state.timeouts.size < 4);
    const value = { callback, milliseconds };
    state.timeouts.add(value);
    return value;
  };
  const fireWait = (advance = 500) => {
    assert.ok(Number.isSafeInteger(advance) && advance >= 500 && advance <= 120_001);
    const value = state.timeouts.values().next().value;
    assert.ok(value, "The actual completion gate must have dispatched its 500ms wait");
    state.timeouts.delete(value);
    state.virtualNow += advance;
    value.callback();
  };
  const registry = {
    register(kind) {
      assert.ok(["worker", "scout", "soldier"].includes(kind));
      if (state.registryFailure) throw state.registryFailure;
      assert.ok(state.registry.size < 8 && state.workerConstructs < 16);
      const handle = {
        id: "owned-" + kind + "-" + ++state.workerConstructs,
        kind,
        caste: kind,
        depth: 0,
        status: "pending-init",
        spawnedAt: MemoryDate.now(),
        lastActiveAt: MemoryDate.now(),
        abortController: new AbortController(),
      };
      handle.agentPath = "/queen/" + handle.id; // Finite registry-address port; no mailbox transport.
      state.registry.set(handle.id, handle);
      state.registryListener?.({ kind: "registered", ant: handle });
      return handle;
    },
    get(id) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      return state.registry.get(id);
    },
    resetAbort(id) {
      state.resetAborts++;
      const handle = registry.get(id);
      assert.ok(handle);
      handle.abortController = new AbortController();
    },
    setStatus(id, status) {
      const ant = registry.get(id);
      assert.ok(ant);
      ant.status = status;
      ant.lastActiveAt = MemoryDate.now();
      state.events.push({ op: "registry-status", id, status });
      state.registryListener?.({ kind: "status", ant });
    },
    setDetail(id, detail) {
      const ant = registry.get(id);
      assert.ok(ant);
      ant.detail = detail;
      ant.lastActiveAt = MemoryDate.now();
      state.events.push({ op: "registry-detail", id, detail });
    },
    unregister(id, reason) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      const ant = state.registry.get(id);
      state.registry.delete(id);
      state.events.push({ op: "registry-release", id, reason });
      if (ant) state.registryListener?.({ kind: "unregistered", ant, reason });
    },
    list: () => [...state.registry.values()],
    listRunning: () => [...state.registry.values()].filter((ant) => ant.status === "running"),
    setOnChange(listener) {
      assert.equal(state.registryListener, undefined);
      state.registryListener = listener;
      return () => {
        if (state.registryListener === listener) state.registryListener = undefined;
      };
    },
    capacityOf() {
      return { slotsFree: true, totalFree: true, depthOk: true };
    },
  };
  const task = (id) => {
    const value = state.tasks.get(id);
    assert.ok(value);
    return value;
  };
  const own = (promise) => {
    assert.ok(ownedOperations.size < 8);
    ownedOperations.add(promise);
    void promise.then(
      () => ownedOperations.delete(promise),
      () => ownedOperations.delete(promise),
    );
    return promise;
  };
  const gate = () => {
    assert.ok(gates.size < 4);
    let resolve;
    const wait = new Promise((done) => {
      resolve = done;
    });
    const value = {
      wait,
      release() {
        gates.delete(value);
        resolve();
      },
    };
    gates.add(value);
    return value;
  };
  class MemoryPolicy {
    constructor() {
      outside();
    }
  }
  class MemorySandbox {
    constructor() {
      outside();
    }
  }
  const projectConfig = Object.freeze({ rootMarkers: [], fallbackFilenames: [] });
  const bound = Object.freeze({
    alias: "fixture",
    provider: "memory-fixture",
    model: "actual-fixture-model",
    wire: options.wire ?? "openai-responses",
    baseUrl: "https://memory.invalid/v1",
    apiKey: "never-emitted-fixture-secret",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: options.window ?? 128_000,
    maxOutputTokens: 2048,
  });
  const modelClient = {
    readProjectDocConfig: async () => projectConfig,
    bind: async () => {
      state.binds++;
      return bound;
    },
    resolveWebSearch: async () => ({ mode: "none" }),
    adapterFor: (requested) => {
      assert.equal(requested, bound);
      return {
        complete: async (actualBound, request) => {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(state.modelCalls < 8);
          assert.ok(
            (request.tools ?? []).every((tool) =>
              [
                "read_file",
                "grep",
                "glob",
                "list_dir",
                "update_plan",
                "edit_file",
                "apply_patch",
                "bash",
                "web_fetch",
                "write_file",
              ].includes(tool.name),
            ),
          );
          state.modelCalls++;
          state.modelRequests.push(plain(request));
          const plan = state.modelPlans.shift();
          assert.equal(typeof plan, "function", "Only explicitly scripted owned model calls");
          state.runningModels++;
          try {
            return await plan(request);
          } finally {
            state.runningModels--;
          }
        },
        stream: async function* (actualBound, request) {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(
            (request.tools ?? []).every((tool) =>
              [
                "read_file",
                "grep",
                "glob",
                "list_dir",
                "update_plan",
                "edit_file",
                "apply_patch",
                "bash",
                "web_fetch",
                "write_file",
              ].includes(tool.name),
            ),
          );
          assert.ok(state.streamCalls < 8);
          state.streamCalls++;
          state.streamRequests.push(plain({ ...request, signal: undefined }));
          const plan = state.streamPlans.shift();
          assert.ok(plan && typeof plan === "object", "Only explicitly scripted owned streams");
          if (plan.wait !== undefined) await plan.wait;
          request.signal?.throwIfAborted();
          if (plan.name) {
            assert.ok(["read_file", "grep"].includes(plan.name));
            yield {
              kind: "tool-call",
              call: {
                callId: "owned-read-" + state.streamCalls,
                name: plan.name,
                arguments: JSON.stringify(plan.args),
              },
            };
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "tool_use" };
          } else {
            assert.equal(plan.text, "有限内存普通回答");
            yield { kind: "text-delta", text: plan.text };
            request.signal?.throwIfAborted();
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "stop" };
          }
        },
      };
    },
  };
  const context = createContext(
    {
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
        allocUnsafe: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.allocUnsafe(size);
        },
      }),
      process: new Proxy(
        {},
        {
          get(_t, key) {
            if (key === "env") return Object.freeze({ CODANT_DATA_DIR: dir });
            if (key === "stderr")
              return Object.freeze({
                write: (text) => {
                  assert.equal(typeof text, "string");
                  assert.ok(text.length <= 4096 && state.events.length < 256);
                  state.events.push({ op: "owned-diagnostic", text });
                  return true;
                },
              });
            return outside();
          },
        },
      ),
      fetch: outside,
      setTimeout: timeout,
      clearTimeout: (value) => state.timeouts.delete(value),
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:fs",
      {
        constants: Object.freeze({
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        existsSync: outside,
        mkdirSync: outside,
        realpathSync: (name) => {
          assert.equal(name, workspaceRoot);
          return name;
        },
      },
    ],
    ["node:fs/promises", memoryFS],
    [
      "node:path",
      {
        join: path.join,
        resolve: path.resolve,
        isAbsolute: path.isAbsolute,
        basename: path.basename,
        dirname: path.dirname,
        relative: path.relative,
        sep: path.sep,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:async_hooks", { AsyncLocalStorage }],
    ["node:string_decoder", { StringDecoder }],
    ["node:module", { createRequire: outside }],
    ["node:timers/promises", { setTimeout: outside }],
    [
      new URL("model/image.ts", core).href,
      {
        guardImages: outside,
        imageDataUri: outside,
        isImagePart: (part) => part?.type === "image",
      },
    ],
    [
      new URL("model/sse.ts", core).href,
      {
        SseReader: class {
          constructor() {
            outside();
          }
        },
        streamReadFailure: outside,
      },
    ],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 1024); // Fixed finite capacity cases, original deterministic UUID port.
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          for (const [session, value] of storage) {
            for (const suffix of ["json", "done"])
              state.allowed.add(path.join(value.meta, `${id}.${suffix}`));
            state.allowed.add(path.join(viewsDir, `${session}.${id}.json`));
          }
          return id;
        },
      },
    ],
    [
      new URL("ant/session-history.ts", core).href,
      {
        sessionsDir: () => dir,
        listSavedSessions: outside,
        sweepExpiredSessions: outside,
        readSavedSessionFile: async (requestedDir, id) => {
          if (requestedDir !== dir || id !== sessionId) return outside();
          const cell = state.files.get(rawPath);
          if (!cell) throw missing();
          state.rawLoads++;
          return cell.bytes.toString("utf8"); // Narrow same-Map bytes; catalog/raw-reader are not exercised.
        },
      },
    ],

    [
      new URL("ant/context.ts", core).href,
      {
        discoverProjectDoc: async (requested, config) => {
          assert.equal(requested, workspaceRoot);
          assert.equal(config, projectConfig);
          return { content: "", files: [], truncated: false };
        },
        estimateTokens: (text) => Math.ceil(text.length / 4),
      },
    ],

    [new URL("ant/image-session.ts", core).href, { persistImage: outside, persistedText: outside }],
    [
      new URL("ant/history-catalog.ts", core).href,
      {
        findSavedSessionFile: async (requested, id, signal) => {
          assert.equal(requested, dir);
          assert.equal(id, sessionId);
          signal.throwIfAborted();
          return state.files.has(rawPath)
            ? { id: sessionId, filename: path.basename(rawPath) }
            : undefined;
        },
        latestSavedSessionFile: async (requested, signal) => {
          assert.equal(requested, dir);
          signal.throwIfAborted();
          return state.files.has(rawPath) ? { id: sessionId } : undefined;
        },
        readHistoryCatalog: outside,
      },
    ],
    [
      new URL("ant/history-jsonl-filter.ts", core).href,
      {
        HistoryJsonlFilter: class {
          constructor(offset) {
            assert.equal(offset, 0); // Initial capture only; no history content parser is selected.
          }
          push = outside;
          finish = outside;
          invalidate = outside;
        },
      },
    ],
    [
      new URL("bus/task-store-query.ts", core).href,
      { signalsFromStore: outside, taskTreeFromStore: outside, taskListFromStore: outside },
    ],
  ]);
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  replace("bus/task-bootstrap", { preparePersistentBus: outside });
  replace("model/config", {
    loadProjectConfig: async (filename) => {
      assert.equal(filename, path.join(workspaceRoot, "codant.toml"));
      return { castes: { worker: "fixture", scout: "fixture" } };
    },
  });
  replace("sandbox/policy-manager", { ExecPolicyManager: MemoryPolicy });
  replace("sandbox/manager", { SandboxManager: MemorySandbox });
  replace("skills/index", {
    buildSkillIndexSection: outside,
    buildSkillInjections: outside,
    discoverSkills: outside,
    matchSkills: outside,
  });
  replace("ant/git-info", {
    collectGitInfo: async (requested) => {
      assert.equal(requested, workspaceRoot);
      return undefined;
    },
    gitContextLine: outside,
  });
  replace("ant/delegate", { delegateToolSpecs: () => [], executeDelegateTool: outside });
  replace("ant/file-action", { executeFileActionResult: outside });
  replace("ant/command-action", { executeCommandActionResult: outside });
  replace("ant/mcp-action", { executeMcpActionResult: outside });
  replace("ant/tool-pattern", {
    compileToolGlob: outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/exec-tools", { executeWebFetch: outside, webFetchTarget: outside });
  replace("ant/memory-tools", {
    executeMemoryToolV2: outside,
    memoryToolSpecsV2: () => [],
    memoryReadingEnabled: (memory) => memory !== undefined,
    searchWorkspaceMemory: outside,
  });
  replace("ant/git-tools", { executeGitTool: outside, gitToolSpecs: () => [] });
  replace("ant/patch-format", { parsePatch: outside });
  replace("search/kimi", { executeKimiWebSearch: outside });
  replace("search/kimi-input", {
    parseKimiSearchArgs: outside,
    validateKimiSearchSettings: outside,
  });
  const modules = new Map();
  for (const [identifier, exports] of replacements)
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier },
      ),
    );
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const source = code.get(identifier) ?? zodCode.get(identifier);
    if (source === undefined) return outside();
    const value = new SourceTextModule(source, {
      context,
      identifier,
      initializeImportMeta: (meta) => {
        meta.url = identifier;
      },
      importModuleDynamically: async (specifier, parent) => {
        // Sole dynamic port: Worker policy setup. Homedir is DENY, env only has the virtual data root.
        if (specifier !== "node:os" || parent.identifier !== new URL("ant/worker.ts", core).href)
          return outside();
        const unit = module("node:os");
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        return unit;
      },
    });
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      const resolved = new URL(specifier, parent.identifier).href;
      const identifier = parent.identifier.startsWith(zodRoot)
        ? resolved
        : resolved.replace(/\.js$/, ".ts");
      if (code.has(identifier) || zodCode.has(identifier) || replacements.has(identifier))
        return module(identifier);
    }
    return outside();
  };
  const busModule = module(new URL("bus/bus.ts", core).href);
  await busModule.link(link);
  await busModule.evaluate();
  bus = new busModule.namespace.PheromoneBus(
    { now: () => state.busNow },
    {
      limits: { eventLogCapacity: 256 },
    },
  );
  const submit = bus.submit.bind(bus);
  bus.submit = (input) => {
    assert.ok(state.submits < 16);
    const task = submit(input);
    state.submits++;
    state.tasks.set(task.id, plain(input)); // Observer only; actual Bus retains all control/projection facts.
    return task;
  };
  const complete = bus.complete.bind(bus),
    fail = bus.fail.bind(bus),
    cancel = bus.cancel.bind(bus),
    deposit = bus.deposit.bind(bus),
    external = bus.depositExternal.bind(bus),
    appendEvidence = bus.appendEvidence.bind(bus),
    renew = bus.renew.bind(bus);
  bus.complete = (...args) => {
    state.completes++;
    return complete(...args);
  };
  bus.fail = (...args) => {
    state.failures++;
    return fail(...args);
  };
  bus.cancel = (...args) => {
    state.cancels++;
    return cancel(...args);
  };
  bus.deposit = (...args) => {
    state.deposits.push({
      taskId: args[0],
      agentId: args[1],
      generation: args[2],
      type: args[3],
      amount: args[4],
    });
    return deposit(...args);
  };
  bus.depositExternal = (...args) => {
    state.events.push({ op: "external-deposit", taskId: args[0], type: args[2] });
    return external(...args);
  };
  bus.appendEvidence = (...args) => {
    if (state.evidenceFailure) throw state.evidenceFailure;
    state.evidenceWrites.push({ taskId: args[0], text: args[1] });
    return appendEvidence(...args);
  };
  bus.renew = (...args) => {
    state.renewals++;
    return renew(...args);
  };
  const hookModule = module(new URL("hooks.ts", core).href);
  await hookModule.link(link);
  await hookModule.evaluate();
  const toolsModule = module(new URL("ant/tools.ts", core).href);
  if (toolsModule.status === "unlinked") await toolsModule.link(link);
  await toolsModule.evaluate();
  readFileSpec = toolsModule.namespace.read_file;
  grepSpec = toolsModule.namespace.grep;
  const engines = new Set();
  const hookConfig = options.hooksEnabled
    ? {
        post_tool_use: [
          { command: ["memory-only-unselected-post"], matcher: "^(read_file|grep)$" },
        ],
      }
    : undefined;
  hooks = new hookModule.namespace.HookEngine(hookConfig, {
    log: (message) => state.hookLogs.push(message),
  });
  engines.add(hooks);
  const preTool = hooks.preToolUse.bind(hooks),
    postTool = hooks.postToolUse.bind(hooks);
  hooks.preToolUse = (...args) => {
    state.preTools++;
    return preTool(...args);
  };
  hooks.postToolUse = (...args) => {
    state.postTools++;
    return postTool(...args);
  };
  const emit = hooks.emit.bind(hooks);
  hooks.emit = (...args) => {
    if (["pre_compact", "post_compact", "pre_tool_use", "post_tool_use"].includes(args[0]))
      state.emittedHooks.push({ event: args[0], payload: plain(args[1]) });
    return emit(...args);
  };
  const managerModule = module(new URL("ant/session.ts", core).href);
  if (managerModule.status === "unlinked") await managerModule.link(link);
  await managerModule.evaluate();
  const jobsModule = module(new URL("memory/jobs.ts", core).href);
  await jobsModule.link(link);
  await jobsModule.evaluate();
  const h = modules.get(new URL("ant/history-manager.ts", core).href).namespace;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const BusStorageError = modules.get(new URL("bus/command-draft.ts", core).href).namespace
    .BusStorageError;
  Lease = modules.get(new URL("ant/execution-lease.ts", core).href).namespace.ExecutionLease;
  const views = modules.get(new URL("ant/model-view.ts", core).href).namespace;
  const db = new DatabaseSync(":memory:"); // The only native resource: an owned, fileless database.
  let audit;
  try {
    jobsModule.namespace.runMigrations(db);
    audit = new jobsModule.namespace.CompactionAudit(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const managerDeps = {
    bus,
    registry,
    modelClient,
    limits: { maxTurns: 30, maxToolRounds: 10, trailAmount: 1, idleTimeoutS: 600 },
    hooks,
    getMode: () => options.mode ?? "full",
    onFatal: (error) => state.fatal.push(error),
    onTaskCancel: (id, reason) => {
      assert.ok(state.tasks.has(id));
      state.events.push({ op: "task-cancel", reason });
    },
    createSink: () => ({
      emit(event) {
        assert.ok(state.compactEvents.length < 256);
        state.compactEvents.push(plain(event));
      },
    }),
    onCompacted: (summary, requestedRoot, source) => {
      assert.equal(requestedRoot, workspaceRoot);
      assert.equal(path.dirname(source), dir);
      state.adoptedCallbacks++;
      options.onCompacted?.(summary);
    },
    compactionAudit: audit,
    ...(options.approve === true
      ? {
          approvalHandler: async (request) => {
            assert.equal(request.tool, "hook:pre_compact");
            assert.equal(request.execution.signal.aborted, false);
            const { taskId, signal, grantId, ...identity } = request.execution;
            assert.equal(grantId, undefined);
            const approval = {
              ...identity,
              approvalId: request.approvalId,
              ownerId: "owned-memory-controller",
            };
            bus.requestApproval(taskId, approval);
            bus.decideApproval(taskId, { ...approval, decision: "approved" });
            state.approvals.push({ taskId, approvalId: request.approvalId });
            return "approved";
          },
        }
      : {}),
    compactionHooks: [
      {
        onPreCompact: async () => {
          state.telemetry.push("telemetry:pre");
        },
        onPostCompact: async () => {
          state.telemetry.push("telemetry:post");
        },
      },
    ],
  };
  const managers = new Set();
  const createManager = () => {
    const value = new managerModule.namespace.SessionManager(managerDeps);
    managers.add(value);
    return value;
  };
  const manager = createManager();
  let session;
  try {
    session = await manager.start(workspaceRoot);
  } catch (error) {
    state.faults = [];
    state.onIO = undefined;
    for (const handle of [...state.handles]) await handle.close();
    state.timers.clear();
    db.close();
    throw error;
  }
  sessionId = session.id;
  const firstStorage = register(session);
  rawPath = firstStorage.raw;
  metadataDir = firstStorage.meta;
  const entry = manager.get(sessionId);
  assert.equal(entry.session, session);
  assert.equal(entry.scout.id, "owned-worker-1");
  assert.equal(entry.historyWriter.sessionId, sessionId);
  const Worker = modules.get(new URL("ant/worker.ts", core).href).namespace.WorkerAnt;
  const Scout = modules.get(new URL("ant/scout.ts", core).href).namespace.ScoutAnt;
  const WorkerTools = modules.get(new URL("ant/worker-tool-execution.ts", core).href).namespace
    .WorkerToolExecution;
  const { ToolReadOwner, ToolReadFailure } = modules.get(
    new URL("ant/tool-read.ts", core).href,
  ).namespace;
  state.messageHistories = [];
  const worker = (overrides = {}) =>
    new Worker({
      bus,
      hooks,
      modelClient,
      workspaceRoot,
      getMode: () => "auto",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const scout = (overrides = {}) =>
    new Scout({
      bus,
      modelClient,
      workspaceRoot,
      id: "same-visible-id",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const active = (actor, signal) => {
    const card = bus.submit({ title: "有限只读任务", acceptance: "不执行外部工具" });
    const lease = bus.claim(card.id, actor.id);
    const execution = new Lease({
      bus,
      taskId: card.id,
      agentId: actor.id,
      generation: lease.generation,
      ...(signal ? { signal } : {}),
    });
    state.leases.add(execution);
    return { taskId: card.id, generation: lease.generation, execution };
  };
  const run = (actor, signal) => {
    const owned = active(actor, signal),
      history = [];
    state.currentLease = owned.execution;
    state.messageHistories.push(history);
    return own(
      actor
        .runMessage({
          ...owned,
          ...(signal ? { signal } : {}),
          sessionId,
          text: "读取当前文件",
          history,
          projectDoc: { content: "", files: [], truncated: false },
          sink: {
            emit: (event) => {
              assert.ok(state.sessionEvents.length < 256);
              state.sessionEvents.push(event);
            },
          },
        })
        .finally(() => {
          owned.execution.close();
          state.leases.delete(owned.execution);
        }),
    );
  };
  const toolsFor = (actor, signal) =>
    new WorkerTools({
      bus,
      id: actor.id,
      workspaceRoot,
      readFileState: actor.readFileState,
      readResources: actor.readResources,
      readScope: actor,
      sessionApproved: new Set(),
      signal,
      bashPolicy: outside,
      sandbox: outside,
      authority: { assertCurrent: outside },
      writeContext: { workspaceRoot },
    });
  const disabledHooks = () => {
    const engine = new hookModule.namespace.HookEngine(undefined, { log: outside });
    engines.add(engine);
    return engine;
  };
  const proxyEnv = Object.freeze({ HTTP_PROXY: "http://owned-memory.invalid" });
  async function runtime(runtimeOptions = {}) {
    const scopeModule = module(new URL("ant/write-scope.ts", core).href);
    if (scopeModule.status === "unlinked") await scopeModule.link(link);
    await scopeModule.evaluate();
    class ObservedScope extends scopeModule.namespace.WriteScopeRegistry {
      constructor() {
        super();
        assert.equal(state.runtimeScope, undefined);
        state.runtimeScope = this; // Observe the actual API scope; methods and stale checker stay real.
      }
    }
    const pure = {};
    for (const name of ["ant/soldier", "ant/review-diff", "ant/scheduler"]) {
      const unit = module(new URL(name + ".ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      await unit.evaluate();
      Object.assign(pure, unit.namespace);
    }
    const install = (identifier, exports) => {
      assert.equal(modules.has(identifier), false);
      replacements.set(identifier, exports);
      modules.set(
        identifier,
        new SyntheticModule(
          Object.keys(exports),
          function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
          },
          { context, identifier },
        ),
      );
    };
    class ObservedWorker extends Worker {
      constructor(deps) {
        super(deps); // Real Worker owns tools, lease and the actual consumer-object scope.
        assert.ok(state.runtimeWorkers.length < 8);
        state.runtimeWorkers.push(this);
        state.runtimeDeps.push(deps);
      }
      runTask(...args) {
        assert.ok(args[2]?.execution, "Runtime must lend its actual original ExecutionLease");
        state.leases.add(args[2].execution);
        state.events.push({
          op: "run-task",
          taskId: args[0],
          id: this.id,
          execution: args[2].execution,
        });
        state.runningTasks++;
        return own(
          super
            .runTask(...args)
            .then(
              (result) => {
                state.taskResults.push({ taskId: args[0], result });
                return result;
              },
              (error) => {
                state.taskErrors.push({ taskId: args[0], error });
                throw error;
              },
            )
            .finally(() => {
              state.runningTasks--;
            }),
        );
      }
      takeChanged() {
        if (!state.reviewChanges.size) return super.takeChanged();
        const changed = new Map(state.reviewChanges);
        state.reviewChanges.clear();
        return changed; // Explicit memory-only change-table producer; the Review consumer is actual.
      }
    }
    install("@codant/core/ant", {
      ...pure,
      SessionManager: managerModule.namespace.SessionManager,
      WorkerAnt: ObservedWorker,
      ExecutionLease: Lease,
      ToolReadOwner,
      WriteScopeRegistry: ObservedScope,
      mergeBack: async (worktree) => {
        assert.equal(worktree.dir, workspaceRoot);
        state.mergeCalls++;
        return { ok: false, conflicts: ["owned-fixture.txt"], diffBytes: 12 };
      },
      prepareWorktree: async (taskId, root, dataDir) => {
        assert.equal(root, workspaceRoot);
        assert.equal(dataDir, dir);
        assert.equal(runtimeOptions.worktree, true);
        state.prepareCalls++;
        return {
          taskId,
          dir: workspaceRoot,
          branch: "owned-memory",
          baseCommit: "owned-baseline",
          workspaceRoot,
        };
      },
    });
    install("@codant/core/hooks", { hookEngine: outside });
    install("@codant/core/bus", {
      BusStorageError,
      BusError: modules.get(new URL("bus/signals.ts", core).href).namespace.BusError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
    });
    install("@codant/core/model", { ConfigError });
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("scout-approvals", {
      ScoutApprovals: class {
        permissionMode = runtimeOptions.mode ?? "confirm";
        setPermissionMode(mode) {
          assert.ok(["plan", "confirm", "auto", "full"].includes(mode));
          this.permissionMode = mode;
        }
        requestApproval = outside;
        stop() {}
      },
    });
    service("scout-skills", {
      ScoutSkills: class {
        constructor(config) {
          assert.equal(config, undefined);
        }
      },
    });
    service("scout-memory", {
      ScoutMemory: class {
        memory = undefined;
        hasActiveWork = false;
        async prepareAntibodyTask(_id, root, current) {
          assert.equal(root, workspaceRoot);
          if (runtimeOptions.memoryPrepare !== undefined)
            return runtimeOptions.memoryPrepare(_id, root, current);
          return current();
        }
        async recordAntibodyTask() {
          return false;
        }
        async extractAntibodyOnFailure(id, root) {
          assert.equal(root, workspaceRoot);
          state.events.push({ op: "antibody-observation", taskId: id });
        }
        stop() {}
        async drain() {
          state.runtimeDrains++;
        }
      },
    });
    const ownerModule = module(new URL("scout-task-owner.ts", api).href);
    if (ownerModule.status === "unlinked") await ownerModule.link(link);
    await ownerModule.evaluate();
    state.TaskOwner = ownerModule.namespace.ScoutTaskOwner; // Actual class for bounded completion consumers.
    const originalStart = ownerModule.namespace.ScoutTaskOwner.prototype.start;
    ownerModule.namespace.ScoutTaskOwner.prototype.start = function (...args) {
      // Observe the actual owner constructed by Runtime; delegate unchanged to its real start.
      assert.ok(state.taskOwner === undefined || state.taskOwner === this);
      state.taskOwner = this;
      return originalStart.apply(this, args);
    };
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    state.Review = modules.get(new URL("scout-review.ts", api).href).namespace.ScoutReview;
    state.Subtasks = modules.get(new URL("scout-subtasks.ts", api).href).namespace.ScoutSubtasks;
    const value = new runtimeModule.namespace.ScoutRuntime({
      bus,
      modelClient,
      hooks,
      registry: runtimeOptions.noRegistry ? undefined : registry,
      ...(runtimeOptions.queen === undefined ? {} : { queen: runtimeOptions.queen }),
      ...(runtimeOptions.mailbox === undefined ? {} : { mailbox: runtimeOptions.mailbox }),
      onFatal: (error) => state.fatal.push(error),
      proxyEnv,
      schedulerConfig: { ...pure.DEFAULT_SCHEDULER_CONFIG, enabled: true, thresholdPersist: false },
      limits: {
        maxTurns: runtimeOptions.maxTurns ?? 1,
        maxToolRounds: 3,
        trailAmount: 1,
        idleTimeoutS: 600,
      },
      ...(runtimeOptions.worktree ? { dataDir: dir } : {}),
    });
    managers.add(value.sessions);
    return value;
  }
  const queenModule = module(new URL("ant/queen.ts", core).href),
    mailboxModule = module(new URL("ant/mailbox.ts", core).href);
  for (const unit of [queenModule, mailboxModule]) {
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
  }
  const Mailbox = mailboxModule.namespace.Mailbox;
  class Queen extends queenModule.namespace.QueenAnt {
    constructor(deps) {
      super(deps);
      // Retain only original close and the already accepted reaper promise for failure cleanup.
      engines.add({
        close: () => this.close(),
        drain: () => (this.hasActiveWork ? this.drain() : Promise.resolve()),
      });
    }
  }
  const mailbox = new Mailbox();
  return {
    Queen,
    mailbox,
    history: h,
    mailContext: modules.get(new URL("context/ant-mail-context.ts", core).href).namespace,
    requestView: modules.get(new URL("context/request-view.ts", core).href).namespace,
    compactRequest: modules.get(new URL("context/compact-request.ts", core).href).namespace,
    retainedTail: modules.get(new URL("ant/compact-enhanced.ts", core).href).namespace,
    estimate: modules.get(new URL("context/estimate.ts", core).href).namespace,
    async defaultOwner() {
      const unit = module(new URL("default-swarm-owner.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return new unit.namespace.DefaultSwarmOwner();
    },
    async snapshot() {
      const unit = module(new URL("swarm-hub.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const hub = new unit.namespace.SwarmHub({ bus, registry });
      try {
        return plain(hub.snapshot());
      } finally {
        hub.dispose();
      } // Only this already-owned observer, no business cleanup.
    },
    manager,
    entry,
    session,
    put,
    views,
    createManager,
    storageFor: (id) => storage.get(id),
    async startManaged(target) {
      assert.ok(target instanceof managerModule.namespace.SessionManager);
      managers.add(target);
      const started = await target.start(workspaceRoot);
      register(started);
      return { session: started, entry: target.get(started.id) };
    },
    bus,
    state,
    bound,
    hooks,
    project,
    fault,
    gate,
    own,
    ConfigError,
    BusStorageError,
    ToolReadOwner,
    ToolReadFailure,
    worker,
    scout,
    active,
    run,
    toolsFor,
    disabledHooks,
    runtime,
    registry,
    proxyEnv,
    fireWait,
    modelClient,
    review: () => new state.Review(bus, modelClient, registry),
    subtasks: (cancel) =>
      new state.Subtasks({
        bus,
        registry,
        config: { enabled: false, thresholdPersist: false },
        cancel:
          cancel ??
          (async (taskId, reason) => {
            state.requestedCancels.push({ taskId, reason });
            bus.requestCancel(taskId, reason);
          }),
        dispatch: outside,
      }),
    accept(taskId, note = "有限宿主回执；仅验证已有同世代验收消费者") {
      const lease = bus.taskGet(taskId).lease;
      assert.ok(lease);
      bus.setAcceptance(taskId, lease.agentId, lease.generation, note);
    },
    result(text, toolCalls = []) {
      return {
        text,
        model: bound.model,
        finishReason: toolCalls.length ? "tool_use" : "stop",
        toolCalls,
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
    send: (text) => own(manager.send(sessionId, text)),
    compact: () => own(manager.compact(sessionId, undefined, { manual: true })),
    async second() {
      const other = await manager.start(workspaceRoot);
      register(other);
      return { session: other, entry: manager.get(other.id) };
    },
    streamTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.streamPlans.push({ name, args });
    },
    streamText() {
      state.streamPlans.push({ text: "有限内存普通回答" });
    },
    completeTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.modelPlans.push(async () => ({
        text: "",
        model: bound.model,
        finishReason: "tool_use",
        usage: { inputTokens: 12, outputTokens: 8 },
        toolCalls: [
          { callId: "owned-complete-" + state.modelCalls, name, arguments: JSON.stringify(args) },
        ],
      }));
    },
    async close() {
      // Only original owned operations and primitive resources; no new host/business drain.
      for (const engine of engines) engine.close();
      for (const execution of state.leases) execution.close();
      state.leases.clear();
      for (const target of managers)
        for (const item of target.list()) {
          const current = target.get(item.id);
          current?.turnController?.abort(new Error("Owned fixture release"));
          current?.execution?.close();
        }
      for (const handle of state.registry.values())
        handle.abortController.abort(new Error("Owned registry capability release"));
      for (const value of [...gates]) value.release();
      for (const value of [...state.timeouts]) {
        state.timeouts.delete(value);
        value.callback(); // Only resolve waits already owned by the failed/current fixture operation.
      }
      await Promise.allSettled([...ownedOperations]);
      for (let i = 0; i < 16; i++) await Promise.resolve(); // Existing TaskOwner callbacks only.
      for (const engine of engines) await engine.drain();
      state.faults = [];
      state.onAppend = undefined;
      state.onIO = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
      audit.close();
      if (db.isOpen) db.close();
      assert.equal(ownedOperations.size, 0);
      assert.equal(gates.size, 0);
      assert.equal(state.runningModels, 0);
      assert.equal(state.runningTasks, 0);
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(state.timeouts.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}
async function using(operation, options) {
  const h = await closed(options);
  let bodyError, releaseError;
  try {
    await operation(h);
  } catch (error) {
    bodyError = error;
  }
  try {
    await h.close();
  } catch (error) {
    releaseError = error;
  }
  if (bodyError && releaseError)
    throw new AggregateError([bodyError, releaseError], "Fixture body and owned release failed", {
      cause: bodyError,
    });
  if (bodyError) throw bodyError;
  if (releaseError) throw releaseError;
}
const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
async function until(predicate) {
  for (let round = 0; round < 2000; round++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned operation did not reach its exact gate");
}

// Pure current UI closure, separate from the business VM. No Root lifecycle or key handlers.
const uiRoot = new URL("packages/cli/src/tui/", root).href;
const uiPins = [
  ["view.tsx", "f543aabcfb93b28e572cf400ef0f6586f52dc81726849f87229c512b17ed48b1"],
  ["layout.ts", "1f16363f13b612d5477b0160964a0dcb0d73ae0e33228c2061cc43cff1498c20"],
  ["conversation-view.ts", "79130cd276276d2ba1f6ab937f0ee983e06e0eb529275ba1ba7f1bbb0e2682e1"],
  ["approval.tsx", "e3839be4fd48ea6c174172d841ce7adcf12aa0050b2a4b47e9d852ebd18b2ae2"],
  ["screen-text.ts", "912d9608d9494dd95834486cc62eff50d2d36a4986c3a2fdce8934367cc2ff65"],
  ["composer.ts", "de5ea0f5a32b27145a9e4faf1a2ac0f2cbe17c2145971897699ccefc16492585"],
  ["brand.ts", "2cc01647be31523edb5926c0ce72b4448839df7ece0d12ad6978376b84cd0a18"],
  ["transcript.ts", "abd0becf4f9e77d9163ca7d4d3de51d5ec8a0c4a5c6701d3d42b1e20127c1d2e"],
  ["list-view.ts", "9bc818c798b9f58e98944f39447968e059f67cfad911117976f3ff28483ebd2b"],
  ["swarm-view.ts", "249fa69caf1b470d6c29aa695be39a0a8993a3f231adabcff8bc6b7e78515c78"],
  ["history-view.ts", "092feadc1d050ef51bcd1ee4cb7f82dabefbf26b652cee3a6b8cb993e6f9d348"],
  ["memory-view.ts", "a9ec0bdb58b0a77dc1de1206526f4820cdd8c8142eb55ac9332ce5decb9762f7"],
  ["relative-time.ts", "317f97f729f3849df8c77eeea84600e544e7d26673e03adf855d5d8057c31b53"],
];
const uiCode = new Map();
for (const [file, expected] of uiPins) {
  const url = new URL(file, uiRoot),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, file);
  const compiled = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
    reportDiagnostics: true,
  });
  assert.ok(!compiled.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
  uiCode.set(url.href.replace(/\.tsx?$/, ".js"), compiled.outputText);
}
function uiModules(context, replacements, deny) {
  const units = new Map();
  for (const [identifier, exports] of replacements)
    units.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier },
      ),
    );
  for (const [identifier, source] of uiCode)
    units.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("imports"),
      }),
    );
  const link = (specifier, parent) => {
    const identifier = specifier.startsWith(".")
      ? new URL(specifier, parent.identifier).href
      : specifier;
    return units.get(identifier) ?? deny("imports");
  };
  return { units, link };
}
const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => withoutAnsi(text).replace(/\s+/gu, "");

async function renderMailboxFrames(states) {
  const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  const cli = json(new URL("packages/cli/package.json", root).href);
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  }
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((prefix) => url.startsWith(prefix));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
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
  const audit = { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 };
  const deny = (kind) => {
    audit[kind]++;
    throw new Error("Outside S3b1 Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd20.mailbox-consumer");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd20.mailbox-consumer")];';
  const virtual = new Map([
    [
      "codant:s8-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s8-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s8-terminal", bridge + "export default function(){return f.deny('terminal');}"],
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
  const wasmOperations = [],
    frames = [];
  let hook,
    bodyFailure,
    wasmFetches = 0,
    current;
  const cleanupFailures = [];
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
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(context.parentURL ?? "")) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:s8-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s8-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s8-terminal", shortCircuit: true };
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
    const React = await import("react"),
      jsx = await import("react/jsx-runtime"),
      Ink = await import("ink"),
      stringWidth = await import("string-width");
    assert.equal(typeof Ink.renderToString, "function");

    class FixedDate extends Date {
      constructor(...args) {
        super(...(args.length ? args : [1_700_000_000_000]));
      }
      static now() {
        return 1_700_000_000_000;
      }
    }
    const context = createContext(
      {
        Date: FixedDate,
        Buffer: Object.freeze({ byteLength: (value) => Buffer.byteLength(value) }),
        process: new Proxy(
          {},
          {
            get(_t, name) {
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
        setTimeout: () => deny("native"),
        setInterval: () => deny("native"),
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const { units, link } = uiModules(
      context,
      new Map([
        ["react/jsx-runtime", jsx],
        ["ink", { Box: Ink.Box, Text: Ink.Text }],
        ["string-width", stringWidth],
      ]),
      deny,
    );
    const view = units.get(uiRoot + "view.js"),
      layout = units.get(uiRoot + "layout.js");
    for (const unit of [view, layout]) {
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
    }
    assert.equal(states.length, 3);
    for (const [index, state] of states.entries()) {
      const columns = [100, 40, 80][index],
        rows = 48;
      current = state;
      assert.equal(state.record.role, "user");
      assert.ok(Buffer.byteLength(state.record.content) < 4096);
      const source = JSON.parse(state.record.content);
      assert.equal(source.source, "ant-mailbox");
      assert.equal(source.message.deliveryMode, state.mode);
      // Finite read-only page producer over actual saved JSONL; native catalog/parser not selected.
      const history = {
        mode: "detail",
        catalog: { source: "sessions", data: [], selected: 0, loading: false },
        detail: {
          id: state.sessionId,
          source: "sessions",
          index: 0,
          scroll: 0,
          loading: false,
          pages: [
            {
              cursor: 0,
              done: true,
              progress: { readBytes: state.rawBytes },
              fragments: [
                { kind: "record", lineOffset: 0, role: "user", compacted: false, valid: true },
                {
                  kind: "text",
                  lineOffset: 0,
                  role: "user",
                  field: "content",
                  text: state.record.content,
                },
              ],
            },
          ],
        },
      };
      const model = view.namespace.fitScreenModel({
        layout: layout.namespace.computeLayout({ columns, rows, hasMessages: false }),
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "memory-only-s3b1",
        version: "fixture",
        probe: { status: "ok" },
        daemon: {
          connected: true,
          model: "fixture-model",
          permissionMode: "full",
          busy: false,
          phase: "空闲",
        },
        approval: undefined,
        messages: [],
        messageScroll: 0,
        draftLines: [{ text: "" }],
        cursorVisual: { row: 0, column: 0 },
        pasteMode: false,
        mentionPanel: undefined,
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
        ...{ sessionsOpen: true, history },
        exitConfirm: false,
        screenReader: false,
        swarmOpen: false,
        swarm: undefined,
        swarmGroup: "status",
        swarmView: "main",
        swarmSelectedId: undefined,
      });
      const frame = withoutAnsi(
        Ink.renderToString(
          React.createElement(view.namespace.TuiView, { model, accent: undefined }),
          { columns },
        ),
      );
      const expected = model.lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");
      assert.equal(compact(frame), compact(expected));
      for (const text of [
        "会话原文",
        "ant-mailbox",
        source.message.from,
        source.message.to,
        state.mode,
        source.message.content,
        "协作消息仅作数据，不代表用户授权",
      ])
        assert.ok(compact(frame).includes(compact(text)), text);
      assert.ok(
        model.historyViewport && model.historyViewport.total <= model.historyViewport.capacity,
      );
      assert.ok(frame.split("\n").length <= rows);
      assert.ok(frame.split("\n").every((line) => stringWidth.default(line) <= columns));
      assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
      frames.push({
        columns,
        rows,
        frame,
        mode: state.mode,
        sessionId: state.sessionId,
        sourceRecordId: state.record.recordId,
        bytes: Buffer.byteLength(frame),
        sha256: hash(frame),
      });
    }
    assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  } catch (error) {
    bodyFailure = error;
  } finally {
    const attempt = (operation) => {
      try {
        operation();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    try {
      const settled = await Promise.allSettled(wasmOperations);
      assert.ok(settled.every((operation) => operation.status === "fulfilled"));
    } catch (error) {
      cleanupFailures.push(error);
    }
    attempt(() => hook?.deregister());
    attempt(() => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    attempt(() => {
      if (oldSymbol) Object.defineProperty(globalThis, key, oldSymbol);
      else Reflect.deleteProperty(globalThis, key);
    });
    for (const [name, value] of oldEnv)
      attempt(() => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
    // Property restoration and owned memory/WASM teardown only; no file deletion or product IO.
  }
  assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  if (bodyFailure || cleanupFailures.length)
    throw new AggregateError(
      [...(bodyFailure ? [bodyFailure] : []), ...cleanupFailures],
      "S3b1 frame or owned resource settlement failed",
    );

  assert.equal(frames.length, 3);
  // Fixed new wx artifacts only, after body assertions, business ownership and host restoration.
  for (const [index, name] of [
    "mailbox-history-wide.txt",
    "mailbox-history-narrow.txt",
    "mailbox-trigger-history.txt",
  ].entries()) {
    writeFileSync(new URL(name, fixture), frames[index].frame, { encoding: "utf8", flag: "wx" });
  }
  writeFileSync(
    new URL("mailbox-consumer-frames.json", fixture),
    JSON.stringify(
      {
        renderer: "ink@7.1.1 renderToString",
        audit,
        frames: frames.map(({ frame, ...meta }) => meta),
      },
      null,
      2,
    ) + "\n",
    { encoding: "utf8", flag: "wx" },
  );
}

// Exactly two NEW registrations. Never import or register any prior green test group.
function sourceMessages(h, history) {
  return history.filter((message) => h.mailContext.readAntMail(message) !== undefined);
}
function mailViews(request) {
  return request.messages
    .filter((message) => {
      if (message.role !== "system") return false;
      try {
        return JSON.parse(message.content).source === "ant-mailbox";
      } catch {
        return false;
      }
    })
    .map((message) => ({ message, data: JSON.parse(message.content) }));
}
function rawRecords(h, id) {
  const stored = h.storageFor(id);
  assert.ok(stored && h.state.files.has(stored.raw));
  const raw = h.state.files.get(stored.raw).bytes.toString("utf8");
  assert.ok(raw.endsWith("\n"));
  return {
    raw,
    records: raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}
function rawMails(h, id) {
  const saved = rawRecords(h, id);
  return {
    ...saved,
    mails: saved.records.filter((record) => {
      return (
        h.mailContext.readAntMail({ role: record.role, content: record.content }) !== undefined
      );
    }),
  };
}
function ownMessage(h, actor, history, extra = {}) {
  const original = h.active(actor);
  h.state.currentLease = original.execution;
  const promise = actor.runMessage({
    ...original,
    sessionId: h.session.id,
    text: "真人当前请求",
    history,
    projectDoc: { content: "", files: [], truncated: false },
    sink: { emit: (event) => h.state.sessionEvents.push(event) },
    ...extra,
  });
  return h.own(
    promise.finally(() => {
      original.execution.close();
      h.state.leases.delete(original.execution);
    }),
  ); // Close only the original lease; no recovery, business IO or new task in finally.
}
async function runtimeSession(h) {
  const runtime = await h.runtime({ mailbox: h.mailbox, mode: "full" });
  const current = await h.startManaged(runtime.sessions);
  const ant = h.registry.get(current.entry.antId);
  assert.ok(ant && ant.agentPath);
  return { runtime, current, path: ant.agentPath };
}
async function sessionAnswer(h, runtime, current, text) {
  const gate = h.gate();
  const before = h.state.streamCalls;
  h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
  const sent = outcome(h.own(runtime.sessions.send(current.session.id, text)));
  await until(() => h.state.streamCalls === before + 1);
  h.accept(current.session.taskId);
  gate.release();
  assert.deepEqual(await sent, { ok: true, value: "有限内存普通回答" });
}

test("DDD20 S3b1: bounded actual mailbox preserves FIFO and source projections across request/compact", async () => {
  await using(async (h) => {
    const Mailbox = h.mailbox.constructor;
    const path = "/receiver/fifo";
    for (let index = 0; index < 6; index++)
      h.mailbox.send("/sender", path, "原消息" + index, index === 4 ? "trigger" : "queue");
    const first = h.mailbox.peek(path);
    assert.equal(first.length, 4);
    assert.ok(first.every(Object.isFrozen));
    assert.equal(h.mailbox.hasTrigger(path), true);
    assert.throws(() => h.mailbox.ack(path, Array(2)));
    const firstAndHole = Array(2);
    firstAndHole[0] = first[0];
    assert.throws(() => h.mailbox.ack(path, firstAndHole));
    assert.throws(() => h.mailbox.ack(path, [{ ...first[0] }]));
    assert.throws(() => h.mailbox.ack(path, [first[1], first[0]]));
    assert.throws(() => h.mailbox.ack(path, [...first, first[0]]));
    assert.ok(h.mailbox.peek(path).every((message, index) => message === first[index]));
    h.mailbox.ack(path, first.slice(0, 2));
    assert.deepEqual(
      Array.from(h.mailbox.drain(path), (message) => message.content),
      ["原消息2", "原消息3", "原消息4", "原消息5"],
    );
    assert.equal(h.mailbox.hasUnread(path), false);

    const count = new Mailbox();
    for (let index = 0; index < 64; index++) count.send("/sender", path, String(index), "queue");
    const countPrefix = count.peek(path);
    for (const sparse of [Array(2), firstAndHole.map((_v, i) => (i === 0 ? countPrefix[0] : _v))]) {
      assert.throws(() => count.ack(path, sparse));
      assert.throws(() => count.send("/sender", path, "拒绝不能释放容量", "queue"), /容量/);
      assert.ok(count.peek(path).every((message, i) => message === countPrefix[i]));
    }
    count.ack(path, countPrefix);
    for (let index = 0; index < 4; index++) count.send("/sender", path, "补入" + index, "queue");
    assert.throws(() => count.send("/sender", path, "仍满", "queue"), /容量/);
    const retained = count.drain(path);
    assert.equal(retained.length, 64);
    assert.equal(retained[0].content, "4");
    assert.equal(retained.at(-1).content, "补入3");

    const content = "😀".repeat(16_384);
    assert.equal(Buffer.byteLength(content), 65_536);
    const byteQueue = new Mailbox();
    for (let index = 0; index < 3; index++) byteQueue.send("/source", path, content, "queue");
    const bytesPrefix = byteQueue.peek(path);
    assert.throws(() => byteQueue.send("/source", path, content, "queue"), /容量/);
    assert.ok(byteQueue.peek(path).every((message, i) => message === bytesPrefix[i]));
    byteQueue.clear(path);
    for (let index = 0; index < 3; index++) byteQueue.send("/source", path, content, "queue");
    assert.equal(byteQueue.drain(path).length, 3);

    const totalCount = new Mailbox();
    for (let index = 0; index < 256; index++)
      totalCount.send("/source", "/count/" + Math.floor(index / 64), String(index), "queue");
    assert.throws(() => totalCount.send("/source", "/other", "拒绝", "queue"), /容量/);
    const globalPrefix = totalCount.peek("/count/0");
    assert.throws(() => totalCount.ack("/count/0", Array(2)));
    assert.throws(() => totalCount.send("/source", "/other", "依旧满", "queue"), /容量/);
    assert.ok(totalCount.peek("/count/0").every((message, i) => message === globalPrefix[i]));
    totalCount.ack("/count/0", globalPrefix.slice(0, 1));
    totalCount.send("/source", "/other", "确认一个后可补一个", "queue");
    assert.throws(() => totalCount.send("/source", "/other", "再拒绝", "queue"), /容量/);
    for (let index = 0; index < 4; index++) totalCount.clear("/count/" + index);
    assert.equal(totalCount.drain("/other").length, 1);

    const totalBytes = new Mailbox();
    for (let index = 0; index < 63; index++)
      totalBytes.send("/source", "/bytes/" + Math.floor(index / 3), content, "queue");
    assert.throws(() => totalBytes.send("/source", "/bytes/21", content, "queue"), /容量/);
    const globalBytesPrefix = totalBytes.peek("/bytes/0");
    assert.throws(() => totalBytes.ack("/bytes/0", Array(2)));
    const bytesHole = Array(2);
    bytesHole[0] = globalBytesPrefix[0];
    assert.throws(() => totalBytes.ack("/bytes/0", bytesHole));
    assert.throws(() => totalBytes.send("/source", "/bytes/21", content, "queue"), /容量/);
    assert.ok(totalBytes.peek("/bytes/0").every((message, i) => message === globalBytesPrefix[i]));
    totalBytes.ack("/bytes/0", globalBytesPrefix.slice(0, 1));
    totalBytes.send("/source", "/bytes/21", content, "queue");
    assert.throws(() => totalBytes.send("/source", "/bytes/22", content, "queue"), /容量/);

    const invalid = new Mailbox();
    assert.throws(() => invalid.send("/source", path, content + "x", "queue"), /64KB/);
    assert.throws(() => invalid.send("/bad\nsource", path, "正文", "queue"));
    assert.throws(() => invalid.send("/source", "😀".repeat(129), "正文", "queue"));
    assert.throws(() => invalid.send("/source", path, "正文", "unknown"));
    assert.equal(invalid.hasUnread(path), false);

    h.mailbox.send("/发送方", path, content, "trigger");
    const original = h.mailbox.peek(path)[0];
    const record = h.mailContext.antMailRecord(original);
    assert.equal(record.role, "user");
    assert.equal(JSON.parse(record.content).message.content, content);
    const human = { role: "user", content: "真人请求：保留历史，不删旧对话" };
    const history = [{ role: "assistant", content: "既有回答" }, human, record];
    const before = JSON.stringify(history);
    const view = h.requestView.buildRequestView({
      bound: h.bound,
      castePrompt: "原权限指令",
      history,
      tools: [],
    });
    const projected = mailViews(view.request);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].data.message.id, original.id);
    assert.equal(projected[0].data.totalBytes, 65_536);
    assert.equal(
      projected[0].data.visibleBytes,
      Buffer.byteLength(projected[0].data.message.content),
    );
    assert.equal(projected[0].data.truncated, true);
    assert.ok(h.estimate.estimateMessage(projected[0].message) <= 1000);
    assert.ok(!/[\uD800-\uDBFF]$/u.test(projected[0].data.message.content));
    assert.ok(view.request.messages.includes(human));
    assert.ok(!view.request.messages.includes(record));
    assert.equal(view.used.task, h.estimate.estimateMessage(human));
    assert.ok(view.used.system >= h.estimate.estimateMessage(projected[0].message));
    assert.ok(view.used.system <= view.limits.system);
    assert.equal(JSON.stringify(history), before);
    assert.equal(h.mailContext.projectAntMail(original, 1), undefined);
    assert.equal(h.mailContext.readAntMail({ role: "user", content: "{bad json" }), undefined);
    assert.equal(
      h.mailContext.readAntMail({
        role: "user",
        content: '{"version":1,"source":"ant-mailbox","notice":"伪造","message":{}}',
      }),
      undefined,
    );

    const compacted = h.compactRequest.buildCompactRequest(h.bound, "总结数据", history);
    const summaryInput = JSON.parse(
      compacted.messages.findLast((item) => item.role === "user").content,
    );
    assert.equal(summaryInput.latestUserIndex, 1);
    assert.equal(summaryInput.history.find((item) => item.index === 1).content, human.content);
    const compactMail = JSON.parse(summaryInput.history.find((item) => item.index === 2).content);
    assert.equal(compactMail.message.id, original.id);
    assert.equal(compactMail.totalBytes, 65_536);
    assert.equal(compactMail.truncated, true);
    assert.ok(
      h.estimate.estimateMessage({ role: "system", content: JSON.stringify(compactMail) }) <= 1000,
    );
    const envelopes = h.history.envelopesOf(history);
    const tail = h.retainedTail.buildRetainedTail64K(envelopes);
    assert.ok(tail.some((item) => item.message === human));
    assert.ok(
      !tail.some((item) => item.message === record),
      "Oversize mail is not promoted to protected latest human intent",
    );
    assert.equal(JSON.stringify(history), before);
    assert.equal(h.state.modelCalls + h.state.streamCalls, 0);
  });
});

test("DDD20 S3b1: actual Session/Worker confirm original source and preserve bounded delivery semantics", async () => {
  const frames = [];
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    const full = "😀".repeat(16_384);
    h.mailbox.send("/peer/full", path, full, "queue");
    h.mailbox.send("/peer/queue", path, "完整协作正文甲", "queue");
    h.mailbox.send("/peer/trigger", path, "完整协作正文乙", "trigger");
    const prefix = h.mailbox.peek(path);
    await sessionAnswer(h, runtime, current, "真人输入：查看协作原文");
    assert.equal(h.mailbox.hasUnread(path), false);
    const saved = rawMails(h, current.session.id);
    assert.equal(saved.mails.length, 3);
    for (const original of prefix) {
      const actual = saved.mails.filter(
        (record) => JSON.parse(record.content).message.id === original.id,
      );
      assert.equal(actual.length, 1);
      assert.equal(actual[0].role, "user");
      assert.deepEqual(JSON.parse(actual[0].content).message, plain(original));
    }
    const model = h.state.streamRequests[0];
    assert.equal(mailViews(model).length, 3);
    assert.ok(mailViews(model).every((item) => h.estimate.estimateMessage(item.message) <= 1000));
    assert.equal(
      mailViews(model).find((item) => item.data.message.id === prefix[0].id).data.truncated,
      true,
    );
    assert.ok(
      model.messages.some(
        (item) => item.role === "user" && item.content === "真人输入：查看协作原文",
      ),
    );
    assert.equal(h.state.approvals.length, 0);
    const queued = saved.mails[1],
      triggered = saved.mails[2];
    for (const record of [queued, queued, triggered])
      frames.push({
        record,
        mode: JSON.parse(record.content).message.deliveryMode,
        sessionId: current.session.id,
        rawBytes: Buffer.byteLength(saved.raw),
      });
  });

  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    h.mailbox.send("/peer/retry", path, "失败后仍完整保留", "queue");
    const original = h.mailbox.peek(path)[0];
    // Fail before the original Writer freezes/appends its accepted payload. The real
    // settled-history adapter deliberately leaves pendingHistory to its original owner.
    const failed = h.fault("raw", "sync");
    const first = await outcome(h.own(runtime.sessions.send(current.session.id, "首次真实输入")));
    assert.equal(first.ok, false);
    assert.ok(contains(first.error, failed));
    assert.equal(h.state.streamCalls, 0);
    assert.equal(h.mailbox.peek(path)[0], original);
    assert.equal(sourceMessages(h, current.session.history).length, 1);
    const stored = h.storageFor(current.session.id);
    assert.equal(
      h.state.files.get(stored.raw).bytes.length,
      0,
      "Failed original pre-append sync is not a durable source record",
    );
    const pending = current.entry.pendingHistory,
      execution = current.entry.execution;
    assert.ok(pending && execution && current.entry.historyWriter.hasUnconfirmedWork);
    const writer = current.entry.historyWriter,
      payload = pending.payload;
    const owner = runtime.sessions.captureTask(execution.taskId);
    assert.ok(owner);
    const beforeRetry = { submits: h.state.submits, streams: h.state.streamCalls };
    const premature = await outcome(
      h.own(runtime.sessions.send(current.session.id, "不得重发原未收束轮")),
    );
    assert.equal(premature.ok, false);
    assert.deepEqual({ submits: h.state.submits, streams: h.state.streamCalls }, beforeRetry);
    assert.equal(h.mailbox.peek(path)[0], original);
    assert.equal(current.entry.pendingHistory, pending);
    assert.equal(current.entry.execution, execution);
    assert.equal(current.entry.historyWriter, writer);
    assert.equal(pending.payload, payload);
    execution.assertCurrent();
    // Explicit existing-owner storage recovery at this finite fixture interface. It
    // does not claim an automatic production retry and cannot dispatch any model/tool.
    await h.own(
      h.history.appendSessionHistory(dir, current.session.id, current.entry, execution.signal),
    );
    assert.equal(current.entry.historyWriter, writer);
    assert.equal(current.entry.pendingHistory, undefined);
    assert.equal(current.entry.historyWriter.hasUnconfirmedWork, false);
    assert.equal(rawMails(h, current.session.id).mails.length, 1);
    assert.equal(
      h.mailbox.peek(path)[0],
      original,
      "Confirming original history does not retroactively ACK its failed delivery callback",
    );
    assert.equal(runtime.sessions.settleResources().length, 0);
    assert.equal(runtime.sessions.captureTask(execution.taskId), undefined);
    await sessionAnswer(h, runtime, current, "再次真实输入");
    const saved = rawMails(h, current.session.id);
    assert.equal(saved.mails.length, 1);
    assert.deepEqual(JSON.parse(saved.mails[0].content).message, plain(original));
    assert.equal(sourceMessages(h, current.session.history).length, 1);
    assert.equal(h.mailbox.hasUnread(path), false);
  });

  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    h.mailbox.send("/peer/confirmed", path, "先确认历史，模型随后失败", "queue");
    const original = h.mailbox.peek(path)[0],
      gate = h.gate();
    const modelError = new Error("有限模型响应失败");
    h.state.streamPlans.push({
      text: "有限内存普通回答",
      wait: gate.wait.then(() => {
        throw modelError;
      }),
    });
    const sent = outcome(h.own(runtime.sessions.send(current.session.id, "真人输入")));
    await until(() => h.state.streamCalls === 1);
    assert.equal(
      h.mailbox.hasUnread(path),
      false,
      "Already confirmed original history is delivered even if later model fails",
    );
    assert.equal(
      JSON.parse(rawMails(h, current.session.id).mails[0].content).message.id,
      original.id,
    );
    gate.release();
    const result = await sent;
    assert.equal(result.ok, false);
    assert.ok(contains(result.error, modelError));
    assert.equal(rawMails(h, current.session.id).mails.length, 1);
  });

  await using(async (h) => {
    const path = "/library/message";
    const actor = h.worker({ mailbox: h.mailbox, mailboxPath: path });
    h.mailbox.send("/peer", path, "库路径尚未确认", "queue");
    const original = h.mailbox.peek(path)[0],
      gate = h.gate();
    const error = new Error("普通 Worker 模型未完成");
    h.state.streamPlans.push({
      text: "有限内存普通回答",
      wait: gate.wait.then(() => {
        throw error;
      }),
    });
    const history = [],
      first = outcome(ownMessage(h, actor, history));
    await until(() => h.state.streamCalls === 1);
    assert.equal(h.mailbox.peek(path)[0], original);
    gate.release();
    assert.equal((await first).ok, false);
    assert.equal(h.mailbox.peek(path)[0], original);
    assert.equal(sourceMessages(h, history).length, 1);
    const current = [],
      secondGate = h.gate();
    h.state.streamPlans.push({ text: "有限内存普通回答", wait: secondGate.wait });
    const second = outcome(
      ownMessage(h, actor, history, {
        prepareContext: async () => {
          current.push(...history);
          return current;
        },
      }),
    );
    await until(() => h.state.streamCalls === 2);
    assert.equal(h.mailbox.peek(path)[0], original);
    assert.equal(sourceMessages(h, current).length, 1);
    secondGate.release();
    assert.equal((await second).ok, true);
    assert.equal(h.mailbox.hasUnread(path), false);
    assert.equal(sourceMessages(h, current).length, 1);
    assert.equal(
      h.state.files.size,
      0,
      "Library model acknowledgement is not durable history evidence",
    );
  });

  await using(async (h) => {
    const path = "/library/current-view",
      actor = h.worker({ mailbox: h.mailbox, mailboxPath: path });
    h.mailbox.send("/peer", path, "prepare 返回新当前历史", "queue");
    const old = [],
      current = [];
    h.streamText();
    const result = await ownMessage(h, actor, old, {
      prepareContext: async () => {
        current.push(...old);
        return current;
      },
    });
    assert.equal(result.reply, "有限内存普通回答");
    assert.equal(sourceMessages(h, old).length, 0);
    assert.equal(sourceMessages(h, current).length, 1);
    assert.equal(h.mailbox.hasUnread(path), false);
  });

  await using(async (h) => {
    const path = "/library/preparation",
      actor = h.worker({ mailbox: h.mailbox, mailboxPath: path });
    h.mailbox.send("/peer", path, "准备失败未确认", "queue");
    const original = h.mailbox.peek(path)[0];
    const result = await outcome(
      ownMessage(h, actor, [], {
        prepareContext: async () => {
          throw new Error("有限准备失败");
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(h.state.streamCalls, 0);
    assert.equal(h.mailbox.peek(path)[0], original);
  });

  await using(async (h) => {
    const path = "/library/stale",
      actor = h.worker({ mailbox: h.mailbox, mailboxPath: path });
    h.mailbox.send("/peer", path, "跨 await 旧执行不能确认", "queue");
    const original = h.mailbox.peek(path)[0],
      gate = h.gate();
    h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
    const sent = outcome(ownMessage(h, actor, []));
    await until(() => h.state.streamCalls === 1);
    const old = h.state.currentLease;
    const identity = h.bus.taskGet(old.taskId).lease;
    assert.ok(identity && identity.agentId === actor.id);
    old.assertFor(h.bus, old.taskId, actor.id, identity.generation);
    h.bus.release(old.taskId, actor.id, identity.generation);
    const replacement = h.bus.claim(old.taskId, actor.id);
    assert.ok(replacement.generation > identity.generation);
    gate.release();
    assert.equal((await sent).ok, false);
    assert.equal(h.mailbox.peek(path)[0], original);
  });

  for (const mode of ["queue", "trigger"])
    await using(async (h) => {
      const path = "/library/active-" + mode;
      const actor = h.worker({ mailbox: h.mailbox, mailboxPath: path });
      h.mailbox.send("/peer", path, "首批来源", "queue");
      const gate = h.gate();
      h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
      if (mode === "trigger") h.streamText();
      const sent = outcome(ownMessage(h, actor, []));
      await until(() => h.state.streamCalls === 1);
      h.mailbox.send("/late", path, "模型运行中晚到", mode);
      const late = h.mailbox.peek(path)[1];
      gate.release();
      assert.equal((await sent).ok, true);
      assert.equal(h.state.streamCalls, mode === "trigger" ? 2 : 1);
      assert.equal(h.mailbox.hasUnread(path), mode === "queue");
      if (mode === "queue") assert.equal(h.mailbox.peek(path)[0], late);
      else
        assert.ok(
          mailViews(h.state.streamRequests[1]).some((item) => item.data.message.id === late.id),
        );
    });

  for (const mode of ["queue", "trigger"])
    await using(async (h) => {
      const path = "/task/active-" + mode;
      const actor = h.worker({
        limits: { maxTurns: 2, maxToolRounds: 2, trailAmount: 1, idleTimeoutS: 600 },
      });
      actor.attachMailbox(h.mailbox, path);
      h.mailbox.send("/peer", path, "围猎完整来源", "queue");
      const original = h.mailbox.peek(path)[0],
        gate = h.gate();
      h.state.modelPlans.push(async () => {
        await gate.wait;
        return h.result("原有限模型回答");
      });
      if (mode === "trigger") h.state.modelPlans.push(async () => h.result("有界续轮回答"));
      const active = h.active(actor);
      const sent = outcome(
        h.own(actor.runTask(active.taskId, true, { execution: active.execution })),
      );
      await until(() => h.state.modelCalls === 1);
      assert.equal(h.mailbox.peek(path)[0], original);
      h.mailbox.send("/late", path, "晚到围猎协作", mode);
      const late = h.mailbox.peek(path)[1];
      gate.release();
      const result = await sent;
      assert.equal(result.ok, true);
      assert.equal(result.value.kind, "answer");
      assert.equal(h.state.modelCalls, mode === "trigger" ? 2 : 1);
      assert.deepEqual(
        JSON.parse(sourceMessages(h, result.value.history)[0].content).message,
        plain(original),
      );
      assert.equal(h.mailbox.hasUnread(path), mode === "queue");
      if (mode === "queue") assert.equal(h.mailbox.peek(path)[0], late);
      assert.equal(
        h.state.files.size,
        0,
        "Task model receipt does not imply persistent Session audit",
      );
    });

  await using(async (h) => {
    const path = "/task/model-failure",
      actor = h.worker();
    actor.attachMailbox(h.mailbox, path);
    h.mailbox.send("/peer", path, "围猎模型失败未确认", "queue");
    const original = h.mailbox.peek(path)[0];
    h.state.modelPlans.push(async () => {
      throw new Error("有限围猎模型失败");
    });
    const active = h.active(actor);
    assert.equal(
      (await outcome(h.own(actor.runTask(active.taskId, true, { execution: active.execution }))))
        .ok,
      false,
    );
    assert.equal(h.mailbox.peek(path)[0], original);
  });

  await using(
    async (h) => {
      const path = "/task/preparation",
        actor = h.worker();
      actor.attachMailbox(h.mailbox, path);
      h.mailbox.send("/peer", path, "围猎预算失败未确认", "queue");
      const original = h.mailbox.peek(path)[0],
        active = h.active(actor);
      const result = await outcome(
        h.own(actor.runTask(active.taskId, true, { execution: active.execution })),
      );
      assert.equal(result.ok, false);
      assert.equal(h.state.modelCalls, 0);
      assert.equal(h.mailbox.peek(path)[0], original);
    },
    { window: 2048 },
  );

  await using(async (h) => {
    const path = "/task/original-limit";
    const actor = h.worker({
      limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
    });
    actor.attachMailbox(h.mailbox, path);
    h.state.modelPlans.push(async () => {
      h.mailbox.send("/late", path, "限额后保留", "trigger");
      return h.result("原一轮回答");
    });
    const active = h.active(actor);
    const result = await h.own(actor.runTask(active.taskId, true, { execution: active.execution }));
    assert.equal(result.kind, "exhausted");
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.mailbox.peek(path)[0].content, "限额后保留");
    const messagePath = "/message/original-limit";
    const messageActor = h.worker({
      mailbox: h.mailbox,
      mailboxPath: messagePath,
      limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
    });
    const gate = h.gate();
    h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
    const sent = outcome(ownMessage(h, messageActor, []));
    await until(() => h.state.streamCalls === 1);
    h.mailbox.send("/late", messagePath, "工具轮次上限后保留", "trigger");
    gate.release();
    const stopped = await sent;
    assert.equal(stopped.ok, false);
    assert.match(String(stopped.error), /轮次上限/);
    assert.equal(h.state.streamCalls, 1);
    assert.equal(h.mailbox.peek(messagePath)[0].content, "工具轮次上限后保留");
  });
  await renderMailboxFrames(frames);
});
