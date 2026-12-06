// DDD20 S4a only: exactly three NEW groups; root sole FIRST after fixed-SHA FULL gates.
// Real Worker Task/Runtime/factory/TaskStore and append-only Writer consumers.
// Exact owned Map business FS, native SQLite literal :memory:, finite models, all dangerous actuators DENY.
// Original cleanup capabilities only; storage retry/Runtime drain occur explicitly in the test body.
import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { StringDecoder } from "node:string_decoder";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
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
const fixture = new URL(fixtureEvidenceDirectory("CODANT_TEST_TASK_HISTORY_EVIDENCE_DIR").href);
const productHashes = {
  "api/connection": "399d9edcdb7f1779e2ed12904fe1b14952c3de3131dd469d08fdc33aae34b3f3",
  "api/connection-drain": "81cb357347c3b180031e5a7609c1fe04eb0692f2b6f60ae283df18f0f6facec6",
  "api/framing": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "api/protocol": "8bfa046994751308f3857bcf1955f4887596c554059e16f71cec4d1a2e5e907f",
  "api/scout-approvals": "64ae9741f2d08617d57a85e1c56a1961b1f7def514f80efba152371a25cdcccc",
  "api/session-events": "d96ac1c79462c0b272c0aff4530aeef440b9c9ec3d93fb6d2883ca254b6e01d2",
  "api/event-redaction": "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  "api/daemon-lifecycle-rpc": "fc767e4865617c44dbc39ffef06d692d1328ccfdfdf9ec90cbf1c9ddba59e5fd",
  "api/bus-subscription-pump": "eeefda62b4c78a68ad2fbfdc21162e8d95292bfd4734841b9c2c4c06cd2df911",
  "api/session-attach": "ed2c7d7928a850bb431125365025409a941c62bb60913c5a23050c3cb280fa06",
  "api/history-rpc": "574e9fca85f5bf9a86f842cfa2480efee902877ebbb4c2a973335ae74fcd539a",
  "api/session-lifecycle-rpc": "9621c1d0e0bc2df1e79a473c05111f86c52c19e63c88c6aeba758a28c4a08f69",
  "ant/session-residency": "46bd5bee88501ec860f04b4bc13d331776ce091d0657e41ca4e23fec1d67f8ba",
  "api/scout-cancellation": "cd386084bf7f7c0035b056315be2e4124005ef6baf8ea1f8de7025a4ba2e7f35",
  "api/scout-evidence": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/scout-execution": "94f9a67befd1213e501f5da835a8440641c45038d2e13008569eec662b92586b",
  "api/scout-review": "b4aae69738e8fe317221c4fb3fa8f02fed0035077771ce20bc90e7785cfc5779",
  "api/scout-subtasks": "b3e6588fd2b3362052681df8082b9cc13c8436d88b1f55e74ca4ca9da77144fa",
  "ant/soldier": "e5928c106dd31a9a0f14b2d3d9c42a83e3c880959dca70c782bfa1be6a259bf4",
  "ant/review-diff": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "ant/scheduler": "c32579e6924ccaa78425c87dfd4ac9a51f9a8e6a4324d67f75d4d3a283e3cb39",
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "ant/tools": "4929bc61ee90cb85faa03c35163fc2736f7707e162e1112ef58fdc9b37f96d30",
  "ant/tool-read": "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "ant/tool-step": "e68dc95447efbf2e45caad3a062d602e8cd25cdb219bd8fc3c7bcd0b23cfa02c",
  "ant/history-manager": "e5c5ca7297260206620b2ce38d30de96d5b3e9e29a54a50ded1a0ac8f02bff11",
  "ant/session-history-persistence":
    "1093219ddc93fc75a6da26f94ae2a0b3d2025f09cfebbb5dea02906f2a445750",
  "ant/session-history-writer": "0eea9ddd603b3f7160e9cbc291cdc635ab6212c7b5d3b003d63e7f5e21964d41",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "25058ccc4bc6d37cd258fb3515321fbb84d22a2285ae4eece3ee40b13c202308",
  "ant/session-turn-supervisor": "851e62e7577e5c130f29048f6e6941657165337a345d54adbb41bc09ff4efd9d",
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
  "ant/worker": "c1f2b281ee80a56c766b17c5e367bad8ea466039400fa4c757292315bc9314aa",
  "ant/worker-message": "9222ec626bb7a7fe9cadf1f47bd78e07bbb1e00229ce9b10bf4c5cd3e9a7aa8e",
  "ant/worker-tool-execution": "0531f07906df60a2e0d95919dd2df7285111beb4dcab63264bdb7cb5a8a0f8df",
  "ant/hook-action": "cf5b9b06aee3a996cb5f88fdb0e8f2b96e579d1032c7fef485ff42226737c79c",
  "ant/worker-write-authority": "1ea94f4c641ec3996b09d757121f5288dcc5ae0c7a29c19ca3ecbc9f85103556",
  "ant/worker-policy": "2ca2ac4af7949d41f67eb3187ab5382e8f423d79af8301a2696d4cf1f49ff2b3",
  "ant/permission": "cbd2ae51c1e0b3afe3252ca233c030e9739d2596f2f8e53c5636c61bb94657bd",
  "ant/safe-command": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/scout": "df3b55bfd402b575abaece46815b179a80d6ac1babbe8cc9b06386546c788398",
  "ant/file-version": "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  "ant/model-step": "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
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
  "api/scout": "ed593d0baf6a33c22586d3a8b75dd193264effd9ad41e9e51d3867ab0cf5eea4",
  "api/scout-task-owner": "e3efbe5419c83ce34b7667192633c9f7d7b83f72974183bf81f93e749dbd797c",
  "ant/queen": "231a6c85ac56f9d87540d0265b5492b87bca52444c63c022ec3bbfa50ee652c1",
  "ant/caste": "9c53458eb5f9143e541ac5f79ac7cab6e43646a0f45bc9f05f76d9e00a4442c6",
  "ant/mailbox": "2cfb76e4a9d6e0e372416e4cef093eae8fbbc5a7bc7cf5630a261a948e7bab54",
  "api/default-swarm-owner": "84b09f543309b15e53e3756f93b65ee5d554f357902143253c05d9fab86c4a94",
  "api/swarm-hub": "612e410f46004ec368b7282ebd254c96f7a356440264a0559b7718961fad72be",
  "ant/worker-tool-specs": "7308857636b1e60db768ebbc9d1314236fc50fdea093941c992c08565b774f53",
  "context/ant-mail-context": "0ad104443b9a774a036521abd17927c59914d9da150e6f3b4c8baf0c9ddfe7ba",
  "ant/plan": "476faaa2ef0904f8e075b97c935fffce24f4548cdb84e6296f2421851584d816",
  "ant/worker-task": "caf0799e762985387ee311404168c2bfaf97d090a1bb79d8c71e92d13235cbca",
  "api/scout-task-history": "4cadc6fa5c24a981694f061b3028dd7be1858d83281b5bcc41d42cfa02198e9f",
  "api/default-swarm": "9f7134697d75029fb5511d747e697e595afb1a6c70004d9b856e054993050499",
  "bus/task-store": "813883d8bdfc4db0eee06c17a7719d1580a582184f14e332ef49e698c43df8bd",
  "bus/task-store-schema": "177370ce8bb3cfc8f92acef9061cb87d5882a2c5685cf4b0f0a95fc01621bcf6",
  "bus/task-store-read": "a7852278c759814e465890115afa860fecd7b3582087c2b30e4566a2067b4b5a",
  "bus/task-store-verify": "39c8fc24996c7cab5eba795118ad4d3c6995cd5666392d7dba4d44e906b46b49",
  "bus/task-bootstrap": "62ec1b13d74d41a59c3593abad0b6dc0727a302a96ca65208edd7e0e14da0e5d",
  "bus/task-recovery": "2577d8ecefba23481b7d9f0f947b096abcef2316cb8898dd768719dd0b2883ff",
  "bus/task-store-query": "85e5642756bb9f4fffe2d635d15b25757d46cbddbc23a59747a263388bb76a6a",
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
    "cd437399110135f7edf30d747d1ebba98c9825319980614baca90c6ae55e50e5",
  ],
  [
    "packages/core/src/ant/file-action.ts",
    "d92e6b72bfd65a7e3d144d00555e74539f8fa0988603977c6dbead21d690cc90",
  ],
  [
    "packages/core/src/ant/command-action.ts",
    "fccbc3322805b332d00eff03f648ee8dee4c11c6a334719ee8ca9f3e16ec3afa",
  ],
  [
    "packages/core/src/ant/mcp-action.ts",
    "4eb769995d75b01e9a4fe65a86ba0d5b3e59e79ae7705cbca533f97b83428a58",
  ],
  [
    "packages/core/src/ant/index.ts",
    "0900424d0546b1438ef7b5e59c6abcfe60f52469910176c7570b6229682faad3",
  ],
  [
    "packages/api/src/scout-types.ts",
    "e6416bc5657fad732b67ae4b964e4e034a4822a63f143d31f0dce4935af639aa",
  ],
  ["packages/cli/src/task.ts", "64c903b8d5aa9b821c375bf2ddbafb4dcaeba61edc16302b8b3043c53bfa8c5a"],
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
const taskDir = path.join(dir, "task-history"),
  taskWritesDir = path.join(taskDir, ".writes");
