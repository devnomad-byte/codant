// DDD20 S2c2a only: two finite NEW groups; author/root same-SHA FULL gates before FIRST.
// Actual Runtime/Subtasks/Cancellation, original Worker/Session/TaskOwner and Lease consumers.
// Fixed model/mailbox/policy/catalog/service ports; owned Map FS and fileless SQLite.
// No native filesystem business, network, process, sandbox, worktree or external tool execution.
// Actual API parent/descendant owners are covered; Session parents, action producers and UI are outside.
// Original controllers and promises are captured; finally releases only existing owned capabilities.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
    "7a7fa618a7fb740c06ac35aae392a1c9619d6581e54ced8aee06c8eb2fbda1d0",
  "ant/session-history-writer": "0eea9ddd603b3f7160e9cbc291cdc635ab6212c7b5d3b003d63e7f5e21964d41",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "b930693b44839c9f8eec177852cf224dff1899c2f122989944e07690eb8f5cca",
  "ant/session-turn-supervisor": "1e2dbcf4d755f64bac6a56c768c38894ddfffdfd564c73f0ffc775e4839b15ae",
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
  "ant/compact-enhanced": "f27e28984783000db428abe65eb22d3b89e801c0f1814ec6a61d56d5268c277b",
  "ant/model-view": "826d733971959fbd0bbba50f8f910eb073f9a93994c941eb2c151b1af6f3111b",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/events": "c6280a538378d427c0c0fe640aeb239d51b4e9749781e07eecaedcf594057962",
  "context/model-view-schema": "4132c706cdf4217156c4497b83411cce26ca1c920778242c948da9c899395b47",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compact-request": "842def5d885666db42fb21728458ca7b501d21bfb9f429c884cecc5ed9d4258a",
  "context/request-view": "8539bd3eff96d67edb12a7e39ccf355cb2057a4a912b7358256efdb42863d68f",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "memory/jobs": "be33aadb57a699a77c736dc7d0bb3da61a4c72a1b15628abc651072aeb14f849",
  "context/compaction-attempt-schema":
    "23cf9157b5b45676035d08f8d594edc9f028c2f22054d083c961db5ce2db43b2",
  "ant/session-types": "cd3919ccd1eaa38eee18b39300afc94664a372b7394ab6b532da19dc6c4b40d5",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  hooks: "e1308e3f3c96678bc5b6221000ac632fdf273a22b587ef115119f7d05d7541d5",
  "ant/worker": "a0cc8735c60be992fb5317235f5c68b9f599bb772b80882dca92d6e69fd33c2b",
  "ant/worker-message": "698ab1c0911ece55478a87055d419b66812378ed2f652f9b52ce7ec597756a75",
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
  "api/scout": "07e06ae556d5e957a051535d9b30890bff5a36f02eba8dacace203869bb59e1b",
  "api/scout-task-owner": "2f6258ca5cf97d7875e270f88f184206b09bde52407ffc5bbbaa8bdb1147d586",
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
const dir = path.resolve("/.codant-virtual-ddd20-parent-owner");
const workspaceRoot = path.resolve("/.codant-virtual-ddd20-parent-workspace");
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
    throw new Error("Outside DDD20 S2c2a owned memory fixture");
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
        abortController: new AbortController(),
      };
      handle.agentPath = "/queen/" + handle.id; // Finite registry-address port; no mailbox transport.
      state.registry.set(handle.id, handle);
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
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-status", id, status });
    },
    setDetail(id, detail) {
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-detail", id, detail });
    },
    unregister(id, reason) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      state.registry.delete(id);
      state.events.push({ op: "registry-release", id, reason });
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
            (request.tools ?? []).every((tool) => ["read_file", "grep"].includes(tool.name)),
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
              ["read_file", "grep", "glob", "list_dir"].includes(tool.name),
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
          assert.ok(state.uuids < 256);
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
  replace("ant/worker-tool-specs", { workerToolSpecs: () => [readFileSpec, grepSpec] });
  replace("ant/patch-format", { parsePatch: outside });
  replace("ant/plan", { parsePlanArgs: outside, renderPlan: outside });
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
  return {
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

const evidenceFacts = (h, taskId) =>
  h.bus.evidence(taskId, undefined, 64).data.flatMap((item) => {
    try {
      return [JSON.parse(item.text)];
    } catch {
      return [];
    }
  });
const metaFor = (parentTaskId, file, parentSignal) => ({
  parentTaskId,
  caste: "worker",
  kind: "code",
  files: [file],
  workspaceRoot,
  parentSignal,
});
const calls = (h) => ({
  models: h.state.modelCalls,
  streams: h.state.streamCalls,
  tools: h.state.preTools,
  posts: h.state.postTools,
  prepares: h.state.prepareCalls,
  merges: h.state.mergeCalls,
});
const antibodyCalls = (h) =>
  h.state.events.filter((item) => item.op === "antibody-observation").length;
const closes = (h, which) =>
  h.state.events.filter((item) => item.op === "close" && item.which === which).length;

function completionConsumer(h, owners, cancel) {
  return new h.state.Subtasks({
    bus: h.bus,
    registry: h.registry,
    parentOwner: (id) => owners.capture(id),
    config: { enabled: false, thresholdPersist: false },
    cancel: cancel ?? (async (id, reason) => h.state.requestedCancels.push({ id, reason })),
    dispatch: () => assert.fail("The completion consumer cannot dispatch new business"),
  });
}

// These are the only registrations. The reused S2c1 registrations are not imported or copied.
test("DDD20 S2c2a: actual failed API parent retains original descendants and settles naturally", async () => {
  await using(async (h) => {
    const runtime = await h.runtime();
    const rootGate = h.gate(),
      childGate = h.gate(),
      deepGate = h.gate(),
      lateGate = h.gate();
    const failure = new Error("原父普通执行不可恢复失败");
    let actualSubtasks,
      delayEvaluation = false;
    const ensure = h.state.Subtasks.prototype.ensureThresholds;
    h.state.Subtasks.prototype.ensureThresholds = async function () {
      actualSubtasks = this; // Observe the actual Runtime instance; threshold calculation stays real.
      if (delayEvaluation) await lateGate.wait;
      return ensure.call(this);
    };
    h.state.modelPlans.push(async () => {
      await rootGate.wait;
      throw failure;
    });
    const root = h.bus.submit({ title: "原 API 父失败", acceptance: "有限原后代监督" });
    runtime.runWorkerHunt(root.id, workspaceRoot);
    await until(() => h.state.modelCalls === 1);
    const parent = h.state.taskOwner.capture(root.id);
    assert.ok(parent?.identity);
    const parentExecution = h.state.events.find(
      (item) => item.op === "run-task" && item.taskId === root.id,
    ).execution;
    const scope = h.state.runtimeScope;
    scope.acquireWildcard(root.id, parent.identity.generation);
    h.state.modelPlans.push(async () => {
      await childGate.wait;
      return h.result("原子返回");
    });
    const child = await runtime.spawnSubtask({
      task: "原在途子",
      ...metaFor(root.id, "child.txt", parent.controller.signal),
      turns: 1,
    });
    assert.equal(child.decision, "dispatch");
    await until(() => h.state.modelCalls === 2);
    const childOwner = h.state.taskOwner.capture(child.taskId);
    assert.ok(childOwner?.identity);
    h.state.modelPlans.push(async () => {
      await deepGate.wait;
      return h.result("原深层返回");
    });
    const deep = await runtime.spawnSubtask({
      task: "原深层孙卡",
      ...metaFor(child.taskId, "deep.txt", childOwner.controller.signal),
      turns: 1,
    });
    assert.equal(deep.decision, "dispatch");
    await until(() => h.state.modelCalls === 3);
    const deepOwner = h.state.taskOwner.capture(deep.taskId);
    assert.ok(deepOwner?.identity);
    const sibling = await runtime.spawnSubtask({
      task: "已排队的原兄弟",
      ...metaFor(root.id, "child.txt", parent.controller.signal),
      turns: 1,
    });
    assert.equal(sibling.decision, "queue");
    assert.equal(h.state.taskOwner.capture(sibling.taskId), undefined);
    assert.equal(h.bus.taskGet(sibling.taskId).task.status, "pending");
    assert.ok(actualSubtasks.meta.has(sibling.taskId));
    delayEvaluation = true;
    const oldEvaluation = outcome(
      h.own(
        actualSubtasks.evaluateAndDispatch(
          sibling.taskId,
          actualSubtasks.meta.get(sibling.taskId),
          1,
        ),
      ),
    );
    let physical = false;
    void parent.done.then(() => {
      physical = true;
    });
    rootGate.release();
    await until(
      () =>
        parent.returned &&
        childOwner.controller.signal.aborted &&
        deepOwner.controller.signal.aborted,
    );
    assert.equal(physical, false);
    assert.equal(h.state.taskOwner.capture(root.id), parent);
    assert.equal(h.bus.taskGet(root.id).lease.agentId, parent.identity.agentId);
    assert.equal(h.bus.taskGet(root.id).lease.generation, parent.identity.generation);
    assert.equal(h.registry.get(parent.antId).id, parent.antId);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true).taskId, root.id);
    assert.equal(parentExecution.signal.aborted, false);
    parentExecution.assertCurrent();
    assert.equal(h.state.failures, 0);
    assert.equal(antibodyCalls(h), 0);
    assert.equal(h.state.modelCalls, 3);
    assert.ok(runtime.hasActiveWork());
    assert.ok(
      h.bus.evidence(root.id).data.some((item) => /原父普通执行不可恢复失败/u.test(item.text)),
    );
    const renewal = [...h.state.timers].find((item) => item.milliseconds === 30_000);
    assert.ok(renewal);
    const renewals = h.state.renewals;
    renewal.callback();
    assert.equal(h.state.renewals, renewals + 1);
    childGate.release();
    await until(() => childOwner.returned);
    assert.equal(h.state.taskOwner.capture(child.taskId), childOwner);
    assert.equal(physical, false);
    deepGate.release();
    await until(() => physical && h.bus.taskGet(root.id).task.status === "failed");
    assert.equal(h.state.taskOwner.capture(root.id), undefined);
    assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
    assert.equal(h.state.taskOwner.capture(deep.taskId), undefined);
    assert.equal(h.registry.get(parent.antId), undefined);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true), undefined);
    assert.equal(h.state.failures, 1);
    assert.equal(h.state.completes, 0);
    assert.equal(
      antibodyCalls(h),
      0,
      "Deferred physical settlement cannot start memory extraction",
    );
    for (const id of [child.taskId, deep.taskId, sibling.taskId])
      assert.equal(h.bus.taskGet(id).task.status, "cancelled");
    const released = h.state.events
      .filter((item) => item.op === "registry-release")
      .map((item) => item.id);
    assert.ok(released.indexOf(deepOwner.antId) < released.indexOf(childOwner.antId));
    assert.ok(released.indexOf(childOwner.antId) < released.indexOf(parent.antId));
    const before = {
      ...calls(h),
      constructs: h.state.workerConstructs,
      failures: h.state.failures,
      cancels: h.state.cancels,
    };
    lateGate.release();
    const late = await oldEvaluation;
    assert.equal(late.ok, false);
    assert.match(String(late.error), /父任务.*已关闭/u);
    assert.deepEqual(
      {
        ...calls(h),
        constructs: h.state.workerConstructs,
        failures: h.state.failures,
        cancels: h.state.cancels,
      },
      before,
    );
    assert.equal(h.state.runningModels, 0);
    assert.equal(h.state.runtimeDrains, 0, "Natural parent settlement never calls Runtime.drain");
    assert.equal(h.state.postTools + h.state.prepareCalls + h.state.mergeCalls, 0);
  });
});

