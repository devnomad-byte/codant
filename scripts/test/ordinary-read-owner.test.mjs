// DDD20 S1 only: two finite NEW groups; author/root same-SHA FULL gates before FIRST.
// Actual Worker/Scout/ToolReadOwner, SessionManager and API ScoutRuntime consumers.
// Fixed model/pattern/policy/catalog/service ports; owned Map FS and fileless SQLite.
// No native filesystem business, network, process, sandbox, worktree or tool execution.
// Physical task terminal/registry convergence and default executor wiring remain S2.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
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
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "ant/tools": "4929bc61ee90cb85faa03c35163fc2736f7707e162e1112ef58fdc9b37f96d30",
  "ant/tool-read": "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "ant/tool-step": "a9df29147d1b181a70ce3a74af6a8d9db3d5e56e5c93a2cae4b26a8e8b4d0edd",
  "ant/history-manager": "fac8de5bc144ecc54e1c79b774c6c6d309eea8c9defe10577df33d95365c2201",
  "ant/session-history-persistence":
    "5ffa3d735a5906ce64e22d9255c888b08d3bb2a6604ff2a69f60536d375136ae",
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "d0a36e7e573d20767018fdd4496ab21ffa06116d5ed837c4d95ed39cab2ccefc",
  "ant/session-turn-supervisor": "1f50789e1822af573b0caf0dacec74596db7e452f308175f4773cf6c114ef7a7",
  "ant/session-operations": "a8fe353ad251a895d0e8cd47ddf8e6c04d7df7f8c2cc05071df0f3e341add03a",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
  "ant/session-history-access": "1208debb1a25348237e1fcad8bd6b50c49a5c9ff778c8b40e5570fc03315496e",
  "ant/session-compaction": "c3f881bb3e41ad9bb072d9753154e0d78201ca2939c0f68a2b264db76f7868fe",
  "ant/compact-session": "b08cb0fff19bb640c646478ecbe13aa8445adce63d8d062e0ee487820a97a60b",
  "ant/compact-enhanced": "f27e28984783000db428abe65eb22d3b89e801c0f1814ec6a61d56d5268c277b",
  "ant/model-view": "0e5562baa6e8ce36371aec2a4628e8baa3a97bad292c5abc78383be9929c4884",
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
  "api/scout": "9329eea626dc935d4e92c74877beb6bdbcae45f96c56c0101e334a9d4c375344",
  "api/scout-task-owner": "a5b70ee50539c6768ead46f8b347505264fc2605b58db34ac3a2ddd7799c6ae2",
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
const dir = path.resolve("/.codant-virtual-ddd20-read-owner");
const workspaceRoot = path.resolve("/.codant-virtual-ddd20-read-workspace");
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
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD20 S1 owned memory fixture");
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
          state.events.push({ op: "read", which, name, position: start, length, count });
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
          state.events.push({ op: "close", which });
          await state.onIO?.({ op: "close", which, name });
          const rule = hit(which, "close");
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
      return state.now++;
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
  const registry = {
    register(kind) {
      assert.equal(kind, "worker");
      assert.ok(state.registry.size < 2 && state.workerConstructs < 2);
      const handle = {
        id: "owned-worker-" + ++state.workerConstructs,
        abortController: new AbortController(),
      };
      state.registry.set(handle.id, handle);
      return handle;
    },
    get(id) {
      assert.match(id, /^owned-worker-[12]$/);
      return state.registry.get(id);
    },
    resetAbort(id) {
      const handle = registry.get(id);
      assert.ok(handle);
      handle.abortController = new AbortController();
    },
    setStatus(id, status) {
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-status", status });
    },
    setDetail(id, detail) {
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-detail", detail });
    },
    unregister(id, reason) {
      assert.match(id, /^owned-worker-[12]$/);
      state.registry.delete(id);
      state.events.push({ op: "registry-release", reason });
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
      setTimeout: outside,
      clearTimeout: outside,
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
      new URL("ant/session-history-reader.ts", core).href,
      {
        SessionHistoryReader: class {
          constructor() {
            outside();
          }
          static open = outside;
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
  replace("ant/delegate", { delegateToolSpecs: outside, executeDelegateTool: outside });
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
    { now: () => 1000 },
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
  async function runtime() {
    const scopeModule = module(new URL("ant/write-scope.ts", core).href);
    if (scopeModule.status === "unlinked") await scopeModule.link(link);
    await scopeModule.evaluate();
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
        assert.ok(state.runtimeWorkers.length < 2);
        state.runtimeWorkers.push(this);
      }
      runTask(...args) {
        state.runningTasks++;
        return own(
          super.runTask(...args).finally(() => {
            state.runningTasks--;
          }),
        );
      }
    }
    install("@codant/core/ant", {
      SessionManager: managerModule.namespace.SessionManager,
      WorkerAnt: ObservedWorker,
      ToolReadOwner,
      WriteScopeRegistry: scopeModule.namespace.WriteScopeRegistry,
      DEFAULT_SCHEDULER_CONFIG: Object.freeze({ enabled: false }),
      mergeBack: outside,
      prepareWorktree: outside,
    });
    install("@codant/core/hooks", { hookEngine: outside });
    install("@codant/core/bus", {
      BusStorageError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
    });
    install("@codant/core/model", { ConfigError });
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("scout-approvals", {
      ScoutApprovals: class {
        permissionMode = "auto";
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
          return current();
        }
        async recordAntibodyTask() {
          return false;
        }
        stop() {}
        async drain() {
          state.runtimeDrains++;
        }
      },
    });
    service("scout-subtasks", {
      ScoutSubtasks: class {
        reservedFiles = new Map();
        meta = new Map();
        ants = new Map();
        async completionGate() {
          return false;
        } // Terminal/review behavior remains S2, not this fixture.
        drainPending() {
          state.runtimeDone++;
        }
        stop() {}
      },
    });
    service("scout-review", {
      ScoutReview: class {
        review = outside;
        stop() {}
      },
    });
    service("scout-cancellation", {
      ScoutCancellation: class {
        cancel = outside;
      },
    });
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    return new runtimeModule.namespace.ScoutRuntime({
      bus,
      modelClient,
      hooks,
      schedulerConfig: { enabled: false },
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
    });
  }
  return {
    manager,
    entry,
    session,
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
      for (const item of manager.list()) {
        const current = manager.get(item.id);
        current?.turnController?.abort(new Error("Owned fixture release"));
        current?.execution?.close();
      }
      for (const value of [...gates]) value.release();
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
const call = (name, args) => ({ callId: "only-owned-read", name, arguments: JSON.stringify(args) });
function failedGrepFacts(h) {
  const history = h.state.messageHistories.at(-1);
  const tool = history.filter((message) => message.role === "tool" && message.name === "grep");
  assert.equal(tool.length, 1);
  assert.match(tool[0].content, /a\.txt:1:needle/);
  assert.match(tool[0].content, /文件读取未确认，未完成扫描/);
  const completed = h.state.sessionEvents.filter(
    (event) => event.type === "tool/completed" && event.tool === "grep",
  );
  assert.equal(completed.length, 1);
  assert.equal(completed[0].isError, true);
  assert.equal(completed[0].result, tool[0].content);
}

test("DDD20 S1: actual Worker and Scout ordinary consumers preserve read facts before post or guards", async () => {
  await using(
    async (h) => {
      h.project("a.txt", "needle 有限 A");
      h.project("b.txt", "needle 有限 B");
      const owner = new h.ToolReadOwner();
      const observer = new h.BusStorageError(new Error("Owned completion observer failure"));
      const first = h.worker({
        id: "same-visible-id",
        readResources: owner,
        onToolActivity: (message) => {
          if (message === "grep 完成") throw observer;
        },
      });
      const controller = new AbortController();
      const cancel = new h.ConfigError("Owned caller cancellation during original close");
      const read = h.fault("project:b.txt", "read");
      const close = h.fault("project:b.txt", "close");
      h.state.onIO = (event) => {
        if (event.op === "close" && event.which === "project:b.txt") {
          controller.abort(cancel);
          assert.throws(
            () => h.state.currentLease.assertCurrent(),
            (error) => error === cancel,
          );
        }
      };
      h.streamTool("grep", { pattern: "needle" });
      const failed = await outcome(h.run(first, controller.signal));
      assert.equal(failed.ok, false);
      assert.ok(failed.error instanceof h.BusStorageError);
      assert.ok(contains(failed.error, read) && contains(failed.error, close));
      assert.ok(contains(failed.error, observer));
      assert.ok(failed.error.cause.cause instanceof h.ToolReadFailure);
      assert.match(failed.error.cause.cause.output, /a\.txt:1:needle/);
      assert.equal(h.state.currentLease.failure, cancel);
      assert.equal(owner.hasActiveWork, true);
      assert.equal(h.state.preTools, 1);
      assert.equal(h.state.postTools, 0);
      assert.equal(h.state.streamCalls, 1);
      assert.equal(
        h.state.sessionEvents.some((event) => event.type === "turn/interrupted"),
        false,
      );
      failedGrepFacts(h);
      const counts = [h.state.binds, h.state.projectReads, h.state.streamCalls];
      const blocked = await outcome(first.runMessage({}));
      assert.ok(blocked.error instanceof h.ToolReadFailure);
      assert.equal(blocked.error.output, undefined); // Admission barrier has no fresh result.
      assert.ok(contains(blocked.error, read));
      assert.deepEqual([h.state.binds, h.state.projectReads, h.state.streamCalls], counts);

      // Same public ID/shared host owner still isolate actual consumer objects.
      h.state.onIO = undefined;
      const other = h.worker({ id: first.id, readResources: owner });
      h.streamText();
      assert.equal((await h.run(other)).reply, "有限内存普通回答");
      assert.equal(h.state.postTools, 0);
      assert.doesNotThrow(() => owner.assertSettled(other));

      // Actual string wrapper, hooks disabled; successful close does not turn unknown read into success.
      const cleanOwner = new h.ToolReadOwner();
      const stringActor = h.worker({ id: first.id, readResources: cleanOwner });
      const active = h.active(stringActor);
      const readOnly = h.fault("project:b.txt", "read");
      const stringError = await outcome(
        h.toolsFor(stringActor).executeWithHooks("grep", JSON.stringify({ pattern: "needle" }), {
          taskId: active.taskId,
          generation: active.generation,
          mode: "auto",
          sessionId: h.session.id,
          engine: h.disabledHooks(),
        }),
      );
      active.execution.close();
      h.state.leases.delete(active.execution);
      assert.ok(stringError.error instanceof h.ToolReadFailure);
      assert.equal(stringError.error.cause, readOnly);
      assert.equal(stringError.error.confirmClose, undefined);
      assert.equal(cleanOwner.hasActiveWork, false);
      assert.equal(h.state.postTools, 0);
    },
    { hooksEnabled: true },
  );

  await using(async (h) => {
    h.project("a.txt", "needle 有限 A");
    h.project("b.txt", "needle 有限 B");
    const owner = new h.ToolReadOwner();
    const scout = h.scout({ readResources: owner });
    const read = h.fault("project:b.txt", "read");
    const close = h.fault("project:b.txt", "close");
    h.streamTool("grep", { pattern: "needle" });
    const failed = await outcome(h.run(scout));
    assert.ok(failed.error instanceof h.ToolReadFailure);
    assert.ok(contains(failed.error, read) && contains(failed.error, close));
    assert.equal(h.state.streamCalls, 1);
    assert.equal(owner.hasActiveWork, true);
    assert.equal(h.state.postTools, 0);
    failedGrepFacts(h);

    const other = h.scout({ readResources: owner, id: scout.id });
    const active = h.active(other);
    const unknown = h.fault("project:a.txt", "open");
    const noClose = await outcome(
      other.applyTool(active.taskId, active.generation, call("read_file", { path: "a.txt" })),
    );
    assert.ok(noClose.error instanceof h.ToolReadFailure);
    assert.equal(noClose.error.cause, unknown);
    assert.equal(noClose.error.confirmClose, undefined);
    assert.doesNotThrow(() => owner.assertSettled(other));
    h.fault("project:b.txt", "open", {
      error: Object.assign(new Error("Owned pre-open unreadable"), { code: "EACCES" }),
    });
    const grep = await other.applyTool(
      active.taskId,
      active.generation,
      call("grep", { pattern: "needle" }),
    );
    assert.match(grep, /存在缺失或不可读文件，未完成扫描/);
    assert.match(grep, /a\.txt:1:needle/);
    h.state.walkUnavailable = Object.assign(new Error("Owned unavailable child directory"), {
      code: "EACCES",
    });
    const incomplete = await other.applyTool(
      active.taskId,
      active.generation,
      call("grep", { pattern: "needle" }),
    );
    assert.match(incomplete, /未完成扫描/);
    assert.match(incomplete, /a\.txt:1:needle/);
    const walkEIO = Object.assign(new Error("Owned child directory EIO"), { code: "EIO" });
    h.state.walkUnavailable = walkEIO;
    const interruptedWalk = await outcome(
      other.applyTool(active.taskId, active.generation, call("grep", { pattern: "needle" })),
    );
    assert.ok(interruptedWalk.error instanceof h.ToolReadFailure);
    assert.equal(interruptedWalk.error.cause, walkEIO);
    assert.match(interruptedWalk.error.output, /a\.txt:1:needle/);
    assert.equal(h.state.streamCalls, 1);
    active.execution.close();
    h.state.leases.delete(active.execution);
  });
});

test("DDD20 S1: actual SessionManager and ScoutRuntime retain and drain ordinary original close owners", async () => {
  await using(async (h) => {
    h.project("a.txt", "needle owned");
    const read = h.fault("project:a.txt", "read");
    const close = h.fault("project:a.txt", "close", { remaining: 2 });
    h.streamTool("read_file", { path: "a.txt" });
    const failed = await outcome(h.send("当前普通读取失败"));
    assert.ok(contains(failed.error, read) && contains(failed.error, close));
    const owner = h.entry.scout.readResources;
    assert.equal(owner.hasActiveWork, true);
    assert.equal(h.manager.hasActiveWork, true);
    const before = [h.state.projectReads, h.state.streamCalls, h.state.modelCalls];
    const blocked = await outcome(h.send("原关闭未确认，不再模型"));
    assert.ok(contains(blocked.error, read));
    const compact = await outcome(h.compact());
    assert.ok(contains(compact.error, read));
    assert.deepEqual([h.state.projectReads, h.state.streamCalls, h.state.modelCalls], before);
    assert.equal(
      [...h.state.files.keys()].some((name) => path.dirname(name) === viewsDir),
      false,
    );
    const second = await h.second();
    assert.equal(second.entry.scout.readResources, owner);
    h.streamText();
    assert.equal(
      await h.own(h.manager.send(second.session.id, "独立对象可继续")),
      "有限内存普通回答",
    );

    const unchanged = [h.state.projectReads, h.state.streamCalls, h.state.modelCalls];
    const firstDrain = h.manager.drain();
    assert.equal(h.manager.drain(), firstDrain);
    const again = await outcome(h.own(firstDrain));
    assert.equal(again.ok, false);
    assert.ok(contains(again.error, read) && contains(again.error, close));
    assert.equal(owner.hasActiveWork, true);
    assert.equal(h.manager.hasActiveWork, true);
    await h.own(h.manager.drain());
    assert.equal(owner.hasActiveWork, false);
    assert.equal(h.manager.hasActiveWork, false);
    assert.equal(
      h.state.events.filter((event) => event.op === "close" && event.which === "project:a.txt")
        .length,
      3,
    );
    assert.deepEqual([h.state.projectReads, h.state.streamCalls, h.state.modelCalls], unchanged);
  });

  await using(async (h) => {
    h.project("a.txt", "needle A");
    h.project("b.txt", "needle B");
    const runtime = await h.runtime();
    const readA = h.fault("project:a.txt", "read");
    const closeA = h.fault("project:a.txt", "close", { remaining: 2 });
    const readB = h.fault("project:b.txt", "read");
    const closeB = h.fault("project:b.txt", "close");
    h.completeTool("read_file", { path: "a.txt" });
    const first = h.bus.submit({ title: "有限 A 读取", acceptance: "只读" });
    runtime.runHunt(first.id, workspaceRoot);
    await until(() => h.state.runtimeDone === 1);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(runtime.hasActiveWork(), true);
    const firstWorker = h.state.runtimeWorkers[0];
    const owner = firstWorker.readResources;
    assert.equal(owner.hasActiveWork, true);
    assert.notEqual(owner, h.entry.scout.readResources);

    const gate = h.gate();
    let waiting = false;
    h.state.onIO = async (event) => {
      if (
        event.which === "project:a.txt" &&
        event.op === "close" &&
        h.state.events.filter((item) => item.which === event.which && item.op === "close")
          .length === 2
      ) {
        waiting = true;
        await gate.wait;
      }
    };
    const draining = outcome(h.own(runtime.drain()));
    await until(() => waiting);
    const shared = owner.drain();
    assert.equal(owner.drain(), shared);
    h.completeTool("read_file", { path: "b.txt" });
    const second = h.bus.submit({ title: "有限 B 读取", acceptance: "只读" });
    runtime.runWorkerHunt(second.id, workspaceRoot);
    await until(() => h.state.runtimeDone === 2);
    const secondWorker = h.state.runtimeWorkers[1];
    assert.equal(secondWorker.readResources, owner);
    assert.equal(h.state.modelCalls, 2);
    assert.equal(h.state.postTools, 0);
    assert.throws(
      () => owner.assertSettled(secondWorker),
      (error) => contains(error, readB) && contains(error, closeB),
    );
    gate.release();
    const failed = await draining;
    assert.equal(failed.ok, false);
    assert.ok(contains(failed.error, readA) && contains(failed.error, closeA));
    assert.equal(owner.hasActiveWork, true);
    assert.doesNotThrow(() => owner.assertSettled(secondWorker));
    assert.throws(
      () => owner.assertSettled(firstWorker),
      (error) => contains(error, readA),
    );
    assert.equal(h.state.handles.size, 1); // Original A retained; live-iteration B was confirmed once.
    const noReplay = [h.state.projectReads, h.state.modelCalls];
    h.state.onIO = undefined;
    await h.own(runtime.drain());
    assert.equal(runtime.hasActiveWork(), false);
    assert.equal(owner.hasActiveWork, false);
    assert.deepEqual([h.state.projectReads, h.state.modelCalls], noReplay);
    assert.equal(
      h.state.events.filter((event) => event.op === "close" && event.which === "project:a.txt")
        .length,
      3,
    );
    assert.equal(
      h.state.events.filter((event) => event.op === "close" && event.which === "project:b.txt")
        .length,
      2,
    );
    assert.equal(h.state.handles.size, 0);
    // No assertion claims root error/terminal/registry convergence; those defects remain S2.
  });
});