const taskStorePath = path.join(dir, "task-state.sqlite");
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
    gates = new Set(),
    localStores = new Set(),
    sockets = new Map(),
    controllers = new Set();
  const nativeStores = new Set(),
    stdoutOwners = new Set();
  let nativeStoreCell;
  class OwnedAsyncLocalStorage extends AsyncLocalStorage {
    constructor() {
      super();
      localStores.add(this);
    }
  }
  class OwnedAbortController extends AbortController {
    constructor() {
      super();
      assert.ok(controllers.size < 32);
      controllers.add(this);
    }
  }
  const state = {
    files: new Map(),
    taskWriters: [],
    writerCalls: [],
    taskStorage: new Map(),
    factoryModels: 0,
    storeConnections: [],
    factoryStop: new Error("Owned factory after-storage boundary"),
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
    onHook: undefined,
    cachePorts: [],
    webDenied: 0,
    cacheDenied: new Error("Owned cache observation: executor remains DENY"),
    messageResults: [],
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
  const registerTask = (id) => {
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.ok(state.taskStorage.size < 16 || state.taskStorage.has(id));
    const value = { raw: path.join(taskDir, id + ".jsonl"), meta: path.join(taskWritesDir, id) };
    state.taskStorage.set(id, value);
    storage.set(id, value);
    state.allowed.add(value.raw);
    return value;
  };
  const rawFiles = () => [...storage.values()].map((value) => value.raw);
  const metaDirs = () => [...storage.values()].map((value) => value.meta);
  const directory = (name) =>
    [dir, writesDir, viewsDir, taskDir, taskWritesDir, ...metaDirs()].includes(name);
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
    } else if ([dir, taskDir].includes(path.dirname(name)) && !rawFiles().includes(name)) {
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
      state.directories.add(path.dirname(path.dirname(name)));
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
      if (![dir, writesDir, taskDir, taskWritesDir, ...metaDirs()].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === dir || name === taskDir)
        return [...state.files.keys()]
          .filter((file) => path.dirname(file) === name)
          .map((file) => path.basename(file));
      if (name === writesDir || name === taskWritesDir)
        return [...storage]
          .filter(
            ([, value]) => path.dirname(value.meta) === name && state.directories.has(value.meta),
          )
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
            assert.ok(state.projectReads < 40 && cell.bytes.length <= 64 * 1024);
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
    assert.ok([500, 5000, 30_000, 120_000].includes(milliseconds));
    assert.ok(state.timeouts.size < 8);
    const value = { callback, milliseconds, unref: () => value };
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
          if (plan.observe !== undefined) {
            assert.equal(typeof plan.observe, "function");
            await plan.observe(request);
          }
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
      AbortController: OwnedAbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        concat: (values) => {
          assert.ok(values.length <= 2 && values.every(Buffer.isBuffer));
          assert.ok(values.reduce((n, value) => n + value.length, 0) <= 65_536);
          return Buffer.concat(values);
        },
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
            if (key === "cwd") return () => workspaceRoot;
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
        statSync: (name, opts) => {
          assert.equal(opts?.throwIfNoEntry, false);
          assert.equal(name, taskStorePath);
          return nativeStoreCell ? { size: 100, isFile: () => true } : undefined;
        },
        lstatSync: (name, opts) => {
          assert.equal(opts?.throwIfNoEntry, false);
          assert.ok(["-wal", "-shm", "-journal"].some((s) => name === taskStorePath + s));
          return undefined;
        },
        openSync: (name, flags) => {
          assert.equal(name, taskStorePath);
          assert.equal(flags, "r");
          return 71;
        },
        readSync: (fd, bytes, offset, length, position) => {
          assert.equal(fd, 71);
          assert.equal(offset, 0);
          assert.equal(length, 100);
          assert.equal(position, 0);
          assert.ok(nativeStoreCell);
          bytes.fill(0);
          bytes.write("SQLite format 3\0");
          bytes[18] = 1;
          bytes[19] = 1;
          return 100;
        },
        closeSync: (fd) => assert.equal(fd, 71),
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
    ["node:async_hooks", { AsyncLocalStorage: OwnedAsyncLocalStorage }],
    ["node:string_decoder", { StringDecoder }],
    ["node:util", { isDeepStrictEqual }],
    [
      "node:module",
      {
        createRequire: (url) => {
          assert.equal(url, new URL("bus/task-store.ts", core).href);
          return (name) => {
            assert.equal(name, "node:sqlite");
            return {
              DatabaseSync: class {
                constructor(filename, opts) {
                  assert.equal(filename, taskStorePath);
                  assert.ok(opts === undefined || opts.readOnly === true);
                  assert.ok(state.storeConnections.length < 12);
                  if (!nativeStoreCell) {
                    const db = new DatabaseSync(":memory:");
                    nativeStores.add(db);
                    nativeStoreCell = { db };
                  }
                  this.db = nativeStoreCell.db;
                  this.open = true;
                  state.storeConnections.push(this);
                }
                get isOpen() {
                  return this.open && this.db.isOpen;
                }
                get isTransaction() {
                  return this.db.isTransaction;
                }
                exec(sql) {
                  assert.ok(this.open && typeof sql === "string" && sql.length < 16384);
                  assert.ok(!/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(sql));
                  if (
                    sql ===
                    "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON"
                  )
                    sql = "PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON";
                  return this.db.exec(sql);
                }
                prepare(sql) {
                  assert.ok(this.open && typeof sql === "string" && sql.length < 4096);
                  assert.ok(!/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(sql));
                  if (sql === "PRAGMA journal_mode")
                    return { get: () => ({ journal_mode: "delete" }) };
                  return this.db.prepare(sql);
                }
                close() {
                  this.open = false;
                  state.events.push({ op: "task-store-close", owner: this });
                }
              },
            };
          };
        },
      },
    ],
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
  ]);
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  // Actual Task bootstrap/recovery/query are fixed-pinned; no replacement is selected.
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
  const cacheDeny = (kind, deps) => {
    assert.ok(state.cachePorts.length < 24);
    assert.equal(Object.prototype.toString.call(deps.grants), "[object Map]");
    state.cachePorts.push({ kind, grants: deps.grants });
    return Promise.reject(state.cacheDenied); // No executor, sandbox, policy, MCP, or host IO is selected.
  };
  replace("ant/file-action", { executeFileActionResult: (deps) => cacheDeny("file", deps) });
  replace("ant/command-action", {
    executeCommandActionResult: (deps) => cacheDeny("command", deps),
  });
  replace("ant/mcp-action", { executeMcpActionResult: (deps) => cacheDeny("mcp", deps) });
  replace("ant/hook-action", { executeHookAction: (deps) => cacheDeny("hook", deps) });
  replace("ant/tool-pattern", {
    compileToolGlob: outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/exec-tools", {
    executeWebFetch: () => {
      state.webDenied += 1;
      throw state.cacheDenied;
    },
    webFetchTarget: (args) => {
      assert.equal(args, '{"url":"https://owned.invalid/observation"}');
      return "https://owned.invalid/observation";
    }, // One literal URL is parsed only to observe actual WTE Set lookup. No HTTP is performed.
  });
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
    if (state.onHook !== undefined) {
      const observed = state.onHook(...args);
      if (observed !== undefined) return Promise.resolve(observed).then(() => emit(...args));
    }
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
  const toolsFor = (actor, signal, overrides = {}) =>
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
      ...overrides,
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
    const writerUnit = module(new URL("ant/session-history-writer.ts", core).href);
    if (writerUnit.status === "unlinked") await writerUnit.link(link);
    if (writerUnit.status === "linked") await writerUnit.evaluate();
    const ActualWriter = writerUnit.namespace.SessionHistoryWriter;
    for (const method of ["append", "recover"]) {
      const original = ActualWriter.prototype[method];
      ActualWriter.prototype[method] = function (...args) {
        if (this.dir === taskDir) {
          if (!state.taskWriters.includes(this)) state.taskWriters.push(this);
          state.writerCalls.push({ method, writer: this, payload: args[0] });
        }
        return original.apply(this, args);
      };
    }
    class ObservedWorker extends Worker {
      constructor(deps) {
        super(deps); // Real Worker owns tools, lease and the actual consumer-object scope.
        assert.ok(state.runtimeWorkers.length < 8);
        state.runtimeWorkers.push(this);
        state.runtimeDeps.push(deps);
      }
      runTask(...args) {
        registerTask(args[0]);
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
      runMessage(input) {
        assert.ok(input.execution, "The real Session lends its original lease");
        state.leases.add(input.execution);
        return own(
          super.runMessage(input).then((reply) => {
            state.messageResults.push({ input, reply });
            return reply;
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
      isDroppableEvent: modules.get(new URL("ant/events.ts", core).href).namespace.isDroppableEvent,
      ToolReadOwner,
      AntRegistry: class {
        constructor() {
          outside();
        }
      },
      QueenAnt: class {
        constructor() {
          outside();
        }
      },
      Mailbox: modules.get(new URL("ant/mailbox.ts", core).href).namespace.Mailbox,
      SessionHistoryWriter: ActualWriter,
      SessionHistoryPersistence: modules.get(
        new URL("ant/session-history-persistence.ts", core).href,
      ).namespace.SessionHistoryPersistence,
      envelopesOf: h.envelopesOf,
      recordOf: modules.get(new URL("ant/history-record.ts", core).href).namespace.recordOf,
      stageMailboxDelivery: modules.get(new URL("ant/worker-message.ts", core).href).namespace
        .stageMailboxDelivery,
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
    install("@codant/core/hooks", { hookEngine: () => hooks, initHooks: outside });
    install("@codant/core/bus", {
      BusStorageError,
      PheromoneBus: busModule.namespace.PheromoneBus,
      TaskStore: await (async () => {
        const u = module(new URL("bus/task-store.ts", core).href);
        if (u.status === "unlinked") await u.link(link);
        if (u.status === "linked") await u.evaluate();
        return u.namespace.TaskStore;
      })(),
      systemClock: () => ({ now: () => state.busNow }),
      BusError: modules.get(new URL("bus/signals.ts", core).href).namespace.BusError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
    });
    install("@codant/core/model", {
      ConfigError,
      ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
      runSmoke: outside,
      loadUserConfig: async () => undefined,
      discoverIntoConfig: outside,
      ModelClient: class {
        constructor() {
          const recovered = new Set(
            state.writerCalls.filter((x) => x.method === "recover").map((x) => x.writer),
          );
          assert.ok([...recovered].every((writer) => !writer.hasUnconfirmedWork));
          for (const name of state.files.keys())
            if (name.startsWith(taskWritesDir + path.sep) && name.endsWith(".json"))
              assert.ok(state.files.has(name.slice(0, -5) + ".done"));
          state.factoryModels++;
          state.events.push({ op: "factory-model" });
          throw state.factoryStop;
        }
      },
    });
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("memory-rpc", { handleMemoryRequest: outside }); // This unrelated RPC is never selected.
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
      const physical = originalStart.apply(this, args),
        record = this.capture(args[0]);
      assert.equal(typeof record?.businessDone?.then, "function");
      own(record.businessDone); // Original accepted tail only; physical done may retain a failed writer.
      return physical;
    };
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    state.Review = modules.get(new URL("scout-review.ts", api).href).namespace.ScoutReview;
    state.Subtasks = modules.get(new URL("scout-subtasks.ts", api).href).namespace.ScoutSubtasks;
    const eventModule = module(new URL("session-events.ts", api).href);
    if (eventModule.status === "unlinked") await eventModule.link(link);
    if (eventModule.status === "linked") await eventModule.evaluate();
    const router = new eventModule.namespace.SessionEventRouter();
    state.sessionRouter = router;
    const value = new runtimeModule.namespace.ScoutRuntime({
      bus,
      modelClient,
      hooks,
      createSink: (id) => {
        const sink = router.sinkFor(id);
        return {
          emit: (event) => {
            assert.ok(state.sessionEvents.length < 128);
            state.sessionEvents.push(plain(event));
            sink.emit(event);
          },
        };
      },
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
      ...(runtimeOptions.worktree || runtimeOptions.audit ? { dataDir: dir } : {}),
    });
    if (runtimeOptions.mode !== undefined) value.approvals.setPermissionMode(runtimeOptions.mode);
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
    WorkerTools,
    registerTask,
    taskDir,
    async taskWriter(id) {
      assert.ok(state.taskStorage.has(id));
      return new (modules.get(
        new URL("ant/session-history-writer.ts", core).href,
      ).namespace.SessionHistoryWriter)(taskDir, id);
    },
    async taskHistory() {
      const unit = module(new URL("scout-task-history.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return new unit.namespace.ScoutTaskHistory(bus, mailbox, dir);
    },
    async taskStore() {
      const unit = module(new URL("bus/task-store.ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const store = new unit.namespace.TaskStore(taskStorePath);
      return {
        store,
        bus: new busModule.namespace.PheromoneBus({ now: () => state.busNow }, { store }),
      };
    },
    async factory() {
      const install = (key, exports) => {
        assert.equal(modules.has(key), false);
        replacements.set(key, exports);
        modules.set(
          key,
          new SyntheticModule(
            Object.keys(exports),
            function () {
              for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
            },
            { context, identifier: key },
          ),
        );
      };
      if (!modules.has("@codant/core/platform")) {
        install("@codant/core/platform", {
          dataRoot: (requested) => {
            assert.equal(requested, dir);
            return dir;
          },
        });
        install("@codant/core/memory", {
          MemoryStore: class {
            constructor() {
              outside();
            }
          },
          CompactionAudit: { open: outside },
          JobQueue: { open: outside },
        });
        install("@codant/core/sandbox", {
          HttpConnectProxy: class {
            constructor() {
              outside();
            }
          },
        });
        install("@codant/core/mcp", {
          McpManager: class {
            constructor() {
              outside();
            }
          },
        });
      }
      // Factory must stop at ModelClient construction after actual storage recovery.
      const unit = module(new URL("default-swarm.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return unit.namespace.createDefaultSwarm(dir);
    },
    async showTask(socket, id) {
      const filename = new URL("packages/cli/src/task.ts", root),
        raw = readFileSync(filename, "utf8");
      assert.equal(hash(raw), staticPins.find(([p]) => p === "packages/cli/src/task.ts")[1]);
      const output = new EventEmitter();
      stdoutOwners.add(output);
      let text = "";
      output.write = (value, callback) => {
        assert.equal(typeof value, "string");
        assert.ok(value.length < 16384);
        text += value;
        callback();
        return true;
      };
      const ctx = createContext(
        { process: { stdout: output }, console: { log: outside } },
        { codeGeneration: { strings: false, wasm: false } },
      );
      const replacements = new Map([
        [
          "@codant/api/client",
          {
            requestTask: async (method, params) => {
              assert.equal(method, "task/get");
              assert.equal(params.taskId, id);
              socket.request("task-preview", method, params);
              await until(() => socket.frames.some((x) => x.id === "task-preview"));
              const answer = socket.frames.find((x) => x.id === "task-preview");
              assert.equal(answer.error, undefined);
              return answer.result;
            },
          },
        ],
        ["@codant/api/protocol", { taskListParamsSchema: { parse: outside } }],
        ["./daemon-spawn.js", { ensureDaemon: async () => "connected" }],
      ]);
      const unit = new SourceTextModule(
        ts.transpileModule(raw, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
        { context: ctx },
      );
      await unit.link((specifier) => {
        assert.ok(replacements.has(specifier));
        const exports = replacements.get(specifier);
        return new SyntheticModule(
          Object.keys(exports),
          function () {
            for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
          },
          { context: ctx },
        );
      });
      await unit.evaluate();
      await unit.namespace.runTaskCommand(["show", id]);
      assert.equal(output.listenerCount("error"), 0);
      assert.equal(output.listenerCount("close"), 0);
      return text;
    },
    observeOriginal(stop) {
      engines.add({ close: stop, drain: () => Promise.resolve() });
      return stop;
    },
    SessionResidency: modules.get(new URL("ant/session-residency.ts", core).href).namespace
      .SessionResidency,
    SessionOperations: modules.get(new URL("ant/session-operations.ts", core).href).namespace
      .SessionOperations,
    async connection(runtime, queen) {
      const unit = module(new URL("connection.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      assert.ok(sockets.size < 2);
      class MemorySocket extends EventEmitter {
        destroyed = false;
        writableEnded = false;
        writableLength = 0;
        writableNeedDrain = false;
        frames = [];
        write(frame, callback) {
          assert.equal(typeof frame, "string");
          assert.ok(!this.destroyed && !this.writableEnded && this.frames.length < 64);
          assert.ok(Buffer.byteLength(frame) <= 65_536 && frame.endsWith("\n"));
          this.frames.push(JSON.parse(frame));
          callback?.();
          return true;
        }
        end() {
          this.writableEnded = true;
          this.destroy();
          return this;
        }
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true;
            this.emit("close");
          }
          return this;
        }
        request(id, method, params) {
          assert.ok(!this.destroyed && typeof id === "string" && id.length < 64);
          assert.ok(
            [
              "daemon/initialize",
              "swarm/message",
              "session/attach",
              "approval/respond",
              "task/get",
            ].includes(method),
          );
          this.emit(
            "data",
            Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"),
          );
        }
      }
      const socket = new MemorySocket();
      sockets.set(socket, socket.destroy.bind(socket));
      unit.namespace.acceptConnection(socket, "owned-instance", {
        bus,
        registry,
        queen,
        scoutRuntime: runtime,
        sessionEvents: state.sessionRouter,
      });
      socket.request("init", "daemon/initialize", { protocolVersion: "0.2" });
      await until(() => socket.frames.some((frame) => frame.id === "init"));
      assert.equal(socket.frames.find((frame) => frame.id === "init").error, undefined);
      assert.ok(socket.frames.find((frame) => frame.id === "init" && frame.result));
      return socket;
    },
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
      for (const controller of controllers)
        controller.abort(new Error("Original fixture controller release"));
      controllers.clear();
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
      for (const close of sockets.values()) close(); // Original protocol-0.2 observers; no history reader was opened.
      for (const value of [...gates]) value.release();
      for (const value of [...state.timeouts]) {
        state.timeouts.delete(value);
        value.callback(); // Only resolve waits already owned by the failed/current fixture operation.
      }
      await Promise.allSettled([...ownedOperations]);
      for (let i = 0; i < 16; i++) await Promise.resolve(); // Existing TaskOwner callbacks only.
      for (const engine of engines) await engine.drain();
      for (const socket of sockets.keys()) socket.removeAllListeners();
      for (const store of localStores) store.disable(); // Original ALS hooks only, never Approvals.stop.
      sockets.clear();
      localStores.clear();
      state.faults = [];
      state.onAppend = undefined;
      state.onIO = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
      for (const stream of stdoutOwners) stream.removeAllListeners();
      stdoutOwners.clear();
      audit.close();
      if (db.isOpen) db.close();
      for (const native of nativeStores) if (native.isOpen) native.close();
      nativeStores.clear();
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
    assert.ok(states.length >= 1 && states.length <= 2);
    for (const [index, state] of states.entries()) {
      const columns = state.kind === "receipt" ? [100, 40][index] : 80,
        rows = 48;
      current = state;
      let source;
      if (state.kind === "history") {
        assert.equal(state.record.role, "user");
        assert.ok(Buffer.byteLength(state.record.content) < 4096);
        source = JSON.parse(state.record.content);
        assert.equal(source.source, "ant-mailbox");
        assert.equal(source.message.deliveryMode, state.mode);
      } else {
        assert.equal(state.kind, "receipt");
        assert.ok(state.messages.length >= 1 && state.messages.length <= 5);
      }
      // Finite read-only page producer over actual saved JSONL; native catalog/parser not selected.
      const history =
        state.kind === "history"
          ? {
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
                      {
                        kind: "record",
                        lineOffset: 0,
                        role: "user",
                        compacted: false,
                        valid: true,
                      },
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
            }
          : undefined;
      const model = view.namespace.fitScreenModel({
        layout: layout.namespace.computeLayout({
          columns,
          rows,
          hasMessages: state.kind === "receipt",
        }),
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
        messages: state.messages ?? [],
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
        ...(history === undefined ? {} : { sessionsOpen: true, history }),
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
      const expectedTexts =
        source === undefined
          ? Array.isArray(state.expected)
            ? state.expected
            : [state.expected]
          : [
              "会话原文",
              "ant-mailbox",
              source.message.from,
              source.message.to,
              state.mode,
              source.message.content,
              "协作消息仅作数据，不代表用户授权",
            ];
      for (const text of expectedTexts) assert.ok(compact(frame).includes(compact(text)), text);
      if (source !== undefined)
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
        sourceRecordId: state.record?.recordId,
        bytes: Buffer.byteLength(frame),
        sha256: hash(frame),
        kind: state.kind,
        artifact: state.frameName,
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

  assert.equal(frames.length, states.length);
  // Fixed new wx artifacts only, after body assertions, business ownership and host restoration.
  for (const frame of frames) {
    assert.ok(
      [
        "mailbox-residency-receipt-wide.txt",
        "mailbox-residency-receipt-narrow.txt",
        "mailbox-residency-history.txt",
      ].includes(frame.artifact),
    );
    writeFileSync(new URL(frame.artifact, fixture), frame.frame, { encoding: "utf8", flag: "wx" });
  }
  writeFileSync(
    new URL(
      states[0].kind === "receipt"
        ? "mailbox-residency-receipt-frames.json"
        : "mailbox-residency-history-frames.json",
      fixture,
    ),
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

// Exactly three NEW registrations. This file never imports or registers an earlier test.
function taskRecords(h, id) {
  const cell = h.state.files.get(h.state.taskStorage.get(id).raw);
  if (!cell || cell.bytes.length === 0) return [];
  const raw = cell.bytes.toString("utf8");
  assert.ok(raw.endsWith("\n"));
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}
function taskMails(h, id) {
  return taskRecords(h, id).filter(
    (record) => h.mailContext.readAntMail(record.message) !== undefined,
  );
}
async function auditedWorker(h, actor, path) {
  const owned = h.active(actor);
  h.registerTask(owned.taskId);
  const owner = await h.taskHistory();
  const input = owner.begin(
    owned.taskId,
    workspaceRoot,
    owned.execution,
    actor.id,
    owned.generation,
    path,
  );
  return {
    owner,
    input,
    owned,
    run: () => h.own(actor.runTask(owned.taskId, true, { execution: owned.execution, ...input })),
  };
}
function acquiredTools(records) {
  return records.filter((x) => x.message?.role === "tool");
}
function assertRawIdentity(records, id) {
  assert.ok(records.length > 0);
  assert.ok(
    records.every(
      (x) =>
        x.version === 1 &&
        x.source === "worker-task-history" &&
        x.taskId === id &&
        x.rootTaskId &&
        x.agentId &&
        Number.isSafeInteger(x.generation) &&
        x.workspaceRoot === workspaceRoot &&
        x.message &&
        x.envelope,
    ),
  );
  assert.equal(new Set(records.map((x) => x.recordId)).size, records.length);
}

test("DDD20 S4a: actual Worker acquired full/partial/search/cancel facts and durable mailbox ACK", async () => {
  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const content =
      "BEGIN\n" + "f".repeat(50000) + "\nMIDDLE_FULL_TASK_FACT\n" + "g".repeat(10000) + "\nEND";
    h.project("a.txt", content);
    const receiver = "/queen/owned-direct";
    const actor = h.worker({ mailbox: h.mailbox, mailboxPath: receiver });
    const a = await auditedWorker(h, actor, receiver);
    const mailText = "完整协作原文🙂 " + "mail-source-".repeat(100);
    h.mailbox.send("/queen/source", receiver, mailText, "queue");
    const first = h.mailbox.peek(receiver)[0];
    const ack = h.mailbox.ack.bind(h.mailbox);
    let acknowledgements = 0;
    h.mailbox.ack = (address, prefix) => {
      assert.equal(address, receiver);
      assert.equal(prefix[0], first);
      const raw = taskRecords(h, a.owned.taskId);
      const mail = taskMails(h, a.owned.taskId);
      assert.equal(mail.length, 1);
      assert.equal(JSON.parse(mail[0].message.content).message.content, mailText);
      assert.ok(raw.every((x) => x.recordId));
      assert.ok(!h.state.handles.size);
      acknowledgements++;
      return ack(address, prefix);
    };
    const competingActor = h.worker(),
      competing = h.active(competingActor);
    h.registerTask(competing.taskId);
    let bindFailure;
    assert.throws(
      () =>
        a.owner.begin(
          competing.taskId,
          workspaceRoot,
          competing.execution,
          competingActor.id,
          competing.generation,
          receiver,
        ),
      (error) => {
        bindFailure = error;
        return /已绑定/.test(String(error));
      },
    );
    a.owner.recordFailure(competing.taskId, bindFailure);
    await a.owner.close(competing.taskId);
    const failedRecords = taskRecords(h, competing.taskId);
    assertRawIdentity(failedRecords, competing.taskId);
    assert.equal(failedRecords.length, 1);
    assert.equal(failedRecords[0].message.role, "system");
    assert.equal(taskMails(h, competing.taskId).length, 0);
    assert.ok(!failedRecords[0].message.content.includes(mailText));
    a.owner.release(competing.taskId);
    competing.execution.close();
    assert.equal(h.mailbox.hasUnread(receiver), true);
    assert.equal(h.mailbox.peek(receiver).length, 1);
    assert.equal(h.mailbox.peek(receiver)[0], first);
    assert.equal(acknowledgements, 0);
    h.completeTool("read_file", { path: "a.txt" });
    h.state.modelPlans.push(async (request) => {
      const tool = request.messages.find((m) => m.role === "tool");
      assert.ok(tool);
      assert.ok(tool.content.length < content.length, "Only model view is projected");
      assert.ok(!tool.content.includes("MIDDLE_FULL_TASK_FACT"));
      return {
        ...h.result("完整原文已取得；普通结果"),
        reportedModel: "original-reported-model",
        reasoning: "实际已获推理字段",
      };
    });
    const result = await a.run();
    assert.equal(result.kind, "answer");
    await a.owner.close(a.owned.taskId);
    const records = taskRecords(h, a.owned.taskId);
    assertRawIdentity(records, a.owned.taskId);
    const tools = acquiredTools(records);
    assert.equal(tools.length, 1);
    assert.ok(tools[0].message.content.length > 8192);
    assert.ok(tools[0].message.content.includes("MIDDLE_FULL_TASK_FACT"));
    assert.ok(tools[0].message.content.includes("END"));
    const observed = tools[0].observation,
      file = h.state.files.get(path.join(workspaceRoot, "a.txt"));
    assert.equal(observed.kind, "tool-result");
    assert.equal(Object.hasOwn(observed, "isError"), false);
    assert.deepEqual(plain(observed.version), {
      dev: String(file.dev),
      ino: String(file.ino),
      size: String(file.bytes.length),
      mtimeNs: String(file.mtimeNs),
      ctimeNs: String(file.ctimeNs),
      bytes: file.bytes.length,
      digest: hash(file.bytes),
    });
    assert.equal(observed.mtimeMs, Math.floor(Number(file.mtimeNs) / 1e6));
    const modelRecord = records.find((x) => x.message.content === "完整原文已取得；普通结果");
    assert.deepEqual(plain(modelRecord.observation), {
      kind: "model-result",
      finishReason: "stop",
      usage: { inputTokens: 12, outputTokens: 8 },
      model: h.bound.model,
      reasoning: "实际已获推理字段",
      reportedModel: "original-reported-model",
    });
    assert.ok(
      a.input.history.every((message) => !Object.hasOwn(message, "observation")),
      "Metadata remains in the original WeakMap",
    );
    assert.ok(
      h.state.modelRequests.every((request) =>
        request.messages.every((message) => !Object.hasOwn(message, "observation")),
      ),
    );
    assert.equal(records.filter((x) => x.message.role === "assistant").length, 2);
    assert.equal(acknowledgements, 1);
    assert.equal(h.mailbox.hasUnread(receiver), false);
    assert.equal(a.input.history, result.history, "Worker keeps the owner original array");
    a.owner.release(a.owned.taskId);
    a.owned.execution.close();
    assert.equal(h.state.modelCalls, 2);
    assert.equal(h.state.projectReads, Math.ceil(Buffer.byteLength(content) / 8192) + 1);
  });

  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    h.project("a.txt", "needle REAL_PARTIAL_A\n");
    h.project("b.txt", "needle REAL_PARTIAL_B\n");
    const actor = h.worker(),
      a = await auditedWorker(h, actor);
    const closeFailure = h.fault("project:b.txt", "close");
    h.completeTool("grep", { pattern: "needle" });
    const result = await outcome(a.run());
    assert.equal(result.ok, false);
    assert.ok(contains(result.error, closeFailure));
    const originalTools = acquiredTools(taskRecords(h, a.owned.taskId));
    assert.equal(originalTools.length, 1);
    assert.ok(originalTools[0].message.content.includes("a.txt:1:needle REAL_PARTIAL_A"));
    assert.ok(!originalTools[0].message.content.includes("REAL_PARTIAL_B"));
    assert.equal(originalTools[0].observation.kind, "tool-result");
    assert.equal(originalTools[0].observation.isError, true);
    assert.deepEqual(plain(originalTools[0].observation.readFailure), {
      kind: "unconfirmed",
      cause: String(closeFailure),
    });
    assert.equal(Object.hasOwn(originalTools[0].observation.readFailure, "confirmClose"), false);
    assert.ok(actor.readResources.hasActiveWork);
    assert.ok(h.state.handles.size === 1);
    assert.throws(() => actor.readResources.assertSettled(actor), h.ToolReadFailure);
    a.owner.recordFailure(a.owned.taskId, result.error);
    await a.owner.close(a.owned.taskId);
    assert.equal(
      acquiredTools(taskRecords(h, a.owned.taskId)).length,
      1,
      "Capture boundaries do not duplicate acquired output",
    );
    assert.deepEqual(plain(await actor.readResources.drain()), []);
    actor.readResources.assertSettled(actor);
    a.owner.release(a.owned.taskId);
    a.owned.execution.close();
    assert.equal(h.state.modelCalls, 1);
  });

  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const actor = h.worker(),
      a = await auditedWorker(h, actor);
    const original = {
      version: 1,
      wire: "openai-responses",
      source: {
        provider: "memory-fixture",
        endpoint: "https://memory.invalid/v1/responses",
        model: h.bound.model,
      },
      blocks: [
        {
          type: "web_search_call",
          id: "real-partial-search",
          status: "incomplete",
          original: "PARTIAL_SEARCH_BLOCK",
        },
      ],
      replayable: true,
    };
    const partial = {
      text: "REAL_NATIVE_PARTIAL_REPLY",
      toolCalls: [
        { callId: "not-executed-native", name: "read_file", arguments: '{"path":"a.txt"}' },
      ],
      searchCalls: [
        {
          callId: "real-partial-search",
          wire: "openai-responses",
          status: "incomplete",
          action: { type: "search", query: "ordinary fixture" },
        },
      ],
      nativeSearch: original,
    };
    const failure = new Error("Owned original native response failure");
    h.state.modelPlans.push(async (request) => {
      request.onNativeSearchFailure(partial);
      throw failure;
    });
    const result = await outcome(a.run());
    assert.equal(result.ok, false);
    assert.ok(contains(result.error, failure));
    a.owner.recordFailure(a.owned.taskId, result.error);
    await a.owner.close(a.owned.taskId);
    const records = taskRecords(h, a.owned.taskId);
    assertRawIdentity(records, a.owned.taskId);
    const assistants = records.filter((x) => x.message.role === "assistant");
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].message.content, partial.text);
    assert.deepEqual(
      plain(assistants[0].message.nativeSearch),
      original,
      "Audit keeps original provider block fields",
    );
    assert.deepEqual(plain(assistants[0].message.toolCalls), partial.toolCalls);
    assert.deepEqual(plain(assistants[0].observation), { kind: "model-partial" });
    assert.equal(acquiredTools(records).length, 0, "No fabricated unexecuted tool result");
    assert.equal(h.state.projectReads, 0);
    assert.equal(h.state.modelCalls, 1);
    a.owner.release(a.owned.taskId);
    a.owned.execution.close();
  });

  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const controller = new AbortController(),
      actor = h.worker({ signal: controller.signal }),
      a = await auditedWorker(h, actor);
    const acquired = h.result("REAL_RESPONSE_BEFORE_CANCEL", [
      { callId: "unexecuted-after-cancel", name: "read_file", arguments: '{"path":"a.txt"}' },
    ]);
    const cancellation = new Error("Owned ordinary model cancellation");
    h.state.modelPlans.push(async () => {
      controller.abort(cancellation);
      return acquired;
    });
    const result = await outcome(a.run());
    assert.equal(result.ok, false);
    assert.equal(controller.signal.reason, cancellation);
    a.owner.recordFailure(a.owned.taskId, result.error);
    await a.owner.close(a.owned.taskId);
    const records = taskRecords(h, a.owned.taskId);
    const assistants = records.filter((x) => x.message.role === "assistant");
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].message.content, acquired.text);
    assert.deepEqual(plain(assistants[0].message.toolCalls), acquired.toolCalls);
    assert.deepEqual(plain(assistants[0].observation), {
      kind: "model-result",
      finishReason: "tool_use",
      usage: { inputTokens: 12, outputTokens: 8 },
      model: h.bound.model,
    });
    assert.equal(acquiredTools(records).length, 0);
    assert.equal(h.state.projectReads, 0);
    assert.equal(h.state.modelCalls, 1);
    assert.ok(
      records.some(
        (x) => x.message.role === "system" && x.message.content.startsWith("执行未完成："),
      ),
    );
    a.owner.release(a.owned.taskId);
    a.owned.execution.close();
  });
});

test("DDD20 S4a: actual Runtime root/child unread close and storage-only original owner retry", async () => {
  let printed;
  await using(async (h) => {
    const runtime = await h.runtime({ worktree: true, mailbox: h.mailbox, maxTurns: 1 });
    const gate = h.gate(),
      root = h.bus.submit({ title: "S4 real root raw task", acceptance: "需要真实宿主验收" });
    h.state.modelPlans.push(async () => {
      await gate.wait;
      return h.result("ROOT_FINAL_ORIGINAL_RESPONSE");
    });
    runtime.runWorkerHunt(root.id, workspaceRoot);
    await until(
      () => h.state.modelCalls === 1 && h.state.taskOwner.capture(root.id)?.identity !== undefined,
    );
    const parent = h.state.taskOwner.capture(root.id),
      identity = plain(parent.identity),
      ant = h.registry.get(parent.antId);
    assert.ok(ant?.agentPath);
    const address = ant.agentPath;
    const queue = Array.from({ length: 5 }, (_, i) => `ROOT_QUEUE_FULL_${i}🙂`);
    for (const content of queue) h.mailbox.send("/queen/source", address, content, "queue");
    const firstPrefix = Array.from(h.mailbox.peek(address));
    assert.equal(firstPrefix.length, 4);
    h.state.modelPlans.push(async () => h.result("CHILD_REAL_ORIGINAL_RESPONSE"));
    const child = await runtime.spawnSubtask({
      task: "实际child审计",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 1,
      parentTaskId: root.id,
      parentSignal: undefined,
      workspaceRoot,
    });
    assert.equal(child.decision, "dispatch");
    await until(
      () =>
        h.state.taskResults.some((x) => x.taskId === child.taskId) &&
        h.state.taskOwner.capture(child.taskId) === undefined,
    );
    const childRecords = taskRecords(h, child.taskId);
    assertRawIdentity(childRecords, child.taskId);
    assert.ok(childRecords.every((x) => x.rootTaskId === root.id));
    assert.ok(childRecords.some((x) => x.message.content === "CHILD_REAL_ORIGINAL_RESPONSE"));
    assert.equal(
      h.bus.taskGet(child.taskId).task.acceptanceMet,
      false,
      "No invented successful acceptance",
    );
    const childBeforeStop = h.bus.taskGet(child.taskId),
      childFailure = childBeforeStop.task.acceptanceEvidence;
    assert.equal(childBeforeStop.task.status, "failed");
    assert.equal(childBeforeStop.lease, undefined);
    assert.ok(childFailure.includes("必要验收未确认"));
    const appendFailure = h.fault("raw", "append", {
      when: (bytes) => bytes.includes(Buffer.from("ROOT_FINAL_ORIGINAL_RESPONSE")),
    });
    gate.release();
    await until(() => h.state.taskOwner.capture(root.id)?.returned === true);
    assert.equal(h.state.taskOwner.capture(root.id), parent);
    assert.deepEqual(plain(parent.identity), identity);
    assert.equal(h.mailbox.hasUnread(address), true);
    assert.ok(h.mailbox.peek(address).every((x, i) => x === firstPrefix[i]));
    assert.throws(
      () => h.mailbox.send("/queen/source", address, "LATE_REJECTED_RAW", "queue"),
      /关闭/,
    );
    assert.equal(h.bus.taskGet(root.id).task.acceptanceMet, false);
    const writer = h.state.taskWriters.find((x) => x.sessionId === root.id);
    assert.ok(writer?.hasUnconfirmedWork);
    assert.ok(
      h.state.writerCalls.some(
        (x) =>
          x.writer === writer &&
          x.method === "append" &&
          x.payload.includes("ROOT_FINAL_ORIGINAL_RESPONSE"),
      ),
    );
    const unconfirmed = h.bus.taskGet(root.id).task.acceptanceEvidence;
    assert.ok(unconfirmed.includes("保存未确认"));
    assert.ok(unconfirmed.includes(root.id));
    assert.ok(unconfirmed.includes("task/get 正文仅为8K预览"));
    assert.ok(h.state.faults.some((x) => x.error === appendFailure && x.remaining === 0));
    const socket = await h.connection(runtime);
    const beforeStop = h.bus.taskGet(root.id),
      models = h.state.modelCalls,
      reads = h.state.projectReads,
      tools = h.state.preTools,
      cancels = h.state.cancels;
    assert.equal(beforeStop.task.status, "running");
    assert.equal(beforeStop.lease.agentId, identity.agentId);
    assert.equal(beforeStop.lease.generation, identity.generation);
    runtime.stop();
    assert.throws(
      () => h.mailbox.send("/queen/source", address, "STOPPED_REJECTED_RAW", "trigger"),
      /关闭/,
    );
    assert.equal(h.bus.executionControl(root.id).cancel.reason, "运行时停止，收束原任务树");
    assert.equal(
      h.state.cancels,
      cancels,
      "Original durable cancellation is accepted before physical storage confirmation",
    );
    assert.equal(h.state.taskOwner.capture(root.id), parent);
    assert.deepEqual(plain(parent.identity), identity);
    assert.equal(h.bus.taskGet(root.id).task.status, "running");
    assert.equal(h.bus.taskGet(root.id).lease.generation, identity.generation);
    assert.equal(writer.hasUnconfirmedWork, true);
    assert.equal(h.mailbox.hasUnread(address), true);
    await runtime.drain();
    assert.equal(h.state.modelCalls, models);
    assert.equal(h.state.projectReads, reads);
    assert.equal(h.state.preTools, tools);
    assert.equal(h.state.taskOwner.capture(root.id), undefined);
    assert.equal(writer.hasUnconfirmedWork, false);
    assert.equal(h.mailbox.hasUnread(address), false);
    assert.equal(h.registry.get(parent.antId), undefined);
    const afterDrain = h.bus.taskGet(root.id),
      childAfterDrain = h.bus.taskGet(child.taskId);
    assert.equal(afterDrain.task.status, "cancelled");
    assert.equal(afterDrain.lease, undefined);
    assert.equal(h.state.cancels, cancels + 1);
    assert.equal(childAfterDrain.task.status, "failed");
    assert.equal(childAfterDrain.lease, undefined);
    assert.equal(childAfterDrain.task.acceptanceEvidence, childFailure);
    const records = taskRecords(h, root.id);
    assertRawIdentity(records, root.id);
    assert.equal(
      records.filter((x) => x.message.content === "ROOT_FINAL_ORIGINAL_RESPONSE").length,
      1,
    );
    assert.ok(
      records.some(
        (x) => x.message.role === "system" && x.message.content.includes("历史保存收尾未确认"),
      ),
    );
    const saved = taskMails(h, root.id).map((x) => JSON.parse(x.message.content).message.content);
    for (const content of queue) assert.equal(saved.filter((x) => x === content).length, 1);
    assert.ok(
      !records.some(
        (x) =>
          String(x.message.content).includes("LATE_REJECTED_RAW") ||
          String(x.message.content).includes("STOPPED_REJECTED_RAW"),
      ),
    );
    assert.ok(
      h.state.writerCalls.filter((x) => x.writer === writer).every((x) => x.writer === writer),
    );
    printed = await h.showTask(socket, root.id);
    const result = JSON.parse(printed);
    assert.equal(result.task.id, root.id);
    assert.equal(result.task.status, "cancelled");
    assert.equal(result.lease, undefined);
    assert.ok(result.task.acceptanceEvidence.includes("历史保存收尾未确认"));
    assert.ok(result.task.acceptanceEvidence.includes("必要验收未确认"));
    assert.ok(result.task.acceptanceEvidence.includes("轨迹状态：已确认"));
    assert.ok(result.task.acceptanceEvidence.includes(path.join(taskDir, root.id + ".jsonl")));
    assert.ok(result.task.acceptanceEvidence.includes("task/get 正文仅为8K预览；原文不裁剪"));
    assert.equal(result.task.acceptanceMet, false);
    assert.ok(result.task.acceptanceEvidence.length <= 8000);
    assert.ok(!runtime.hasActiveWork());
  });
  assert.ok(printed && printed.endsWith("\n"));
  writeFileSync(new URL("task-history-preview-c4.txt", fixture), printed, {
    encoding: "utf8",
    flag: "wx",
  });
});

function closeCapability(error) {
  if (typeof error?.confirmClose === "function") return error.confirmClose;
  for (const child of error?.errors ?? []) {
    const found = closeCapability(child);
    if (found) return found;
  }
  return error?.cause ? closeCapability(error.cause) : undefined;
}

test("DDD20 S4a: actual factory storage-first recovery keeps original Task IDs and failed owner/FD", async () => {
  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const { store, bus } = await h.taskStore();
    bus.registerAgent({ id: "original-agent", caste: "worker" });
    const first = bus.submit({ title: "原ID等待审批", acceptance: "原权限不得恢复" }),
      firstLease = bus.claim(first.id, "original-agent");
    h.registerTask(first.id);
    const approval = {
      actionId: "00000000-0000-4000-8000-00000000aaa1",
      agentId: "original-agent",
      generation: firstLease.generation,
      fingerprint: "a".repeat(64),
      approvalId: "00000000-0000-4000-8000-00000000aaa2",
      ownerId: "original-controller",
    };
    bus.requestApproval(first.id, approval);
    const second = bus.submit({ title: "原ID未知动作", acceptance: "不得执行" }),
      secondLease = bus.claim(second.id, "original-agent");
    h.registerTask(second.id);
    const action = {
      actionId: "00000000-0000-4000-8000-00000000bbb1",
      agentId: "original-agent",
      generation: secondLease.generation,
      fingerprint: "b".repeat(64),
    };
    bus.beginAction(
      second.id,
      { ...action, kind: "mcp", resources: [{ kind: "global" }] },
      { kind: "policy" },
    );
    const originalAction = plain(bus.executionControl(second.id).activeAction);
    const writerUnit = await h.taskWriter(first.id);
    const payload =
      JSON.stringify({
        role: "assistant",
        content: "LEGACY_ACCEPTED_FULL_RAW_SOURCE",
        originalTaskId: first.id,
      }) + "\n";
    const rawSync = h.fault("raw", "sync", { skip: 1 });
    const seed = await outcome(writerUnit.append(payload));
    assert.equal(seed.ok, false);
    assert.ok(contains(seed.error, rawSync));
    const originalMeta = Array.from(h.state.files).filter(([p]) =>
      p.startsWith(h.state.taskStorage.get(first.id).meta),
    );
    assert.ok(originalMeta.length > 0);
    store.close();
    const result = await outcome(h.factory());
    assert.equal(result.ok, false);
    assert.ok(contains(result.error, h.state.factoryStop));
    assert.equal(h.state.factoryModels, 1);
    assert.equal(h.state.modelCalls, 0);
    assert.equal(h.state.projectReads, 0);
    const source = h.state.files.get(h.state.taskStorage.get(first.id).raw).bytes.toString("utf8");
    assert.equal(source, payload);
    assert.ok(h.state.storeConnections.every((x) => !x.isOpen));
    const reopened = await h.taskStore();
    const a = reopened.bus.taskGet(first.id),
      b = reopened.bus.taskGet(second.id);
    assert.equal(a.task.id, first.id);
    assert.equal(b.task.id, second.id);
    assert.equal(a.task.status, "failed");
    assert.equal(b.task.status, "failed");
    assert.equal(a.lease, undefined);
    assert.equal(b.lease, undefined);
    assert.equal(reopened.bus.executionControl(first.id).approval, undefined);
    const unknown = reopened.bus.executionControl(second.id);
    assert.equal(unknown.receipt.outcome, "unknown");
    assert.deepEqual(plain(unknown.activeAction), originalAction);
    assert.equal(unknown.blocked.reason, "unknown");
    assert.equal(a.task.acceptanceMet, false);
    assert.equal(b.task.acceptanceMet, false);
    assert.equal(
      reopened.bus.state(first.id).agents.find((x) => x.id === "original-agent").status,
      "stopped",
    );
    assert.equal(h.state.modelCalls, 0);
    assert.equal(h.state.factoryModels, 1);
    reopened.store.close();
  });

  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const { store, bus } = await h.taskStore(),
      card = bus.submit({ title: "来源冲突原ID", acceptance: "保原审计" });
    h.registerTask(card.id);
    const writer = await h.taskWriter(card.id),
      payload =
        JSON.stringify({ role: "user", content: "BAD_SOURCE_RETAINED", originalTaskId: card.id }) +
        "\n";
    h.fault("raw", "sync", { skip: 1 });
    assert.equal((await outcome(writer.append(payload))).ok, false);
    store.close();
    const filename = h.state.taskStorage.get(card.id).raw,
      cell = h.state.files.get(filename),
      original = cell.dev;
    cell.dev += 1n;
    const bytes = Buffer.from(cell.bytes),
      intent = Array.from(h.state.files).filter(([name]) =>
        name.startsWith(h.state.taskStorage.get(card.id).meta),
      );
    const result = await outcome(h.factory());
    assert.equal(result.ok, false);
    assert.equal(h.state.factoryModels, 0);
    assert.ok(closeCapability(result.error), "Factory exposes original retained close owner");
    assert.ok(
      h.state.storeConnections.some((x) => x.isOpen),
      "Failed storage owner prevents database close",
    );
    assert.ok(cell.bytes.equals(bytes));
    for (const [name, value] of intent) assert.equal(h.state.files.get(name), value);
    cell.dev = original;
    await closeCapability(result.error)();
    assert.ok(h.state.storeConnections.every((x) => !x.isOpen));
    assert.equal(cell.bytes.toString("utf8"), payload);
    assert.equal(h.state.factoryModels, 0);
    assert.equal(h.state.modelCalls, 0);
  });

  await using(async (h) => {
    await h.runtime({ audit: true, mailbox: h.mailbox });
    const { store, bus } = await h.taskStore(),
      card = bus.submit({ title: "未确认FD原ID", acceptance: "保原owner" });
    h.registerTask(card.id);
    const writer = await h.taskWriter(card.id),
      payload =
        JSON.stringify({
          role: "assistant",
          content: "FAILED_FD_FULL_ORIGINAL",
          originalTaskId: card.id,
        }) + "\n";
    h.fault("raw", "sync", { skip: 1 });
    h.fault("raw", "close", { skip: 1, remaining: 3 });
    assert.equal((await outcome(writer.append(payload))).ok, false);
    store.close();
    const retained = Array.from(h.state.handles);
    assert.ok(retained.length > 0);
    const result = await outcome(h.factory());
    assert.equal(result.ok, false);
    assert.equal(h.state.factoryModels, 0);
    assert.ok(h.state.handles.size > 0);
    assert.ok(h.state.storeConnections.some((x) => x.isOpen));
    const recoveryWriters = h.state.taskWriters.filter(
      (x) => x.sessionId === card.id && x !== writer,
    );
    assert.ok(recoveryWriters.length === 1);
    const originalOwner = recoveryWriters[0];
    assert.equal(originalOwner.hasUnconfirmedWork, true);
    const confirm = closeCapability(result.error);
    assert.equal(typeof confirm, "function");
    h.state.faults = [];
    await confirm();
    assert.equal(originalOwner.hasUnconfirmedWork, false);
    assert.ok(h.state.storeConnections.every((x) => !x.isOpen));
    assert.equal(
      h.state.files.get(h.state.taskStorage.get(card.id).raw).bytes.toString("utf8"),
      payload,
    );
    assert.equal(h.state.factoryModels, 0);
    assert.equal(h.state.modelCalls, 0);
    assert.ok(
      h.state.writerCalls
        .filter((x) => x.writer.sessionId === card.id && x.method === "recover")
        .every((x) => x.writer === originalOwner || x.writer === writer),
    );
  });
});
