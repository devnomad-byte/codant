import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import { mailboxHistoryPaths } from "./fixtures/mailbox-history-paths.mjs";
import { mailboxPorts } from "./fixtures/mailbox-current-ports.mjs";
import { mailboxCurrentPins } from "./fixtures/mailbox-current-pins.mjs";
import { mailboxSchemaLeaves } from "./fixtures/mailbox-schema-leaves.mjs";
import { searchPresentationPorts } from "./fixtures/search-presentation-ports.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
// DDD20 S3b2 only: three finite NEW groups; author/root same-SHA FULL gates before FIRST.
// Actual Mailbox/context, Runtime Session/Supervisor/history/Worker and original Lease consumers.
// Exact owned Map FS, fileless SQLite and bounded model/catalog/registry ports; no native business IO.
// Full source user JSON is durable; only model/compact views project bounded system data.
// Fixed real history/TuiView/Ink frames; catalog and page production are bounded memory ports.
// Original controllers/promises/FDs only in finally; no new business recovery or old test registration.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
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
const outputRoot = new URL(fixtureEvidenceDirectory("CODANT_TEST_SESSION_EVIDENCE_DIR").href);
const productHashes = {
  "api/connection": "9f9a693101abb123ba5e9625c85abbe6b06d7cd6aadfd44be1dcfa1a5513cd7e",
  "api/connection-drain": "9c409a2a1a581c362b75411cc465d3187d2d72d0874b044defe3b74b9d24e260",
  "api/framing": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "api/protocol": "2c06ecba253af7ae9036729a3601cbce3f7e9ec3e89fa71ca5b3330f731fa2b5",
  "api/scout-approvals": "ce16ef99cb357fa574d5b2e5bb318b775b9641212b72f220ec070421ed3f32c8",
  "api/session-events": "2a51c4b4d9d874871207edf526e15e04547e60092199c55080bed393be7f30c0",
  "api/event-redaction": "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  "api/daemon-lifecycle-rpc": "fc767e4865617c44dbc39ffef06d692d1328ccfdfdf9ec90cbf1c9ddba59e5fd",
  "api/bus-subscription-pump": "fdd9269fd41e5710c88c7c79d391e0edb5f4b4f1aab3922f6e48cb3abd363175",
  "api/session-attach": "ed2c7d7928a850bb431125365025409a941c62bb60913c5a23050c3cb280fa06",
  "api/history-rpc": "13a1c18211f4fa8da278be6cbe383f66f46c3fc499f3d2c0b9418cf6942079a6",
  "api/session-lifecycle-rpc": "6ae11001298356b27bb103fc4d7be33353db2e15c919ece7fd9fb140a8a9cbe2",
  "ant/session-residency": "6ebd32f281dfd8dddc9dc9cc6070425e2893805fa1bbafdcc1cb6b24e7baa146",
  "api/scout-cancellation": "12ec8a06e2233f15ccff0e49b582625bb0bd83c25e99d781866fe86b4c1b9d48",
  "api/scout-evidence": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/scout-execution": "d19be5376f2283105832c4b69d1b21a9e54a97df5b4675012e2c99bb23162b6a",
  "api/scout-review": "1e967b203ca9b411f145015b925296f444398d1685a42db2fe76ce57f2ea9838",
  "api/scout-subtasks": "8b9239884900e540da4d072b2df92e8480956b8e421d3f0cc8a55b7fb55e0a65",
  "ant/soldier": "696b4515bcf59a44347a549bac6ab54e8de2e6e4416f86c007eddfb48a638ee8",
  "ant/review-diff": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "ant/scheduler": "afcfd6722f8ee8b0c37dc3b553fb6e436be539e138495888421e111fa8e737b2",
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "ant/tools": "cfdbe315222b6b19e02dbc4770449c436baf05cbc3a6c59a971a329a8f59161a",
  "ant/tool-read": "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "ant/tool-step": "fa362f0a9939638a6e685ff084b9e81341a7be450dabe191c2dc7f16f9515f13",
  "ant/history-manager": "189e85889e97b95d3c2c97ac84ae17dbc573a37910b222bb47ca8823353b235f",
  "ant/session-history-persistence":
    "4a5e7e4e3b1ef78535a5f7abac29348e26f3c8770236e05fff42621354edcf4d",
  "ant/session-history-writer": "79d599a77b1ae9dd176a89db447e1305ea4a932887fffb0b89680d141a41878d",
  "ant/session-history-source": "f5709188794a77e9feaf756f4f202c86045e5ff2204a4fc68f695aad20c03b83",
  "model/types": "30be6dcd93a8ea986f9d82799593c80f46fb034ce485d613953ccb1c999d02c0",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "0903380ae6cdb4b3d94fc3201d9eb9dc8334c0add3134cb3db2ad2e10369d12c",
  "ant/session": "9f5a052f269b534e6cf9030629df1a1995181a70c19f258f8b019447be8d9354",
  "ant/session-turn-supervisor": "3c7781b3579e82a4fbed7f3aee362f8629165f73d91e21b85c80be3438185d9d",
  "ant/session-operations": "9130d95307bf2ff4b4871a6702e562b068a7ed89147edb91aa8916185be8d0c3",
  "ant/execution-lease": "f0cffe0421b88807f9514fb86e3fe9851a46178b6e2fbfbd221c451726fad4a0",
  "ant/history-record": "0079a746937c378f0d8b4ce440f626ca884d33922c1cce3efb62f184c22cf610",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "ant/session-history-reader": "38559ab4676ccdb66cf5d840b463850e1583f6aa4f9eff728c5f04c6d1ac7a76",
  "ant/session-history-access": "cd26d086f57a7f03a2d9ab144578ce3dc6546dc2e3d8723b0ad2b761920dcebc",
  "ant/session-compaction": "bb051bcaee0cc13add413670b172d29fb8bd26719a11685161dbef3b86b68440",
  "ant/compact-session": "f26180d78c749d30fc59e59741bd414116c9f235841b59b574a303d6860be8db",
  "ant/compact-enhanced": "d755ab9d5f0bc536ea5423fb29b608e89286ad499eeb966bcd666987cbf38ac6",
  "ant/model-view": "9e06c68a7158ea8404741c5e66f16e4d87bb253bb5786c5a7f8ab6d9fe3f3cf1",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/events": "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  "context/model-view-schema": "fac06f0458eebb73b1e0b2c75dcce77a2c466df8394c35e87f9775f61919e87a",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compact-request": "865afb840b8d5346d2b2db142f426b563e976443cdab06c7261d3881b6296d6f",
  "context/request-view": "a20ccf28dd0cb147a1cbcf3cae7e58cdeeace79fc9e4b2f8ab1db01da3c29f49",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "memory/jobs": "feec1fde91d802e0918e40b2853a18c15e9f5f434df86da4c8b7265baf705186",
  "context/compaction-attempt-schema":
    "7432d12f593b52d3963b2d8e9e68b6e4486b66245640be8085195532ffc2673e",
  "ant/session-types": "51e3a8822b78085ce87b0a5528057e87b0459576faff237e78829e2f31ca8d5c",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  hooks: "b32c2c46b4cd3f751609f4553572ea6e57af7910604f9a8a582c37f367bdd6c8",
  "ant/worker": "17a8bc598496a5d1df9aef02c384e880e7443630f7fbe9f83cbc8468ccfb9bd9",
  "ant/worker-message": "127ea1965c062253746c92adf69bfcf71eed34e1af2bcd2389c423bef83c8e61",
  "ant/worker-tool-execution": "4ba352707c5d67389794912e186f4fd6916b6fabbd1fcdb7bbdd649ecfff8397",
  "ant/hook-action": "8b00671f07555fafe62b223e7acd47ee7df6f414d92ed7ec778453c0ce5a236c",
  "ant/worker-write-authority": "53b325ea7d5412324c93f12746bc05bf8d5696b394060140b5dacd9ad50461b1",
  "ant/worker-policy": "ecbd4bae2f413fbe62a335d0c75cb1fe7298fe1f8a21d3d28b4fca5afde44982",
  "ant/permission": "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "ant/safe-command": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/scout": "23ca2e72774af7d788f33730187045a85a87cfc9e465fbb12afe45dfa7f559ca",
  "ant/file-version": "6d0b6d73025a611605f590a9566c84db8e8a802937508fbdb3f0f4d492b73b6a",
  "ant/model-step": "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
  "ant/interrupt": "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "memory/antibody-source": "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "bus/bus": "2e232d095226944bf5fcf7fef6a8a230be45c9b88ca8588e81b643dbb8f3ccf3",
  "bus/action-commands": "c240b34aab3bd19e4d3c66a9a6a1443c146df4a4ddc00073547f93bf79b81b58",
  "bus/agent-commands": "eec4e0b74d007882848c7b09a1ca5f95f1d47110020c8f2cd0b5b93f54b78c7e",
  "bus/events": "2737c43a1d5d624295c636af7923fb3a6e6b7e293290d10c5c280f13b25c13cb",
  "bus/evidence-commands": "8fc751707c27025c47819ecacf66eb783c11f9f9c9625d75565160a4711e5ae1",
  "bus/lease-commands": "3b56dd1625c182a71301b97405333b612984a7d15ff8f59632a1bba8d40c5d34",
  "bus/signal-commands": "feb5c8361893dcf7c78379cfd970b930502e392ee6dffb84123693b5ea91eaae",
  "bus/signals": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "bus/task": "913fcb86b1c40186d94dc2f1f8cf04459987e2fed7aca20fce5cdd3d94312dc2",
  "bus/views": "df071ac7e3b782f9b5ef5d297d90301c73a976364d2ee468b7c3ee99a2585abe",
  "bus/journal": "50741dec870dfdd1e153b4226fb784fc064544b3730c1aa3301e3b22008ffddc",
  "bus/execution-state": "f2f34b2b073e377b627531b68df26b351b88a63fbd49e4ba3a46c96a71c77cdc",
  "bus/audit-event": "d3ebd0874b50b5d0e5f19628f24c41fef0cffba634eeac149c5660f6378976c0",
  "ant/write-scope": "bd6c6242ffd6f4c9207e5ed131a745db1078378bf6eadd7270de587eda835693",
  "api/scout": "a378ec7b6358b076ba8d1caa506586206e06efe9c733c294d17df07ae9aad8eb",
  "api/scout-task-owner": "8c0f6ac748c3270015b5ed04c8fa9fe79f64285d929151cfa2310977b8b5aaa2",
  "ant/queen": "231a6c85ac56f9d87540d0265b5492b87bca52444c63c022ec3bbfa50ee652c1",
  "ant/caste": "5f15050991cfb576ecd42b4c3d657c51756938aaec4b26511eb6b065b26dcf14",
  "ant/mailbox": "4f25348fe1ce942b552b626775a28ec450bdb67fce2589b44458f8d94c807ccd",
  "api/default-swarm-owner": "85d09a6da99d72bf9377bea64a94a7987c03a1a84b854f3677110ff4fa563c9e",
  "api/swarm-hub": "612e410f46004ec368b7282ebd254c96f7a356440264a0559b7718961fad72be",
  "ant/worker-tool-specs": "c5a5bb08c9a9e2bbf04e7908a7afa959486d5ccb8f3c9cd822139e359c4cc249",
  "context/ant-mail-context": "6d8b7577cfa829d08b2235aa1fee80e1a5c25e31e49c83172816cab7b2b0dcde",
  "ant/plan": "ee6863820dbcdf6aafcc26f6d18a7ad892622b2c32b96d3705a966799b29b244",
};
for (const [relative, digest] of mailboxCurrentPins) {
  const key = relative.startsWith("packages/api/src/")
    ? "api/" + relative.slice(17, -3)
    : relative.slice(18, -3);
  productHashes[key] = digest;
}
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
    "4961f4d2ab89e0a2bd99a624df8cac89659314a94bcaaa9cae491212320d35bf",
  ],
  [
    "packages/api/src/default-swarm.ts",
    "27aea93f4a952c5b869d647380cd68f83f46d8fe8bfd9f0c5da964a7c2964639",
  ],
  [
    "packages/api/src/scout-types.ts",
    "772f79f12ffeadd8ac2cd85c39a3739de5570b439a7d5c03dd820cfcd32e5d1b",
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
    gates = new Set(),
    localStores = new Set(),
    sockets = new Map(),
    controllers = new Set();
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
  const historyPaths = mailboxHistoryPaths(dir, storage);
  const rawFiles = () => [...storage.values()].map((value) => value.raw);
  const metaDirs = () => [...storage.values()].map((value) => value.meta);
  const directory = (name) =>
    [dir, writesDir, viewsDir, ...metaDirs()].includes(name) ||
    historyPaths.classify(name) === "directory";
  const project = (name, text) => {
    assert.match(name, /^(?:一|budget|denied|gone|old|a|b)\.txt$/u);
    const filename = path.join(workspaceRoot, name);
    state.projectFiles.add(filename);
    state.allowed.add(filename);
    if (text !== undefined) put(filename, text);
    return filename;
  };
  const put = (name, bytes, extra = {}) => {
    if (historyPaths.classify(name) === "file") {
      state.allowed.add(name);
    } else if (state.projectFiles.has(name)) {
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
    mtimeMs: Number(cell?.mtimeNs ?? 1n) / 1e6,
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
      if (historyPaths.classify(name) === "file") state.allowed.add(name);
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if (directory(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (
        ![dir, writesDir, ...metaDirs()].includes(name) &&
        historyPaths.classify(name) !== "directory"
      )
        return outside();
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
      if (historyPaths.classify(name) === "file") state.allowed.add(name);
      if (!state.allowed.has(name)) return outside();
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", existingAppend].includes(flags));
      const projectRead = state.projectFiles.has(name);
      if (projectRead) assert.equal(flags, "r");
      const which = projectRead
        ? "project:" + path.basename(name)
        : path.dirname(name) === viewsDir
          ? "view"
          : rawFiles().includes(name) ||
              (historyPaths.classify(name) === "file" &&
                name.endsWith(".jsonl") &&
                !name.endsWith("index.jsonl"))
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
        assert.equal(
          flags === "ax+",
          rawFiles().includes(name) ||
            (historyPaths.classify(name) === "file" && name.endsWith(".jsonl")),
        );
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
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
  class MemoryPolicy {
    constructor() {
      outside();
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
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
    scopeBound(value) {
      assert.equal(value, bound);
      return bound;
    },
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
      Uint8Array,
      TextDecoder,
      TextEncoder,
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
            if (key === "platform") return process.platform;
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
          O_RDONLY: constants.O_RDONLY,
          O_NOFOLLOW: constants.O_NOFOLLOW,
          O_NONBLOCK: constants.O_NONBLOCK,
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        lstatSync: outside,
        statSync: outside,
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
        win32: path.win32,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:async_hooks", { AsyncLocalStorage: OwnedAsyncLocalStorage }],
    ["node:string_decoder", { StringDecoder }],
    ["node:module", { createRequire: outside }],
    ["node:timers/promises", { setTimeout: outside, setImmediate: async () => {} }],
    ["node:util", { isDeepStrictEqual }],
    [
      "node:buffer",
      {
        Buffer,
        isUtf8: (bytes) => {
          try {
            new TextDecoder("utf8", { fatal: true }).decode(bytes);
            return true;
          } catch {
            return false;
          }
        },
      },
    ],
    ["stream-chain/defs.js", { none: Symbol("unselected parser"), getManyValues: outside }],
    ["stream-json/core/parser.js", { default: outside }],
    ["re2js", { RE2JS: { compile: outside } }],
    [
      new URL("model/sse.ts", core).href,
      {
        // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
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
          return historyPaths.read(state.files, id); // Exact same RAM segments; no host read.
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

    [
      new URL("ant/image-session.ts", core).href,
      { persistImage: outside, persistedText: outside, loadImage: outside },
    ],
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
      assert.equal(requested.workspaceRoot, workspaceRoot);
      requested.assertCurrent();
      return undefined;
    },
    gitContextLine: outside,
  });
  replace("ant/delegate", {
    delegateToolSpecs: () => [],
    executeDelegateTool: outside,
    DelegateCancellationReceipt: class extends Error {},
  });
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
  replace("ant/mcp-action", {
    executeMcpActionResult: (deps) => cacheDeny("mcp", deps),
    preflightMcpAction: () => undefined,
  });
  replace("ant/hook-action", { executeHookAction: (deps) => cacheDeny("hook", deps) });
  replace("ant/tool-pattern", {
    compileToolGlob: outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/web-fetch", {
    executeWebFetch: () => {
      state.webDenied += 1;
      throw state.cacheDenied;
    },
    webFetchTarget: (args) => {
      assert.equal(
        typeof args === "string" ? args : JSON.stringify(args),
        '{"url":"https://owned.invalid/observation"}',
      );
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
  for (const [identifier, exports] of mailboxPorts(core, api, outside))
    if (!replacements.has(identifier)) replacements.set(identifier, exports);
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
    if (mailboxSchemaLeaves[specifier])
      return module(new URL(mailboxSchemaLeaves[specifier] + ".ts", core).href);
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
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
  readFileSpec = toolsModule.namespace.read_file;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
            // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
      network: {
        ownerId: "memory-network",
        policyId: "memory-policy",
        policy: { mode: "full" },
        assertCurrent() {},
      },
      readScope: actor,
      sessionApproved: new Set(),
      signal,
      bashPolicy: outside,
      sandbox: outside,
      authority: new (modules.get(
        new URL("ant/worker-write-authority.ts", core).href,
      ).namespace.WorkerWriteAuthority)(bus, actor.id, signal, undefined),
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
    for (const name of [
      "ant/soldier",
      "ant/review-diff",
      "ant/scheduler",
      "model/token-budget",
      "ant/permission",
      "ant/write-domain",
      "ant/worker-task",
      "ant/events",
      "ant/history-manager",
      "ant/history-record",
      "ant/session-history-persistence",
      "ant/session-history-writer",
      "ant/image-files",
      "ant/worker-message",
      "ant/mcp-audit",
      "ant/plan-history",
      "ant/task-history-reader",
      "context/compaction-attempt-schema",
      "ant/compact-session",
      "context/task-context-schema",
      "context/ant-mail-context",
      "ant/scout",
      "ant/lifecycle-hook-owner",
      "ant/tool-pattern",
    ]) {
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
      scoutToolSpecs: toolsModule.namespace.scoutToolSpecs,
      // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
      HuntChecks: class {
        constructor() {
          outside();
        }
      },
      // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
      HuntRetainedArtifactLoader: class {
        constructor() {
          outside();
        }
      },
      createHuntPublicationPlan: outside,
      SessionManager: managerModule.namespace.SessionManager,
      WorkerAnt: ObservedWorker,
      ExecutionLease: Lease,
      isDroppableEvent: modules.get(new URL("ant/events.ts", core).href).namespace.isDroppableEvent,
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
    install("@codant/core/platform", {
      dataRoot: () => dir,
      filesystemPathKey: (name) => name.replaceAll(path.sep, "/").toLowerCase(),
      nativeExecutableBits: () => false,
    });
    install("@codant/core/hooks", { hookEngine: () => hooks });
    install("@codant/core/bus", {
      ActionResourceConflict: modules.get(new URL("bus/action-commands.ts", core).href).namespace
        .ActionResourceConflict,
      ...modules.get(new URL("bus/delegation-facts.ts", core).href).namespace,
      ...modules.get(new URL("bus/delegation-receipts.ts", core).href).namespace,
      ...modules.get(new URL("context/collaboration-evidence.ts", core).href).namespace,
      BusStorageError,
      BusError: modules.get(new URL("bus/signals.ts", core).href).namespace.BusError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
    });
    install("@codant/core/model", {
      ConfigError,
      ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
      ...modules.get(new URL("model/types.ts", core).href).namespace,
      ...modules.get(new URL("model/token-budget.ts", core).href).namespace,
      loadProjectConfig: outside,
      ModelDiscoveryFailure: class extends Error {},
      runSmoke: outside,
    });
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("memory-rpc", { handleMemoryRequest: outside }); // This unrelated RPC is never selected.
    service("scout-skills", {
      // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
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
      ...(runtimeOptions.worktree ? { dataDir: dir } : {}),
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
            ["daemon/initialize", "swarm/message", "session/attach", "approval/respond"].includes(
              method,
            ),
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
    rawHistory: (id) => historyPaths.read(state.files, id),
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
  ["../capacity-display.ts", "1de9638f786f7e7f37115aff409608c0e93ee1b075ec6bcfa9afe13abb3ecd8c"],
  ["../computer-command.ts", "94676850dae7696d19977e2495dd46f3128451010a0621073cb1752f5f504b24"],
  ["status-view.ts", "8134b1dbd509baa58c91493762e15346ecd6c926076f1089485b3cb4ac1b4173"],
  ["image-draft-view.ts", "28a7a01a4885b8d4a84001629a1abbae9f64a10fa31616d6218ec92340cf3723"],
  ["mention-view.ts", "98f10da23a6c0aabdbe192d3d1b93f8037bdd84120afa891bc2b4c2156196d0d"],
  ["computer-view.ts", "e925ae1b4391b39883f7da7c5cc141a2b2e3f42da3e0141a4269bd1662214fd7"],
  ["skill-browser.ts", "eb0829a7c37b33c1cd5927ecc83bf75d68be3b152106ff3ef551b9ab3f98719b"],
  ["skill-view.ts", "7e5b3bba1410721c5070050d5c2ce6bcc1f9744d8d2861e7811fb73896329d61"],
  ["view.tsx", "2c559322e33740fd6a4affaeeaff264bbbba6b52ef1c401d28afbe343bd6b013"],
  ["layout.ts", "1f16363f13b612d5477b0160964a0dcb0d73ae0e33228c2061cc43cff1498c20"],
  ["conversation-view.ts", "168965ab0dea0a9a8d4fea298ccae0556815243a23fb7168dc76c1bf058a942d"],
  ["approval.tsx", "3eb481db49b633647f23e9cc932aef733ea504175f3678aab167bd401344e165"],
  ["screen-text.ts", "912d9608d9494dd95834486cc62eff50d2d36a4986c3a2fdce8934367cc2ff65"],
  ["composer.ts", "a24edbcc85fbcfcef9051c159c76aa49b71fee1adbb33f287ef71104fd5f7c10"],
  ["brand.ts", "2cc01647be31523edb5926c0ce72b4448839df7ece0d12ad6978376b84cd0a18"],
  ["transcript.ts", "abd0becf4f9e77d9163ca7d4d3de51d5ec8a0c4a5c6701d3d42b1e20127c1d2e"],
  ["list-view.ts", "9bc818c798b9f58e98944f39447968e059f67cfad911117976f3ff28483ebd2b"],
  ["swarm-view.ts", "db4dd05391adab3f9e81390b6ad023d0ba8ed3a3c5abfa061931558b4ca47016"],
  ["history-view.ts", "14d6a26a68ff7815d80e4f1e492d022dad4f22b6865a49b81eae3ae36ec50d12"],
  ["memory-view.ts", "a9ec0bdb58b0a77dc1de1206526f4820cdd8c8142eb55ac9332ce5decb9762f7"],
  ["relative-time.ts", "317f97f729f3849df8c77eeea84600e544e7d26673e03adf855d5d8057c31b53"],
  ["mcp-view.ts", "7d17a963eb98954baab9524bc33e2c7988ab49e4c45c2c87987c29cc1d0356e1"],
  ["mcp-actions.ts", "ad83a6d9904c090b0c0a522a85cc473e0792df5f2e8225d2a1de3a79203d3be5"],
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
  for (const [identifier, exports] of new Map([
    ...searchPresentationPorts(uiRoot, deny),
    ...replacements,
  ]))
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
  for (const [identifier, source] of uiCode) {
    if (units.has(identifier)) continue;
    units.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("imports"),
      }),
    );
  }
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
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
  // New directory and exclusive artifacts, after assertions and original host restoration.
  const fixture = pathToFileURL(mkdtempSync(new URL("mailbox-residency-", outputRoot)) + "/");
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
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
        frames: frames.map(({ frame, ...meta }) => meta),
      },
      null,
      2,
    ) + "\n",
    { encoding: "utf8", flag: "wx" },
  );
}

// Exactly three NEW registrations follow. Never import/register the original green groups.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
function sourceMessages(h, history) {
  return history.filter((message) => h.mailContext.readAntMail(message) !== undefined);
}
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the original bounded fixture seam and assertions.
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
  const raw = h.rawHistory(id);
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
    ...(extra.mailboxOnly
      ? { tasks: [h.mailContext.antMailTask(h.bus.taskGet(original.taskId).task)] }
      : {}),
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
// NEW S3b2 body is authored statically; no behavior is authorized before both FULL gates.
const cliPins = [
  ["../capacity-display.ts", "1de9638f786f7e7f37115aff409608c0e93ee1b075ec6bcfa9afe13abb3ecd8c"],
  ["useDaemon.ts", "52054faf574b114078b9da2074ded5443f3017e17572cf093537d48338116421"],
  ["daemon-messages.ts", "6a5b7eea900a0938df7db5932ed2cc859be818aa1765885e5b3766518687ea08"],
  ["messages.ts", "c21508449d73587d4662cba85d87dc17713c6aadd6c77f91eee60a43368e4f14"],
  ["daemon-state.ts", "04e17b2cc0493d37da8917e3e55c82c3f2553197d6b788d72842a4d1b4722009"],
  ["daemon-sessions.ts", "7fffab57edecbcd5072f5471afb1dd2ecbcd13d02ac4f26fe60985a9afb32a36"],
  ["connection-frame.ts", "864bfcfb659d7159914fa2ac02561cbf639a977e34a4e55a28c040d9443a2f7b"],
  ["root.tsx", "e02d7ae566c812b04f2e709a2f490565768c7eb3324412b4ea97e0858054449e"],
];
const cliSourceCode = new Map();
let rootReceiptSource, rootReceiptLocator;
for (const [file, expected] of cliPins) {
  const url = new URL(file, uiRoot),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, file);
  if (file === "connection-frame.ts") {
    const tree = ts.createSourceFile(file, raw, ts.ScriptTarget.ES2022, true);
    const declaration = tree.statements.filter(
      (node) => ts.isClassDeclaration(node) && node.name?.text === "TuiRpcError",
    );
    assert.equal(declaration.length, 1);
    cliSourceCode.set(
      "owned:tui-rpc-error",
      ts.transpileModule(declaration[0].getText(tree), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    );
    continue;
  }
  if (file === "root.tsx") {
    const tree = ts.createSourceFile(file, raw, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
    const callbacks = [];
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "then" &&
        ts.isCallExpression(node.expression.expression) &&
        node.expression.expression.expression.getText(tree) === "daemonHook.antMessage"
      ) {
        assert.equal(node.arguments.length, 1);
        assert.ok(ts.isArrowFunction(node.arguments[0]));
        callbacks.push(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    assert.equal(callbacks.length, 1);
    const callback = callbacks[0],
      sanitizer = tree.statements.find(
        (node) => ts.isFunctionDeclaration(node) && node.name?.text === "sanitizeCommandName",
      );
    assert.ok(sanitizer);
    rootReceiptSource =
      sanitizer.getText(tree) +
      "\nexport function show(result, antId) { return (" +
      callback.getText(tree) +
      ")(result); }";
    rootReceiptLocator = Object.freeze({
      sourceSha: expected,
      sourceStart: callback.getStart(tree),
      sourceEnd: callback.end,
      sourceUtf8Start: Buffer.byteLength(raw.slice(0, callback.getStart(tree))),
      sourceUtf8End: Buffer.byteLength(raw.slice(0, callback.end)),
      callbackSha: hash(callback.getText(tree)),
    });
    continue; // Only this original callback and its sanitizer are selected, never Root navigation.
  }
  const output = ts.transpileModule(raw, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  assert.ok(!output.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
  cliSourceCode.set(url.href.replace(/\.ts$/, ".js"), output.outputText);
}
async function cliClosed() {
  let outside = 0,
    dirty = false,
    cursor = 0,
    current,
    endpoint = "owned-cli-A";
  const clients = [],
    delivered = [],
    owned = new Set(),
    gates = new Set();
  const cells = [],
    timeouts = new Map(),
    intervals = new Map();
  let nextTimer = 0;
  const deny = () => {
    outside += 1;
    throw new Error("Outside owned CLI callback fixture");
  };
  const clock = (map, ms, expected, callback) => {
    assert.equal(ms, expected);
    assert.equal(typeof callback, "function");
    assert.ok(timeouts.size + intervals.size < 8);
    map.set(++nextTimer, callback);
    return nextTimer;
  };
  const slot = (kind, initial) => {
    assert.ok(cursor < 128);
    const index = cursor++;
    if (!cells[index]) cells[index] = { kind, ...initial() };
    assert.equal(cells[index].kind, kind);
    return cells[index];
  };
  const changed = (a, b) => !a || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const React = {
    useRef(value) {
      return slot("ref", () => ({ value: { current: value } })).value;
    },
    useState(initial) {
      const cell = slot("state", () => ({
        value: typeof initial === "function" ? initial() : initial,
      }));
      cell.set ??= (update) => {
        cell.value = typeof update === "function" ? update(cell.value) : update;
        dirty = true;
      };
      return [cell.value, cell.set];
    },
    useCallback(callback, deps) {
      const cell = slot("callback", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.value = callback;
        cell.deps = [...deps];
      }
      return cell.value;
    },
    useEffect(effect, deps) {
      const cell = slot("effect", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.effect = effect;
        cell.deps = [...deps];
        cell.pending = true;
      }
    },
  }; // Original bounded scheduling cells; React itself is deliberately substituted here.
  const inert = () => {};
  const replacements = new Map([
    ...searchPresentationPorts(uiRoot, deny),
    ["react", React],
    ["node:crypto", { randomUUID: deny }],
    [
      uiRoot + "connection.js",
      {
        // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Preserve the original bounded fixture seam and assertions.
        TuiDaemonClient: class {
          constructor(selected) {
            assert.ok(["owned-cli-A", "owned-cli-B"].includes(selected) && clients.length < 2);
            const listeners = new Map(),
              plans = [];
            const client = {
              connected: true,
              selected,
              listeners,
              plans,
              disconnected: 0,
              on(name, callback) {
                assert.ok(
                  [
                    "stateChange",
                    "reconnecting",
                    "reconnected",
                    "sessionState",
                    "sessionEvent",
                    "hookDiagnostic",
                    "hookDiagnosticError",
                    "approvalRequest",
                    "commandRulesChanged",
                    "swarmEvent",
                    "busEvent",
                  ].includes(name),
                );
                assert.ok(!listeners.has(name) && listeners.size < 11);
                listeners.set(name, callback);
              },
              disconnect() {
                this.connected = false;
                this.disconnected += 1;
                listeners.clear();
              },
              swarmMessage(id, content) {
                assert.equal(id, "owned-worker-2");
                assert.equal(content, "有限CLI邮件");
                assert.ok(plans.length > 0);
                return plans.shift();
              },
              sessionStart(cwd) {
                assert.equal(cwd, workspaceRoot);
                return Promise.resolve({ sessionId: "replacement-session" });
              },
              sessionExit(id) {
                assert.equal(id, "session-owned-cli-A");
                return Promise.resolve({ ok: true });
              },
            };
            clients.push(client);
            return new Proxy(client, {
              get: (target, name) => (name in target ? target[name] : deny),
            });
          }
        },
      },
    ],
    [
      uiRoot + "daemon-bootstrap.js",
      {
        bootstrapDaemon(options) {
          assert.equal(options.isCurrent(), true);
          options.updateState({
            status: "connected",
            sessionId: "session-" + endpoint,
            model: "owned-model",
          });
          options.onReady();
        },
      },
    ],
    [uiRoot + "daemon-history.js", { useDaemonHistory: () => ({}) }],
    [uiRoot + "daemon-skills.js", { useDaemonSkills: () => createUnsupportedSkillsPorts(deny) }],
    [
      uiRoot + "daemon-skill-submit.js",
      { useDaemonSkillSubmit: () => createUnsupportedSkillsPorts(deny).submitSkill },
    ],
    [uiRoot + "daemon-memory.js", { useDaemonMemory: () => ({}) }],
    [
      uiRoot + "daemon-swarm.js",
      {
        useDaemonSwarm: () => ({
          swarm: undefined,
          refreshSwarm: deny,
          startSwarm: inert,
          resetSwarm: inert,
          receiveSwarm: deny,
          receiveSwarmBus: deny,
        }),
      },
    ],
    [
      uiRoot + "daemon-approvals.js",
      {
        useDaemonApprovals: () => ({
          approval: undefined,
          respondApproval: deny,
          receiveApproval: deny,
          resetApprovals: inert,
          rules: { list: deny, revoke: deny },
        }),
      },
    ],
    [
      uiRoot + "daemon-sender.js",
      {
        useDaemonSender: () => ({
          submit: deny,
          requestInFlightRef: { current: undefined },
          durableInputs: undefined,
          hasHeld: () => false,
          pauseQueue: deny,
          notifyHeld: deny,
          confirmHistory: inert,
          resetSender: inert,
          drainQueue: inert,
          resumeQueue: inert,
        }),
      },
    ],
    [
      uiRoot + "daemon-recovery.js",
      {
        useDaemonRecovery: () => ({
          resetRecovery: inert,
          recoverSession: deny,
          receiveState: deny,
        }),
      },
    ],
    [
      uiRoot + "daemon-context.js",
      {
        useDaemonContext: () => ({ compactNow: deny, contextBreakdown: deny, resetContext: inert }),
      },
    ],
    [
      uiRoot + "daemon-controls.js",
      {
        useDaemonControls: () => ({
          setMode: deny,
          refresh: deny,
          resetControls: inert,
          noteKeystroke: deny,
        }),
      },
    ],
    [
      uiRoot + "daemon-inventory.js",
      {
        useDaemonInventory: () => ({
          mcp: createUnsupportedMcpFacade(deny),
          mcpStatus: deny,
          skillsList: deny,
          resetInventory: inert,
        }),
      },
    ],
    [
      "owned:receipt",
      {
        addMessage: (text) => {
          current.messages.addMessage(text);
          render();
        },
      },
    ],
  ]);
  const context = createContext(
    {
      URL,
      Date,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Buffer: Object.freeze({ byteLength: Buffer.byteLength }),
      fetch: deny,
      process: new Proxy(
        {},
        { get: (_target, name) => (name === "cwd" ? () => workspaceRoot : deny()) },
      ),
      console: new Proxy({}, { get: deny }),
      setTimeout: (callback, ms) => clock(timeouts, ms, 100, callback),
      clearTimeout: (id) => timeouts.delete(id),
      setInterval: (callback, ms) => clock(intervals, ms, 1000, callback),
      clearInterval: (id) => intervals.delete(id),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const rpcErrorUnit = new SourceTextModule(cliSourceCode.get("owned:tui-rpc-error"), {
    context,
    identifier: "owned:tui-rpc-error",
    importModuleDynamically: deny,
  });
  await rpcErrorUnit.link(deny);
  await rpcErrorUnit.evaluate();
  replacements.get(uiRoot + "connection.js").TuiRpcError = rpcErrorUnit.namespace.TuiRpcError;
  const modules = new Map();
  for (const [identifier, exports] of replacements)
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
  for (const [identifier, raw] of zodCode)
    modules.set(
      identifier,
      new SourceTextModule(raw, { context, identifier, importModuleDynamically: deny }),
    );
  for (const name of ["daily-input-protocol"]) {
    const identifier = new URL(name + ".ts", api).href;
    modules.set(
      identifier,
      new SourceTextModule(code.get(identifier), {
        context,
        identifier,
        importModuleDynamically: deny,
      }),
    );
  }
  {
    const identifier = new URL("context/file-attachment-schema.ts", core).href;
    modules.set(
      identifier,
      new SourceTextModule(code.get(identifier), {
        context,
        identifier,
        importModuleDynamically: deny,
      }),
    );
  }
  for (const [identifier, source] of cliSourceCode)
    if (identifier !== "owned:tui-rpc-error")
      modules.set(
        identifier,
        new SourceTextModule(source, { context, identifier, importModuleDynamically: deny }),
      );
  const screen = readFileSync(new URL("screen-text.ts", uiRoot), "utf8");
  assert.equal(hash(screen), uiPins.find(([name]) => name === "screen-text.ts")[1]);
  const screenTree = ts.createSourceFile("screen-text.ts", screen, ts.ScriptTarget.ES2022, true);
  const screenParts = screenTree.statements.filter(
    (node) =>
      (ts.isVariableStatement(node) &&
        node.declarationList.declarations.some(
          (decl) => decl.name.getText(screenTree) === "CONTROL_CHARS",
        )) ||
      (ts.isFunctionDeclaration(node) && node.name?.text === "sanitize"),
  );
  assert.equal(screenParts.length, 2);
  const receiptCode = ts.transpileModule(
    'import { addMessage } from "owned:receipt";\n' +
      screenParts.map((node) => node.getText(screenTree)).join("\n") +
      "\n" +
      rootReceiptSource,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
  ).outputText;
  const receipt = new SourceTextModule(receiptCode, {
    context,
    identifier: "owned:root-ant-callback",
    importModuleDynamically: deny,
  });
  const link = (name, parent) => {
    if (name === "zod") return modules.get(new URL("index.js", zodRoot).href);
    if (name === "@codant/api/daily-input-protocol")
      return modules.get(new URL("daily-input-protocol.ts", api).href);
    if (name === "@codant/core/file-attachment")
      return modules.get(new URL("context/file-attachment-schema.ts", core).href);
    return (
      modules.get(name.startsWith(".") ? new URL(name, parent.identifier).href : name) ?? deny()
    );
  };
  const hook = modules.get(uiRoot + "useDaemon.js"),
    messages = modules.get(uiRoot + "daemon-messages.js");
  for (const unit of [hook, messages, receipt]) {
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
  }
  const onEvent = (event) => {
    delivered.push(plain(event));
    current.messages.onDaemonEvent(event);
  };
  const render = () => {
    for (let count = 0; count < 12; count++) {
      cursor = 0;
      dirty = false;
      const projected = messages.namespace.useDaemonMessages(),
        daemon = hook.namespace.useDaemon(onEvent, endpoint);
      current = { messages: projected, daemon };
      for (const cell of cells)
        if (cell.kind === "effect" && cell.pending) {
          cell.pending = false;
          cell.cleanup?.();
          cell.cleanup = cell.effect();
        }
      if (!dirty) return;
    }
    throw new Error("Bounded actual hook scheduling did not settle");
  };
  const close = async () => {
    for (const gate of gates) gate.release();
    await Promise.allSettled([...owned]);
    const failures = [];
    for (const cell of [...cells].reverse())
      if (cell.kind === "effect" && cell.cleanup) {
        try {
          const cleanup = cell.cleanup;
          cell.cleanup = undefined;
          cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
    try {
      assert.equal(timeouts.size + intervals.size, 0);
      assert.ok(clients.every((client) => client.disconnected === 1 && !client.listeners.size));
      assert.equal(outside, 0);
      assert.equal(owned.size, 0);
    } catch (error) {
      failures.push(error);
    }
    cells.length = 0;
    timeouts.clear();
    intervals.clear();
    if (failures.length)
      throw new AggregateError(failures, "Original CLI resources failed to settle");
  };
  try {
    render();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    clients,
    delivered,
    close,
    rootReceiptLocator,
    rpcError: (reason) => new rpcErrorUnit.namespace.TuiRpcError(-32603, reason),
    get messages() {
      return Array.from(current.messages.messages, (message) => ({
        ...message,
        at: new Date(1_700_000_000_000),
      }));
    },
    scene() {
      return current.daemon.state.sessionId;
    },
    held() {
      assert.ok(gates.size < 2);
      let resolve;
      const wait = new Promise((done) => {
        resolve = done;
      });
      const gate = {
        wait,
        release: (value = { ok: true }) => {
          gates.delete(gate);
          resolve(value);
        },
      };
      gates.add(gate);
      return gate;
    },
    send(plan) {
      assert.ok(clients.at(-1).plans.length < 8 && owned.size < 4);
      clients.at(-1).plans.push(plan);
      const operation = current.daemon.antMessage("owned-worker-2", "有限CLI邮件");
      owned.add(operation);
      void operation.then(
        () => owned.delete(operation),
        () => owned.delete(operation),
      );
      return operation;
    },
    show(result) {
      receipt.namespace.show(result, "owned-worker-2");
    },
    switchEndpoint() {
      endpoint = "owned-cli-B";
      render();
    },
    async switchSession() {
      const operation = current.daemon.newSession();
      owned.add(operation);
      void operation.then(
        () => owned.delete(operation),
        () => owned.delete(operation),
      );
      await operation;
      render();
    },
  };
}

async function quiet(h, current, sessions) {
  assert.equal(sessions.get(current.session.id), current.entry);
  await until(
    () =>
      current.entry.execution === undefined &&
      current.entry.turnController === undefined &&
      sessions.status(current.session.id).busy === false,
  );
  for (let round = 0; round < 32; round++) await Promise.resolve();
}
function queenFor(h) {
  const original = h.active({ id: "queen" });
  return new h.Queen({
    registry: h.registry,
    bus: h.bus,
    mailbox: h.mailbox,
    modelClient: h.modelClient,
    taskId: original.taskId,
    generation: original.generation,
  });
}
const rpcFrame = (socket, id) => socket.frames.find((frame) => frame.id === id);
async function rpc(socket, id, method, params) {
  socket.request(id, method, params);
  await until(() => rpcFrame(socket, id) !== undefined);
  return rpcFrame(socket, id);
}
function frameSource(h, current, mode = "queue") {
  const saved = rawMails(h, current.session.id),
    record = saved.mails.find((item) => JSON.parse(item.content).message.deliveryMode === mode);
  assert.ok(record);
  return {
    kind: "history",
    frameName: "mailbox-residency-history.txt",
    mode,
    sessionId: current.session.id,
    record,
    rawBytes: Buffer.byteLength(saved.raw),
  };
}

test("DDD20 S3b2: actual receiver queues bounded original continuations and fresh mailbox turns", async () => {
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    assert.equal(current.session.history.filter((message) => message.role === "user").length, 0);
    const submits = h.state.submits,
      gate = h.gate();
    h.mailbox.send("/peer/queue", path, "空闲先排队", "queue");
    for (let round = 0; round < 16; round++) await Promise.resolve();
    assert.equal(h.state.streamCalls, 0);
    assert.equal(h.state.submits, submits);
    h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
    h.mailbox.send("/peer/trigger", path, "首次通信任务", "trigger");
    await until(() => h.state.streamCalls === 1);
    const taskId = current.session.taskId,
      execution = current.entry.execution;
    assert.ok(taskId && execution);
    execution.assertCurrent();
    assert.equal(h.state.submits, submits + 1);
    const task = h.bus.taskGet(taskId).task,
      request = h.state.streamRequests[0];
    const taskInput = request.messages.find(
      (message) =>
        message.role === "user" && JSON.parse(message.content).source === "ant-mailbox-turn",
    );
    assert.ok(taskInput);
    assert.deepEqual(JSON.parse(taskInput.content), {
      version: 1,
      source: "ant-mailbox-turn",
      id: taskId,
      title: task.title,
      acceptance: task.acceptance,
    });
    assert.ok(
      current.session.history
        .filter((message) => message.role === "user")
        .every((message) => h.mailContext.readAntMail(message) !== undefined),
    );
    assert.equal(rawMails(h, current.session.id).mails.length, 2);
    assert.equal(h.mailbox.hasUnread(path), false);
    h.accept(taskId);
    gate.release();
    await quiet(h, current, runtime.sessions);
    h.mailbox.send("/peer/queue", path, "完成后普通队列不续跑", "queue");
    for (let round = 0; round < 32; round++) await Promise.resolve();
    assert.equal(h.state.streamCalls, 1);
    assert.equal(h.state.submits, submits + 1);
    assert.equal(h.mailbox.peek(path)[0].content, "完成后普通队列不续跑");
  });
  await using(async (h) => {
    // Notification limit independently of mailbox capacity; same-object ACK is an explicit
    // finite consumer boundary here, not a persistent Writer or model-delivery claim.
    const signal = h.registry.get(h.entry.antId).abortController.signal;
    const operations = new h.SessionOperations(signal, () => {});
    let unitEntry,
      wakes = 0;
    const resident = new h.SessionResidency(
      {
        registry: h.registry,
        mailbox: h.mailbox,
        limits: {
          maxTurns: 1,
          maxToolRounds: 1,
          trailAmount: 1,
          idleTimeoutS: 600,
        },
      },
      operations,
      (entry) => entry === unitEntry,
      async () => {
        wakes += 1;
        return "";
      },
      () => false,
      async () => {
        throw new Error("Unit timer must remain idle");
      },
      (entry) => {
        unitEntry = entry;
      },
    );
    resident.setup(h.session, h.entry.scout, h.entry.antId, h.entry.retainedContext);
    const path = h.registry.get(h.entry.antId).agentPath;
    let entered = false,
      rejected;
    const stop = h.observeOriginal(
      operations.observe(h.session.id, () => {
        if (entered) return;
        entered = true;
        h.mailbox.ack(path, h.mailbox.peek(path));
        for (let index = 1; index < 64; index++) {
          h.mailbox.send("/peer", path, "原callback" + index, "trigger");
          h.mailbox.ack(path, h.mailbox.peek(path));
        }
        try {
          h.mailbox.send("/peer", path, "第65个callback必须拒绝", "trigger");
        } catch (error) {
          rejected = error;
        }
      }),
    );
    h.mailbox.send("/peer", path, "原callback0", "trigger");
    assert.match(String(rejected), /唤醒队列已满/);
    assert.equal(h.mailbox.hasUnread(path), false);
    await h.own(operations.drain());
    stop();
    assert.equal(wakes, 0);
    assert.equal(operations.active, 0);
    assert.equal(h.state.streamCalls + h.state.modelCalls, 0);
  });
  await using(async (h) => {
    // Four original grant Maps are observed at executor DENY boundaries, never executed.
    const actor = h.worker(),
      active = h.active(actor),
      sessionApproved = new Set();
    const target = "https://owned.invalid/observation";
    sessionApproved.add(
      JSON.stringify(["web_fetch", workspaceRoot, target, "memory-network", "memory-policy"]),
    );
    let asks = 0;
    const tools = h.toolsFor(actor, active.execution.signal, {
      sessionApproved,
      approvalHandler: async () => {
        asks += 1;
        return "approved_for_session";
      },
    });
    const capture = async () => {
      for (const name of ["write_file", "bash", "mcp__owned__observation"]) {
        const denied = await outcome(
          tools.executeResult(name, "{}", active.taskId, active.generation, "confirm"),
        );
        assert.equal(denied.ok, false);
        assert.equal(denied.error, h.state.cacheDenied);
      }
      const denied = await outcome(
        tools.executeHook(
          { command: ["owned-unselected"] },
          {},
          active.taskId,
          active.generation,
          "confirm",
          {},
        ),
      );
      assert.equal(denied.ok, false);
      assert.equal(denied.error, h.state.cacheDenied);
      return h.state.cachePorts.slice(-4);
    };
    const original = await capture();
    for (const item of original) item.grants.set("owned-prior-human-grant", "original");
    const restore = tools.beginMailboxTurn(),
      isolated = await capture();
    isolated.forEach((item, index) => {
      assert.equal(item.kind, original[index].kind);
      assert.notEqual(item.grants, original[index].grants);
      assert.equal(item.grants.size, 0);
      item.grants.set("owned-mail-grant", "not-inherited");
    });
    const denied = () =>
      outcome(
        tools.executeResult(
          "web_fetch",
          JSON.stringify({ url: target }),
          active.taskId,
          active.generation,
          "confirm",
        ),
      );
    assert.equal((await denied()).error, h.state.cacheDenied);
    assert.equal(asks, 1);
    assert.equal((await denied()).error, h.state.cacheDenied);
    assert.equal(asks, 1);
    restore();
    restore();
    const restored = await capture();
    restored.forEach((item, index) => {
      assert.equal(item.grants, original[index].grants);
      assert.deepEqual(
        Array.from(item.grants.entries(), (entry) => Array.from(entry)),
        [["owned-prior-human-grant", "original"]],
      );
    });
    assert.equal((await denied()).error, h.state.cacheDenied);
    assert.equal(asks, 1);
    assert.equal(sessionApproved.size, 1);
    assert.equal(h.state.webDenied, 3);
    const begin = h.WorkerTools.prototype.beginMailboxTurn;
    let depth = 0,
      restores = 0;
    h.WorkerTools.prototype.beginMailboxTurn = function () {
      const disposer = begin.call(this);
      depth += 1;
      return () => {
        disposer();
        depth -= 1;
        restores += 1;
      };
    };
    const first = await outcome(
      ownMessage(h, actor, [], {
        mailboxOnly: true,
        sink: {
          emit(event) {
            if (event.type === "turn/started") {
              assert.equal(depth, 1);
              throw h.state.cacheDenied;
            }
          },
        },
      }),
    );
    assert.equal(first.ok, false);
    assert.ok(contains(first.error, h.state.cacheDenied));
    assert.equal(depth, 0);
    assert.equal(restores, 1);
    const controller = h.registry.get(h.entry.antId).abortController,
      gate = h.gate(),
      cancelledHistory = [],
      eventStart = h.state.sessionEvents.length;
    h.state.streamPlans.push({ text: "有限内存普通回答", wait: gate.wait });
    const cancelled = outcome(
      ownMessage(h, actor, cancelledHistory, { mailboxOnly: true, signal: controller.signal }),
    );
    await until(() => h.state.streamCalls === 1);
    assert.equal(depth, 1);
    controller.abort(new Error("Original fixture cancellation"));
    gate.release();
    const interrupted = await cancelled;
    assert.equal(interrupted.ok, true);
    assert.match(interrupted.value.reply, /本轮已中断/);
    assert.equal(controller.signal.aborted, true);
    const marker = cancelledHistory.at(-1);
    assert.equal(marker.role, "system");
    assert.match(marker.content, /\[中断标记\]/);
    assert.ok(marker.content.includes(`worker ${actor.id} 被中断`));
    const terminals = h.state.sessionEvents
      .slice(eventStart)
      .filter((event) =>
        ["turn/interrupted", "turn/completed", "turn/failed"].includes(event.type),
      );
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].type, "turn/interrupted");
    assert.equal(terminals[0].antId, actor.id);
    assert.equal(terminals[0].sessionId, h.session.id);
    assert.equal(terminals[0].error, "用户中断");
    assert.equal(controller.signal.reason.message, "Original fixture cancellation");
    assert.equal(depth, 0);
    assert.equal(restores, 2);
    h.WorkerTools.prototype.beginMailboxTurn = begin;
  });
  await using(async (h) => {
    const path = "/mailbox/original-limit",
      history = [];
    const actor = h.worker({
      mailbox: h.mailbox,
      mailboxPath: path,
      limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
    });
    h.state.streamPlans.push({
      text: "有限内存普通回答",
      observe: async () => {
        h.mailbox.send("/late", path, "原上限外完整保留", "trigger");
      },
    });
    const result = await outcome(ownMessage(h, actor, history, { mailboxOnly: true }));
    assert.equal(result.ok, false);
    assert.match(String(result.error), /轮次上限/);
    assert.equal(h.state.streamCalls, 1);
    assert.equal(h.state.submits, 1);
    assert.equal(h.mailbox.peek(path)[0].content, "原上限外完整保留");
    assert.equal(history.filter((message) => message.role === "user").length, 0);
  });
});

test("DDD20 S3b2: actual connection retains each sender approval owner and current CLI receipt", async () => {
  await using(async (h) => {
    const queen = queenFor(h),
      runtime = await h.runtime({ mailbox: h.mailbox, queen });
    const current = await h.startManaged(runtime.sessions),
      path = h.registry.get(current.entry.antId).agentPath;
    const a = await h.connection(runtime, queen),
      b = await h.connection(runtime, queen);
    const first = h.gate(),
      second = h.gate(),
      turnEnd = h.gate();
    let ending = false,
      held = false;
    h.state.onHook = (event) => {
      if (event === "turn_end" && !held) {
        held = true;
        ending = true;
        return turnEnd.wait;
      }
    };
    h.state.streamPlans.push(
      { text: "有限内存普通回答", wait: first.wait },
      { text: "有限内存普通回答", wait: second.wait },
    );
    const human = outcome(h.own(runtime.sessions.send(current.session.id, "原真人有界轮")));
    await until(() => h.state.streamCalls === 1);
    const originalTask = current.session.taskId,
      originalLease = current.entry.execution,
      submits = h.state.submits;
    assert.deepEqual(
      plain(
        (
          await rpc(a, "mail-A", "swarm/message", {
            antId: current.entry.antId,
            content: "A被原忙轮消费",
          })
        ).result,
      ),
      { ok: true },
    );
    const messageA = h.mailbox.peek(path)[0];
    h.accept(originalTask);
    first.release();
    await until(() => h.state.streamCalls === 2);
    assert.equal(h.mailbox.contains(path, messageA.id), false);
    second.release();
    await until(() => ending);
    let decisionB;
    h.state.streamPlans.push({
      text: "有限内存普通回答",
      observe: async (request) => {
        decisionB = await runtime.approvals.requestApproval({
          approvalId: "owned-approval-B",
          tool: "owned-observation",
          path: "memory-only",
          signal: request.signal,
        });
      },
    });
    assert.deepEqual(
      plain(
        (
          await rpc(b, "mail-B", "swarm/message", {
            antId: current.entry.antId,
            content: "B须有自己的callback",
          })
        ).result,
      ),
      { ok: true },
    );
    const messageB = h.mailbox.peek(path)[0];
    turnEnd.release();
    assert.equal((await human).ok, true);
    await until(() => b.frames.some((frame) => frame.method === "approval/request"));
    assert.equal(h.state.streamCalls, 3);
    assert.equal(h.state.submits, submits + 1);
    assert.notEqual(current.session.taskId, originalTask);
    assert.notEqual(current.entry.execution, originalLease);
    current.entry.execution.assertCurrent();
    assert.equal(a.frames.filter((frame) => frame.method === "approval/request").length, 0);
    assert.equal(b.frames.filter((frame) => frame.method === "approval/request").length, 1);
    const wrong = await rpc(a, "wrong-peer", "approval/respond", {
      approvalId: "owned-approval-B",
      decision: "approved",
    });
    assert.equal(wrong.error.code, -32012);
    assert.equal(decisionB, undefined);
    h.accept(current.session.taskId);
    assert.deepEqual(
      plain(
        (
          await rpc(b, "right-peer", "approval/respond", {
            approvalId: "owned-approval-B",
            decision: "approved",
          })
        ).result,
      ),
      { ok: true },
    );
    await quiet(h, current, runtime.sessions);
    assert.equal(decisionB, "approved");
    assert.equal(h.state.streamCalls, 3);
    assert.equal(h.mailbox.contains(path, messageB.id), false);
    let disconnected;
    h.state.streamPlans.push({
      text: "有限内存普通回答",
      observe: async (request) => {
        disconnected = await runtime.approvals.requestApproval({
          approvalId: "owned-disconnect",
          tool: "owned-observation",
          path: "memory-only",
          signal: request.signal,
        });
      },
    });
    await rpc(a, "mail-disconnect", "swarm/message", {
      antId: current.entry.antId,
      content: "仅验证原owner断连",
    });
    await until(() => a.frames.some((frame) => frame.method === "approval/request"));
    h.accept(current.session.taskId);
    a.destroy();
    await quiet(h, current, runtime.sessions);
    assert.equal(disconnected, "abort");
    assert.equal(
      runtime.approvals.resolveApproval("owned-disconnect", "approved", "another-peer"),
      false,
    );
    assert.equal(h.state.streamCalls, 4);
    assert.equal(h.state.timeouts.size, 0);
    b.destroy();
  });
  await using(async (h) => {
    const queen = queenFor(h),
      runtime = await h.runtime({ mailbox: h.mailbox, queen });
    const current = await h.startManaged(runtime.sessions),
      socket = await h.connection(runtime, queen);
    await rpc(socket, "attach", "session/attach", { sessionId: current.session.id });
    const failure = new Error("Owned notification consumer failure");
    const before = h.state.submits;
    h.state.onHook = (event) => {
      if (event === "turn_start") throw failure;
    };
    const accepted = await rpc(socket, "accepted-failure", "swarm/message", {
      antId: current.entry.antId,
      content: "受理但处理未开始",
    });
    assert.deepEqual(plain(accepted.result), { ok: true });
    await until(() => h.registry.get(current.entry.antId).detail?.includes("已入邮箱"));
    assert.equal(
      h.mailbox.peek(h.registry.get(current.entry.antId).agentPath)[0].content,
      "受理但处理未开始",
    );
    assert.ok(
      socket.frames.some(
        (frame) =>
          frame.method === "session/event" &&
          frame.params.type === "turn/failed" &&
          frame.params.error.includes("已入邮箱"),
      ),
    );
    for (let round = 0; round < 32; round++) await Promise.resolve();
    assert.equal(h.state.submits, before + 1);
    assert.equal(h.state.streamCalls, 0);
    socket.destroy();
  });
  const cli = await cliClosed();
  try {
    const success = await cli.send(Promise.resolve({ ok: true }));
    cli.show(success);
    assert.equal(success.ok, true);
    assert.match(cli.messages.at(-1).text, /已入邮箱/);
    const failure = await cli.send(Promise.reject(cli.rpcError("原接收者已关闭\u001b[31m")));
    cli.show(failure);
    assert.equal(failure.ok, false);
    assert.match(cli.messages.at(-1).text, /原接收者已关闭/);
    assert.equal(cli.messages.at(-1).text.includes("\u001b"), false);
    assert.equal(failure.unconfirmed, undefined);
    const uncertain = await cli.send(Promise.reject(new Error("有限普通timeout/parse失败")));
    cli.show(uncertain);
    assert.equal(uncertain.unconfirmed, true);
    assert.match(cli.messages.at(-1).text, /投递回执未确认/);
    assert.match(cli.messages.at(-1).text, /避免重复发送/);
    for (const malformed of [{}, { ok: "true" }]) {
      const invalid = await cli.send(Promise.resolve(malformed));
      assert.equal(invalid.ok, false);
      assert.equal(invalid.unconfirmed, true);
      assert.match(invalid.reason, /无效投递回执/);
      cli.show(invalid);
      assert.match(cli.messages.at(-1).text, /投递回执未确认/);
      assert.match(cli.messages.at(-1).text, /避免重复发送/);
    }
    const receiptMessages = cli.messages;
    const original = cli.held(),
      oldScene = cli.scene();
    const late = cli.send(original.wait);
    await cli.switchSession();
    assert.notEqual(cli.scene(), oldScene);
    const count = cli.messages.length;
    original.release();
    const ignored = await late;
    assert.equal(ignored, undefined);
    cli.show(ignored);
    assert.equal(cli.messages.length, count);
    const oldClient = cli.clients[0],
      replaced = cli.held(),
      oldReply = cli.send(replaced.wait);
    cli.switchEndpoint();
    assert.equal(oldClient.connected, false);
    replaced.release({ ok: false });
    assert.equal(await oldReply, undefined);
    assert.equal(cli.clients.length, 2);
    assert.ok(cli.delivered.every((event) => !String(event.text).includes("入邮箱")));
    await renderMailboxFrames([
      {
        kind: "receipt",
        frameName: "mailbox-residency-receipt-wide.txt",
        messages: receiptMessages,
        expected: receiptMessages.map((message) => message.text),
      },
      {
        kind: "receipt",
        frameName: "mailbox-residency-receipt-narrow.txt",
        messages: receiptMessages,
        expected: receiptMessages.map((message) => message.text),
      },
    ]);
  } finally {
    await cli.close();
  } // Only original hooks, timers, clients and held promises.
});

test("DDD20 S3b2: actual exit and aborted Runtime stop save all original unread source before release", async () => {
  let historyFrame;
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    const originals = [];
    for (let index = 0; index < 5; index++) {
      h.mailbox.send("/peer/closing", path, "关闭仍保留完整原文" + index, "queue");
      originals.push(index < 4 ? h.mailbox.peek(path)[index] : undefined);
    }
    const writer = current.entry.historyWriter,
      saved = [];
    const originalAppend = writer.append.bind(writer);
    writer.append = async (payload) => {
      saved.push(payload);
      return originalAppend(payload);
    };
    const exit = outcome(h.own(runtime.sessions.exit(current.session.id)));
    assert.throws(() => h.mailbox.send("/late", path, "关闭当刻拒绝", "trigger"), /关闭/);
    assert.equal((await exit).ok, true);
    assert.equal(runtime.sessions.get(current.session.id), undefined);
    assert.equal(h.registry.get(current.entry.antId), undefined);
    assert.equal(h.mailbox.hasUnread(path), false);
    const raw = rawMails(h, current.session.id);
    assert.equal(raw.mails.length, 5);
    assert.ok(saved.length >= 2);
    assert.deepEqual(
      raw.mails.map((record) => JSON.parse(record.content).message.content),
      Array.from({ length: 5 }, (_unused, index) => "关闭仍保留完整原文" + index),
    );
    for (let index = 0; index < 4; index++)
      assert.deepEqual(JSON.parse(raw.mails[index].content).message, plain(originals[index]));
    assert.equal(h.state.streamCalls + h.state.modelCalls, 0);
    historyFrame = frameSource(h, current);
  });
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    for (let index = 0; index < 5; index++)
      h.mailbox.send("/peer/stop", path, "停止也保存" + index, "queue");
    const handle = h.registry.get(current.entry.antId),
      writer = current.entry.historyWriter;
    runtime.stop();
    assert.equal(handle.abortController.signal.aborted, true);
    assert.throws(() => h.mailbox.send("/late", path, "同步封口", "queue"), /关闭/);
    await h.own(runtime.drain());
    assert.equal(h.mailbox.hasUnread(path), false);
    assert.equal(runtime.sessions.get(current.session.id), undefined);
    assert.equal(h.registry.get(current.entry.antId), undefined);
    assert.equal(rawMails(h, current.session.id).mails.length, 5);
    assert.equal(writer.hasUnconfirmedWork, false);
    assert.equal(h.state.submits, 0);
  });
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    for (let index = 0; index < 5; index++)
      h.mailbox.send("/peer/failure", path, "原失败批次" + index, "queue");
    const first = h.mailbox.peek(path),
      writer = current.entry.historyWriter;
    const failed = h.fault("raw", "sync");
    const exit = await outcome(h.own(runtime.sessions.exit(current.session.id)));
    assert.equal(exit.ok, false);
    assert.ok(contains(exit.error, failed));
    assert.equal(runtime.sessions.get(current.session.id), current.entry);
    assert.equal(current.entry.historyWriter, writer);
    assert.ok(current.entry.pendingHistory);
    assert.ok(writer.hasUnconfirmedWork);
    assert.ok(h.registry.get(current.entry.antId));
    assert.ok(h.mailbox.peek(path).every((message, index) => message === first[index]));
    assert.equal(h.state.files.get(h.storageFor(current.session.id).raw).bytes.length, 0);
    assert.throws(() => h.mailbox.send("/late", path, "失败也不重新准入", "queue"), /关闭/);
    assert.equal(
      (await outcome(h.own(runtime.sessions.send(current.session.id, "不得重开业务")))).ok,
      false,
    );
    // Product storage-only closing retry confirms the same pending Writer and original owner.
    assert.equal((await outcome(h.own(runtime.sessions.exit(current.session.id)))).ok, true);
    const raw = rawMails(h, current.session.id);
    assert.equal(raw.mails.length, 5);
    assert.equal(new Set(raw.mails.map((record) => record.content)).size, 5);
    assert.equal(h.mailbox.hasUnread(path), false);
    assert.equal(h.registry.get(current.entry.antId), undefined);
    assert.equal(h.state.streamCalls + h.state.modelCalls + h.state.submits, 0);
  });
  await using(async (h) => {
    const { runtime, current, path } = await runtimeSession(h);
    const callback = current.entry.timer.callback,
      originalExit = runtime.sessions.exit.bind(runtime.sessions);
    let exitPromise, lateFailure;
    runtime.sessions.exit = (...args) => (exitPromise = h.own(originalExit(...args)));
    const stop = h.observeOriginal(
      h.registry.setOnChange((event) => {
        if (event.kind !== "unregistered" || event.ant.id !== current.entry.antId) return;
        try {
          h.mailbox.send("/late/unregister", path, "原注销同步通知必须拒绝", "queue");
        } catch (error) {
          lateFailure = error;
        }
      }),
    );
    h.mailbox.send("/peer/fallback", path, "原timer不能丢未读", "queue");
    h.state.virtualNow += 600_001;
    callback();
    for (let round = 0; round < 16; round++) await Promise.resolve();
    assert.equal(exitPromise, undefined);
    assert.equal(runtime.sessions.get(current.session.id), current.entry);
    await sessionAnswer(h, runtime, current, "真人读取队列");
    assert.equal(rawMails(h, current.session.id).mails.length, 1);
    h.state.virtualNow += 600_001;
    callback();
    assert.ok(exitPromise);
    await exitPromise;
    assert.equal(runtime.sessions.get(current.session.id), undefined);
    assert.equal(h.registry.get(current.entry.antId), undefined);
    assert.match(String(lateFailure), /关闭/);
    assert.equal(h.mailbox.hasUnread(path), false);
    assert.equal(h.state.streamCalls, 1);
    stop();
  });
  assert.ok(historyFrame);
  await renderMailboxFrames([historyFrame]);
});