test("DDD20 S2c2a: completion and cancellation consume original physical owners under bounded authority", async () => {
  await using(async (h) => {
    await h.runtime(); // Load the actual TaskOwner and Subtasks classes, without launching a Runtime task.
    const errors = [],
      settled = [];
    const owners = new h.state.TaskOwner(
      (error) => errors.push(error),
      (id) => settled.push(id),
    );
    const gate = completionConsumer(h, owners);
    const parent = h.active({ id: "bounded-completed-parent" });
    const [child] = h.bus.decompose(parent.taskId, "bounded-completed-parent", parent.generation, [
      { title: "已 completed 原后置", acceptance: "只内存宿主事实" },
    ]);
    const childLease = h.bus.claim(child.id, "bounded-completed-child");
    const post = h.gate();
    owners.start(child.id, async () => {
      await post.wait;
    });
    const original = owners.capture(child.id);
    owners.bindLease(child.id, {
      agentId: "bounded-completed-child",
      generation: childLease.generation,
    });
    h.accept(child.id);
    h.bus.complete(child.id, "bounded-completed-child", childLease.generation);
    let finished = false;
    const checking = outcome(
      gate.completionGate(parent.taskId, () => parent.execution.assertCurrent()),
    );
    void checking.then(() => {
      finished = true;
    });
    await until(() => h.state.timeouts.size === 1);
    assert.equal(original.returned, false);
    h.fireWait();
    await until(() => h.state.timeouts.size === 1);
    assert.equal(finished, false);
    await gate.finalize(
      child.id,
      metaFor(parent.taskId, "completed.txt"),
      () => true,
      () => assert.fail("A completed result does not notify failure"),
    );
    assert.equal(
      evidenceFacts(h, parent.taskId).find((item) => item.source === "subtask-result").status,
      "completed",
    );
    post.release();
    await until(() => owners.capture(child.id) === undefined);
    assert.equal(original.returned, true);
    h.fireWait();
    assert.deepEqual(await checking, { ok: true, value: true });
    assert.deepEqual(settled, [child.id]);
    assert.equal(errors.length, 0);
    assert.equal(h.state.requestedCancels.length, 0);

    for (const status of ["failed", "cancelled"]) {
      const id = "bounded-" + status;
      const next = h.active({ id });
      const [card] = h.bus.decompose(next.taskId, id, next.generation, [
        { title: "原 " + status + " 子", acceptance: "不猜成功" },
      ]);
      if (status === "failed") {
        const lease = h.bus.claim(card.id, "known-failure-child");
        h.bus.fail(card.id, "known-failure-child", lease.generation, "真实已知子失败");
      } else h.bus.cancel(card.id, "真实已知子取消");
      const rejected = await outcome(
        gate.completionGate(next.taskId, () => next.execution.assertCurrent()),
      );
      assert.equal(rejected.ok, false);
      assert.ok(String(rejected.error).includes(card.id));
      assert.ok(String(rejected.error).includes(status));
      assert.equal(h.state.timeouts.size, 0);
    }

    const bounded = h.active({ id: "bounded-expiry-parent" });
    const [late] = h.bus.decompose(bounded.taskId, "bounded-expiry-parent", bounded.generation, [
      { title: "合法后置仍未返回", acceptance: "保持120秒原界" },
    ]);
    const lateLease = h.bus.claim(late.id, "bounded-expiry-child"),
      latePost = h.gate();
    owners.start(late.id, async () => {
      await latePost.wait;
    });
    h.accept(late.id);
    h.bus.complete(late.id, "bounded-expiry-child", lateLease.generation);
    const deadline = outcome(
      gate.completionGate(bounded.taskId, () => bounded.execution.assertCurrent()),
    );
    await until(() => h.state.timeouts.size === 1);
    h.fireWait(120_000);
    assert.deepEqual(await deadline, { ok: true, value: false });
    assert.deepEqual(
      h.state.requestedCancels.map((item) => item.id),
      [late.id],
    );
    assert.equal(owners.capture(late.id).returned, false);
    latePost.release();
    await until(() => owners.capture(late.id) === undefined);

    const controller = new AbortController(),
      cancelCause = new (Object.getPrototypeOf(h.ConfigError))("原完成门等待取消");
    const current = h.active({ id: "bounded-cancel-parent" }, controller.signal);
    const [pending] = h.bus.decompose(current.taskId, "bounded-cancel-parent", current.generation, [
      { title: "已完成仍后置", acceptance: "原权持续核对" },
    ]);
    const pendingLease = h.bus.claim(pending.id, "bounded-cancel-child"),
      pendingPost = h.gate();
    owners.start(pending.id, async () => {
      await pendingPost.wait;
    });
    h.accept(pending.id);
    h.bus.complete(pending.id, "bounded-cancel-child", pendingLease.generation);
    const cancelled = outcome(
      gate.completionGate(current.taskId, () => current.execution.assertCurrent()),
    );
    await until(() => h.state.timeouts.size === 1);
    controller.abort(cancelCause);
    h.fireWait();
    const rejected = await cancelled;
    assert.equal(rejected.ok, false);
    assert.ok(contains(rejected.error, cancelCause));
    assert.equal(
      h.state.requestedCancels.length,
      1,
      "Cancellation cannot dispatch another deadline request",
    );
    pendingPost.release();
    await until(() => owners.capture(pending.id) === undefined);
    assert.equal(
      h.state.modelCalls +
        h.state.streamCalls +
        h.state.postTools +
        h.state.prepareCalls +
        h.state.mergeCalls,
      0,
    );
    assert.equal(h.state.timeouts.size, 0);
  });

  await using(async (h) => {
    const parentGate = h.gate(),
      prepareGate = h.gate();
    const root = h.bus.submit({ title: "准备等待中的原父", acceptance: "父有效而子已取消" });
    const parentEnd = new Error("有限原父随后自然收束");
    let preparing;
    const runtime = await h.runtime({
      worktree: true,
      memoryPrepare: async (id, _root, current) => {
        if (id === root.id) return current();
        const accepted = current();
        assert.equal(accepted, true);
        preparing = id;
        await prepareGate.wait;
        return accepted; // Original finite reply; the actual caller must recheck its child signal.
      },
    });
    h.state.modelPlans.push(async () => {
      await parentGate.wait;
      throw parentEnd;
    });
    runtime.runWorkerHunt(root.id, workspaceRoot);
    await until(() => h.state.modelCalls === 1);
    const parent = h.state.taskOwner.capture(root.id);
    assert.ok(parent?.identity);
    const execution = h.state.events.find(
      (item) => item.op === "run-task" && item.taskId === root.id,
    ).execution;
    const before = {
      ...calls(h),
      constructs: h.state.workerConstructs,
      registry: h.state.registry.size,
    };
    const child = await runtime.spawnSubtask({
      task: "原子准备等待",
      ...metaFor(root.id, "admission.txt", parent.controller.signal),
      turns: 1,
    });
    assert.equal(child.decision, "dispatch");
    await until(() => preparing === child.taskId);
    const original = h.state.taskOwner.capture(child.taskId);
    assert.ok(original);
    assert.equal(original.returned, false);
    const cancelReason = "记忆准备等待中仅原子取消";
    const cancellation = await runtime.cancelHunt(child.taskId, cancelReason);
    assert.deepEqual(plain(cancellation), { ok: true, converged: false });
    const cancelCause = original.controller.signal.reason;
    assert.equal(original.controller.signal.aborted, true);
    assert.equal(cancelCause.message, cancelReason);
    assert.equal(parent.controller.signal.aborted, false);
    execution.assertCurrent();
    prepareGate.release();
    await original.done;
    await until(() => h.bus.taskGet(child.taskId).task.status === "cancelled");
    assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
    assert.equal(original.identity, undefined);
    assert.equal(original.antId, undefined);
    assert.equal(h.bus.taskGet(child.taskId).lease, undefined);
    assert.ok(contains(original.controller.signal.reason, cancelCause));
    assert.equal(parent.controller.signal.aborted, false);
    execution.assertCurrent();
    assert.deepEqual(
      { ...calls(h), constructs: h.state.workerConstructs, registry: h.state.registry.size },
      before,
    );
    assert.equal(h.registry.get(parent.antId).id, parent.antId);
    parentGate.release();
    await parent.done;
    assert.equal(h.bus.taskGet(root.id).task.status, "failed");
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.prepareCalls + h.state.mergeCalls + h.state.postTools, 0);
    assert.equal(h.state.runtimeDrains, 0);
  });

  await using(
    async (h) => {
      const runtime = await h.runtime();
      const parentGate = h.gate();
      h.state.modelPlans.push(async () => {
        await parentGate.wait;
        return h.result("原 FD 父的已验证有限回答");
      });
      const parent = h.bus.submit({ title: "原 FD 活动物理父", acceptance: "有限 host 事实" });
      runtime.runWorkerHunt(parent.id, workspaceRoot);
      await until(() => h.state.modelCalls === 1);
      const parentOwner = h.state.taskOwner.capture(parent.id);
      assert.ok(parentOwner?.identity);
      const parentExecution = h.state.events.find(
        (item) => item.op === "run-task" && item.taskId === parent.id,
      ).execution;
      const file = h.project("a.txt", "真实自有 Map 文件正文\n");
      const read = h.fault("project:a.txt", "read", {
        error: Object.assign(new Error("原 FD 读取失败"), { code: "EIO" }),
      });
      const close = h.fault("project:a.txt", "close", { error: new Error("原 FD close 未确认") });
      h.completeTool("read_file", { path: file });
      const child = await runtime.spawnSubtask({
        task: "原 FD 消费者",
        ...metaFor(parent.id, "a.txt", parentOwner.controller.signal),
        turns: 1,
      });
      assert.equal(child.decision, "dispatch");
      await until(() => h.state.taskOwner?.capture(child.taskId)?.returned === true);
      const owner = h.state.taskOwner.capture(child.taskId),
        actor = h.state.runtimeWorkers.find((item) => item.id === owner.antId);
      const actualFailure = h.state.taskErrors.find((item) => item.taskId === child.taskId).error;
      assert.ok(contains(actualFailure, read));
      assert.ok(contains(actualFailure, close));
      assert.equal(h.state.handles.size, 1);
      assert.ok(actor.readResources.hasActiveWork);
      const gate = completionConsumer(h, h.state.taskOwner);
      // An explicit memory-only logical winner does not prove the real consumer FD has closed.
      h.accept(child.taskId);
      h.bus.complete(child.taskId, owner.identity.agentId, owner.identity.generation);
      const rejected = await outcome(
        gate.completionGate(parent.id, () => parentExecution.assertCurrent()),
      );
      assert.equal(rejected.ok, false);
      assert.match(String(rejected.error), /已返回但物理资源未收束/u);
      assert.equal(h.state.taskOwner.capture(child.taskId), owner);
      assert.equal(h.registry.get(owner.antId).id, owner.antId);
      const before = {
        ...calls(h),
        reads: h.state.projectReads,
        closes: closes(h, "project:a.txt"),
      };
      assert.deepEqual(plain(await actor.readResources.drain()), []);
      assert.deepEqual(plain(h.state.taskOwner.settleResources()), []);
      await owner.done;
      assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
      assert.equal(h.state.handles.size, 0);
      assert.equal(closes(h, "project:a.txt"), before.closes + 1);
      assert.equal(h.state.projectReads, before.reads);
      assert.deepEqual(calls(h), {
        models: before.models,
        streams: before.streams,
        tools: before.tools,
        posts: before.posts,
        prepares: before.prepares,
        merges: before.merges,
      });
      assert.equal(
        await gate.completionGate(parent.id, () => parentExecution.assertCurrent()),
        true,
      );
      h.accept(parent.id);
      parentGate.release();
      await until(() => h.state.taskOwner.capture(parent.id) === undefined);
      await parentOwner.done;
      assert.equal(h.bus.taskGet(parent.id).task.status, "completed");
      assert.equal(h.state.modelCalls, 2);
      assert.equal(
        h.state.postTools + h.state.failures + h.state.prepareCalls + h.state.mergeCalls,
        0,
      );
      assert.equal(antibodyCalls(h), 0);
    },
    { hooksEnabled: true },
  );

  await using(async (h) => {
    const runtime = await h.runtime();
    const parentGate = h.gate(),
      childGate = h.gate();
    h.state.modelPlans.push(async () => {
      await parentGate.wait;
      return h.result("原整树取消父返回");
    });
    const root = h.bus.submit({ title: "整树原父", acceptance: "逻辑与物理不自等待" });
    runtime.runWorkerHunt(root.id, workspaceRoot);
    await until(() => h.state.modelCalls === 1);
    const parent = h.state.taskOwner.capture(root.id);
    h.state.modelPlans.push(async () => {
      await childGate.wait;
      return h.result("原整树取消子返回");
    });
    const child = await runtime.spawnSubtask({
      task: "原整树子",
      ...metaFor(root.id, "cancel.txt", parent.controller.signal),
      turns: 1,
    });
    assert.equal(child.decision, "dispatch");
    await until(() => h.state.modelCalls === 2);
    const childOwner = h.state.taskOwner.capture(child.taskId);
    const response = await runtime.cancelHunt(root.id, "只受理原整树取消");
    assert.deepEqual(plain(response), { ok: true, converged: false });
    assert.equal(parent.returned, false);
    assert.equal(h.state.taskOwner.capture(root.id), parent);
    assert.equal(h.state.cancels, 0);
    assert.ok(parent.controller.signal.aborted && childOwner.controller.signal.aborted);
    parentGate.release();
    await until(() => parent.returned);
    assert.equal(h.state.taskOwner.capture(root.id), parent);
    assert.equal(h.bus.taskGet(root.id).task.status, "claimed");
    childGate.release();
    await until(
      () =>
        h.state.taskOwner.capture(root.id) === undefined &&
        h.bus.taskGet(root.id).task.status === "cancelled",
    );
    await parent.done;
    assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
    assert.equal(
      h.state.completes +
        h.state.failures +
        h.state.postTools +
        h.state.prepareCalls +
        h.state.mergeCalls,
      0,
    );
    assert.equal(h.state.modelCalls, 2);
    assert.equal(h.state.runtimeDrains, 0);
  });

  for (const condition of ["peer", "unknown"]) {
    await using(async (h) => {
      const runtime = await h.runtime(),
        modelGate = h.gate();
      h.state.modelPlans.push(async () => {
        await modelGate.wait;
        return h.result("原隔离结果");
      });
      const root = h.bus.submit({ title: "原 " + condition + " 监督者", acceptance: "不触新权" });
      runtime.runWorkerHunt(root.id, workspaceRoot);
      await until(() => h.state.modelCalls === 1);
      const owner = h.state.taskOwner.capture(root.id);
      let peer, identity;
      if (condition === "peer") {
        const admissionGate = h.gate(),
          ensure = h.state.Subtasks.prototype.ensureThresholds;
        let awaitingAdmission = false;
        h.state.Subtasks.prototype.ensureThresholds = async function () {
          awaitingAdmission = true;
          await admissionGate.wait;
          return ensure.call(this);
        };
        const oldAdmission = outcome(
          h.own(
            runtime.spawnSubtask({
              task: "换代前已经评估的原子",
              ...metaFor(root.id, "old.txt", owner.controller.signal),
              turns: 1,
            }),
          ),
        );
        await until(() => awaitingAdmission);
        const dependencies = plain(h.bus.taskGet(root.id).task.dependencies);
        assert.equal(dependencies.length, 1);
        const pendingChildId = dependencies[0];
        assert.equal(h.bus.taskGet(pendingChildId).task.status, "pending");
        assert.equal(h.state.taskOwner.capture(pendingChildId), undefined);
        const hostAgentId = "finite-host-dependency";
        const hostLease = h.bus.claim(pendingChildId, hostAgentId);
        h.accept(pendingChildId, "有限宿主回执，仅验证旧闭包跨代隔离，不代表生产验收器或工件验证");
        h.bus.complete(pendingChildId, hostAgentId, hostLease.generation);
        assert.equal(h.bus.taskGet(pendingChildId).task.status, "completed");
        h.bus.release(root.id, owner.identity.agentId, owner.identity.generation);
        peer = h.bus.claim(root.id, "unrelated-new-owner");
        const beforeAdmission = { ...calls(h), constructs: h.state.workerConstructs };
        admissionGate.release();
        const rejected = await oldAdmission;
        assert.equal(rejected.ok, false);
        assert.deepEqual({ ...calls(h), constructs: h.state.workerConstructs }, beforeAdmission);
        assert.equal(h.bus.taskGet(root.id).lease.agentId, "unrelated-new-owner");
      } else {
        identity = {
          actionId: "original-held-action",
          ...plain(owner.identity),
          fingerprint: "f".repeat(64),
        };
        h.bus.beginAction(
          root.id,
          { ...identity, kind: "file", resources: [{ kind: "global" }] },
          { kind: "policy" },
        );
        h.bus.settleAction(root.id, { ...identity, outcome: "unknown", message: "原动作尚未确认" });
      }
      await runtime.cancelHunt(root.id, "仅原物理请求");
      const before = { ...calls(h), cancels: h.state.cancels, failures: h.state.failures };
      modelGate.release();
      await until(() => owner.returned);
      if (condition === "unknown") {
        assert.equal(h.state.taskOwner.capture(root.id), owner);
        assert.equal(h.bus.executionSnapshot(root.id).execution.receipt.outcome, "unknown");
        h.bus.settleAction(root.id, { ...identity, outcome: "notDispatched" }); // Confirm only the original receipt, no producer.
        assert.deepEqual(plain(h.state.taskOwner.settleResources()), []);
      }
      await until(() => h.state.taskOwner.capture(root.id) === undefined);
      await owner.done;
      await until(() => !runtime.hasActiveWork());
      if (condition === "peer") {
        const actual = h.bus.taskGet(root.id);
        assert.equal(actual.lease.agentId, "unrelated-new-owner");
        assert.equal(actual.lease.generation, peer.generation);
      }
      assert.deepEqual(
        { ...calls(h), cancels: h.state.cancels, failures: h.state.failures },
        before,
      );
      runtime.stop(); // Explicit body action; finally does not start stop or any other business.
      const stopped = await outcome(
        runtime.spawnSubtask({
          task: "停止后不派新子",
          ...metaFor(root.id, "never.txt"),
          turns: 1,
        }),
      );
      assert.equal(stopped.ok, false);
      assert.match(String(stopped.error), /stopped/u);
      assert.deepEqual(
        { ...calls(h), cancels: h.state.cancels, failures: h.state.failures },
        before,
      );
      assert.equal(h.state.postTools + h.state.prepareCalls + h.state.mergeCalls, 0);
      assert.equal(antibodyCalls(h), 0);
    });
  }
});
