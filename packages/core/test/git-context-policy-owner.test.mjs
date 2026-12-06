// DDD28 S3: three finite groups; ROOT must review the closure before its single FIRST run.
// Pinned real Worker/two loops/collector/owner/context/policy. Product IO is owned memory only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const sourceRoot = new URL("../src/", import.meta.url);
const pins = {
  "context/git-context.ts": "dc6b79aeb83772e38f5a652d2780185869fefdb816ac6a319feca76498a663ae",
  "ant/git-info.ts": "6992de0ec62c2588c4a242f829ebc195f66a6f769a47809bfc9f31890fc749f5",
  "ant/worker.ts": "a6a07109cd7dc11fcc40112b26ab70bff384860bd7a5c4e81c7707b7e08a5821",
  "ant/worker-message.ts": "8d517e5be05790842c635f66f5a2261e3404a2071d3194c79aea0aacc26e42eb",
  "ant/worker-task.ts": "3501a8217d33ad2fd58b213f2a2788e3c02dbcb7ab90bfa08fc0606a96f83c32",
  "context/request-view.ts": "5de3488896301a11cf481b3331b9001fd59da687d5a118fffb619d67ea749da7",
  "sandbox/git-command.ts": "b81367cfbaec037213f0df31d5081a234957083c796636d446ac3dfbad75854a",
  "sandbox/dangerous.ts": "1aa198ff1cc3bf8acfe8097059f90c2251d6aa59d8d09b3777a1442e853162fa",
  "sandbox/policy-manager.ts": "8b9c2b90bae2ea2fef1320f7f65824d0eb61dd507ad582ff25e2ffaafc79eb98",
  "ant/git-read.ts": "5b333b61d4a9398e738517b645bce808483c67ce9016a1f1b8f8eef853525483",
  "ant/git-parsers.ts": "92c8d0ee07f194a1b9d71183ca42338ad289270111b1043c6bd130e4b5dd45a3",
  "ant/git-scope.ts": "ce3c811dcfabb102067917af4d4f9e9843e8e936e3deb457bb22ab73b3f9bc4d",
  "ant/git-tools.ts": "93cd2e20c38350f1c011f984213a31f9df258e6a11276062c58c076c9ce9cd91",
  "ant/worker-read-only.ts": "82dfd3d53291d9928205de57d7855889a41f1ce6ca40968fb4912b126eb7ef00",
  "ant/worker-tool-execution.ts":
    "4ba352707c5d67389794912e186f4fd6916b6fabbd1fcdb7bbdd649ecfff8397",
  "ant/tool-read.ts": "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "ant/tool-step.ts": "fa362f0a9939638a6e685ff084b9e81341a7be450dabe191c2dc7f16f9515f13",
  "ant/read-boundary.ts": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "platform.ts": "56eb37eba908b376a3d27e83f90a26d22d211485e791c49f3d40c8f6728103b3",
  "ant/scout.ts": "55859a73540ecd53d84d3f3a2be32307490283332abe1b3d51843e052b3f92eb",
  "ant/events.ts": "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  "ant/worker-write-authority.ts":
    "53b325ea7d5412324c93f12746bc05bf8d5696b394060140b5dacd9ad50461b1",
  "ant/model-step.ts": "ae943bb4695adcf0974b49df6425c5064a044ba7deee9f646c72074dcfa1315c",
  "ant/context-budget.ts": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "ant/interrupt.ts": "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "ant/safe-command.ts": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/caste.ts": "bf80ad37caa6a218c4541e8f185c22eeb0f2a3aa4b2ad47d669c75f000b88737",
  "ant/worker-role.ts": "ba871bc8d43935abb5ae14e86750e2554214a293644c6db5d7d41715d17dd4c0",
  "ant/permission.ts": "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "model/types.ts": "e64076ee26966fe7b3d76ae52b04e441c4d20130370844412f4356fa2a3cfc6d",
  "context/estimate.ts": "02891dc41724b42c6ae8f9be82819859fc7cafd658a143a03b2f8b1bc5346113",
  "context/history-view.ts": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/ant-mail-context.ts": "6d8b7577cfa829d08b2235aa1fee80e1a5c25e31e49c83172816cab7b2b0dcde",
  "context/skill-context.ts": "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "context/skill-package-context.ts":
    "00c3a4f482ccda8a2a8cb76e1c10d8725158af91baf9e3a95fb4d9705dbcb22b",
  "context/write-domain-context.ts":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
  "sandbox/execpolicy.ts": "9090748375e7e21a5f38c6a211539ce07aa8eb45fcd026903c99cf887074da88",
  "sandbox/parse-command.ts": "3c9f6345cdbc5a134b02e9e0ad94461cfb2cb878b8688706135567cc33fe5fd3",
  "ant/worker-execution-root.ts":
    "510ddada3d04eff7750ef0571f7212321a326ec006eda4352bf5ec484d64ad1a",
  "ant/worker-desktop.ts": "eef7eae38d8de3399f9f0c924b0dd098eaac7073c0327409be1352b356102735",
  "ant/worker-tool-invocation.ts":
    "1ec2c35ab39b0445e6d13b5a03d7413cf9cc7c84e21f74166d5a64955406b506",
  "ant/git-url.ts": "e547185f5b49eb2920ed214e65f91595f265435b4c4bf03db710b06238177992",
  "ant/git-read-operation.ts": "2095bc2a8d64747e80a0492568db5c26095f831747e7b1be46f24c761c702d40",
  "ant/git-read-error.ts": "1358870cf268fb6155c0e9e8ba904ce20759ecb14d2473e763e1c224da52e91b",
  "ant/git-sandbox-read.ts": "a41899f710c652b91ca4199e5a5e76699cd4cbb4c7a33b381cfc75bafbd0054f",
  "ant/workspace-diff-git-budget.ts":
    "838329c301e214bd72301c1ad328949354b509d4d5a514be88bdd2900e31ce90",
  "sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
  "sandbox/windows-native-failure.ts":
    "ac4e6da6a8315eb6c63af5f53102c0338962e0ea92758f9f20adb2e127ef2822",
  "ant/worker-lifecycle-hooks.ts":
    "25c2132fe75cd8bf17d38aec3196e9f2bacb478ced8056bb0e23ab16680ddffa",
  "ant/worker-turn-hooks.ts": "80e931bac3d9187c648448051401312a98c73916ba5c0f2fda57aedb94375f77",
  "ant/worker-hook-execution.ts":
    "4bf02666d50962c31d8ebcf97151e46a3aa71a37070851fe065f9556a2138c45",
  "ant/worker-hook-payload.ts": "150649165907d5c867fca921db2860f39b51f0f528dd257715d1e59334182ebe",
  "ant/worker-tool-observations.ts":
    "f1e46d697645fc860e9842c8d9e36e5b6fb1722d34f12c50d65c34b316684bdb",
  "ant/task-context.ts": "16494fe7e21f5c8699c97576e072da31f803f02c9d526d234c2bd43801d24db4",
  "ant/plan-audit.ts": "3e3f82a06be99c6ffaaa1f3abd722cb2509e91c94f316e8369148245f8f10e69",
  "ant/plan-updates.ts": "52e66aaacd1d17f2d0295873b0049f7859250e99b29d427c986fa5a6476f8c96",
  "context/plan-fact-schema.ts": "e703a2c708c6154cd4c519201bf4cb3b8aab15a7b3e66b13000b750402d6b87b",
  "context/plan-confirmation.ts":
    "ca302d837de961953f940854854c4410c3ede6b63321acd4021d39300b1ca5fc",
  "context/task-context-schema.ts":
    "9196d8524ff9b5bd51c2a9119b271a334d943c8e01bd1f5c966897e04e5de33f",
  "context/user-file-view.ts": "0db62619a3b289dd10ca8b0f2045e9f39a66cb74cd35bd35d0a66d010349288f",
  "context/user-file-projection.ts":
    "4a81ec11bc2cf35a3a8cf4a10e6e3936e3c5ee4ab0b4d0e21773b8a56f5e15ed",
  "context/user-file-status.ts": "65137ea8604cd7c7103188e95a14215ad539c4138bb4f1b424e2033989065f06",
  "context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "context/user-file-history.ts":
    "bf991525510a9333cc5444885750095822008cae4ff44dc3fd00467a666fd3e7",
  "ant/session-user-files-consumer.ts":
    "7648e24c101eb4061d03862f94e888de420e77d3f52b8bc5cb5507b4a83bc0ce",
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const forbiddenClass = (label) =>
  function () {
    deny(label);
  };
const projectRequire = createRequire(import.meta.url);
// Installed Zod 4.6.5 is real. These 96 files form its audited, relative-only static closure.
const zodNames =
  "index.cjs package.json v4/classic/checks.cjs v4/classic/coerce.cjs v4/classic/compat.cjs v4/classic/deep-partial.cjs v4/classic/errors.cjs v4/classic/external.cjs v4/classic/from-json-schema.cjs v4/classic/in-out.cjs v4/classic/iso.cjs v4/classic/parse.cjs v4/classic/schemas.cjs v4/core/api.cjs v4/core/checks.cjs v4/core/compile.cjs v4/core/core.cjs v4/core/doc.cjs v4/core/errors.cjs v4/core/index.cjs v4/core/json-schema-generator.cjs v4/core/json-schema-processors.cjs v4/core/json-schema.cjs v4/core/memoizer.cjs v4/core/parse.cjs v4/core/regexes.cjs v4/core/registries.cjs v4/core/schemas.cjs v4/core/to-json-schema.cjs v4/core/util.cjs v4/core/versions.cjs v4/core/visit.cjs v4/locales/ar.cjs v4/locales/az.cjs v4/locales/be.cjs v4/locales/bg.cjs v4/locales/bn.cjs v4/locales/ca.cjs v4/locales/ckb.cjs v4/locales/cs.cjs v4/locales/da.cjs v4/locales/de.cjs v4/locales/el.cjs v4/locales/en.cjs v4/locales/eo.cjs v4/locales/es.cjs v4/locales/fa.cjs v4/locales/fi.cjs v4/locales/fr-CA.cjs v4/locales/fr.cjs v4/locales/gu.cjs v4/locales/he.cjs v4/locales/hi.cjs v4/locales/hr.cjs v4/locales/hu.cjs v4/locales/hy.cjs v4/locales/id.cjs v4/locales/index.cjs v4/locales/is.cjs v4/locales/it.cjs v4/locales/ja.cjs v4/locales/ka.cjs v4/locales/kh.cjs v4/locales/km.cjs v4/locales/kn.cjs v4/locales/ko.cjs v4/locales/lt.cjs v4/locales/mk.cjs v4/locales/ms.cjs v4/locales/ne.cjs v4/locales/nl.cjs v4/locales/nn.cjs v4/locales/no.cjs v4/locales/ota.cjs v4/locales/pl.cjs v4/locales/ps.cjs v4/locales/pt-BR.cjs v4/locales/pt.cjs v4/locales/ro.cjs v4/locales/ru.cjs v4/locales/sk.cjs v4/locales/sl.cjs v4/locales/sv.cjs v4/locales/ta.cjs v4/locales/tg.cjs v4/locales/th.cjs v4/locales/tk.cjs v4/locales/tr.cjs v4/locales/ua.cjs v4/locales/uk.cjs v4/locales/ur.cjs v4/locales/uz.cjs v4/locales/vi.cjs v4/locales/yo.cjs v4/locales/zh-CN.cjs v4/locales/zh-TW.cjs".split(
    " ",
  );
const zodEntry = projectRequire.resolve("zod"),
  zodRoot = new URL("./", pathToFileURL(zodEntry));
assert.equal(zodNames.length, 96);
const zodPins = zodNames.map((name) => {
  const bytes = readFileSync(new URL(name, zodRoot));
  assert.ok(bytes.length <= 256 * 1024);
  if (name === "package.json") assert.equal(JSON.parse(bytes.toString()).version, "4.6.5");
  return name + ":" + digest(bytes);
});
assert.equal(
  digest(zodPins.join("\\n")),
  "8dd861f9f0f64aa8f89941c513d43e7f07deba6d236f7bf63858555ba6043abb",
);
const { z } = projectRequire(zodEntry);
const compilerPath = projectRequire.resolve("typescript"),
  compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length <= 10 * 1024 * 1024);
assert.equal(
  digest(compilerBytes),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");
const originals = new Map(),
  code = new Map();
try {
  for (const name of [
    "writeFile",
    "deleteFile",
    "createDirectory",
    "setModifiedTime",
    "watchFile",
    "watchDirectory",
    "exit",
    "readFile",
    "readDirectory",
    "getDirectories",
    "fileExists",
    "directoryExists",
    "realpath",
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
    if (!descriptor) continue;
    originals.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      configurable: true,
      writable: true,
      value: denied("compiler sys." + name),
    });
  }
  for (const [name, pin] of Object.entries(pins)) {
    const url = new URL(name, sourceRoot),
      bytes = readFileSync(url);
    assert.ok(bytes.length > 0 && bytes.length <= 64 * 1024);
    assert.equal(digest(bytes), pin, name + " changed");
    const result = ts.transpileModule(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      fileName: url.pathname,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    assert.equal(
      result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
      0,
    );
    code.set(url.href, result.outputText);
  }
} finally {
  for (const [name, descriptor] of originals) Object.defineProperty(ts.sys, name, descriptor);
}
const flush = async () => {
  for (let i = 0; i < 512; i++) await Promise.resolve();
};
let active;
const retained = new Set();
function observe(promise) {
  const state = { promise, phase: "pending", value: undefined, error: undefined };
  active?.records.push(state);
  state.observer = promise.then(
    (value) => {
      state.phase = "resolved";
      state.value = value;
    },
    (error) => {
      state.phase = "rejected";
      state.error = error;
    },
  );
  return state;
}
async function settled(state, phase) {
  await flush();
  assert.equal(state.phase, phase, "bounded microtasks did not settle");
  return phase === "resolved" ? state.value : state.error;
}
const root = "/fixture/workspace",
  realRoot = "/fixture/repository/pkg",
  repository = "/fixture/repository";
function causes(error) {
  const queue = [error],
    seen = new Set();
  for (let index = 0; index < queue.length && seen.size < 64; index++) {
    const value = queue[index];
    if (seen.has(value)) continue;
    seen.add(value);
    if (value && typeof value === "object") {
      if (value.cause !== undefined) queue.push(value.cause);
      if (Array.isArray(value.errors)) queue.push(...value.errors);
    }
  }
  return [...seen];
}
const missing = () => Object.assign(new Error("owned missing node"), { code: "ENOENT" });
const snapshotScripts = (status, remote) => [
  { kind: "status", out: status },
  { kind: "root", out: repository + "\n" },
  { kind: "prefix", out: "pkg/\n" },
  { kind: "remote", out: remote + "\n" },
];
const statusScripts = (status) => [
  { kind: "root", out: repository + "\n" },
  { kind: "prefix", out: "pkg/\n" },
  { kind: "status", out: status },
];
async function fixture(scripts = [], options = {}) {
  assert.equal(retained.size, 0, "previous original graph is retained");
  assert.ok(scripts.length <= 32);
  const state = {
    now: 0,
    nextTimer: 0,
    nextScript: 0,
    finalizing: false,
    trace: [],
    children: [],
    timers: new Map(),
    requests: [],
    audit: [],
    events: [],
    safe: 0,
    finishes: 0,
    guardError: undefined,
    ports: [],
    closeWaits: [],
    records: [],
    acknowledged: new Set(),
    complete: false,
    failed: false,
  };
  active = state;
  retained.add(state); // Retain setup failures too; only confirmed normal disposal removes this graph.
  const own = (promise) => {
    observe(promise);
    return promise;
  };
  const nodes = new Map([
    [root, { target: realRoot, directory: true }],
    [realRoot, { target: realRoot, directory: true }],
    [repository, { target: repository, directory: true }],
    ["/fixture/cwd", { target: "/fixture/cwd", directory: true }],
    ["/host/bin/git", { target: "/host/bin/git", directory: false }],
  ]);
  const trace = (item) => {
    assert.ok(state.trace.length < 4096);
    state.trace.push(item);
  };
  const canonical = (file) => {
    trace("realpath:" + file);
    const node = nodes.get(file);
    if (!node || node.broken) throw missing();
    options.onRealpath?.(file, nodes, state);
    return node.target;
  };
  const lstat = (file) => {
    trace("lstat:" + file);
    const node = nodes.get(file);
    if (!node) throw missing();
    return { isDirectory: () => node.directory, isFile: () => !node.directory };
  };
  const timer = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && state.timers.size < 32);
    const id = ++state.nextTimer;
    state.timers.set(id, { at: state.now + delay, callback });
    return id;
  };
  class OwnedDate extends Date {
    static now() {
      return state.now;
    }
  }
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      StringDecoder,
      AbortController,
      AbortSignal,
      AggregateError,
      URL,
      Date: OwnedDate,
      setTimeout: timer,
      clearTimeout: (id) => state.timers.delete(id),
      setInterval: denied("product interval"),
      fetch: denied("product network"),
      console: { log: denied("product console"), error: denied("product console") },
      process: Object.freeze({
        platform: "linux",
        env: Object.freeze({ PATH: "/host/bin" }),
        cwd: () => "/fixture/cwd",
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    id = (name) => new URL(name, sourceRoot).href;
  const synthetic = (name, exports) => {
    const identifier = name.startsWith("node:") || name === "zod" ? name : id(name);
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
  synthetic("zod", { z });
  synthetic("node:path", {
    delimiter: posix.delimiter,
    sep: posix.sep,
    dirname: posix.dirname,
    isAbsolute: posix.isAbsolute,
    join: posix.join,
    resolve: posix.resolve,
    relative: posix.relative,
    win32,
  });
  synthetic("node:fs", {
    constants: Object.freeze({ X_OK: 1 }),
    realpathSync: Object.assign(canonical, { native: canonical }),
    lstatSync: (file) => {
      assert.equal(file, "/host/bin/git");
      return lstat(file);
    },
    accessSync: (file, mode) => {
      assert.equal(file, "/host/bin/git");
      assert.equal(mode, 1);
    },
  });
  synthetic("node:fs/promises", {
    realpath: async (file) => canonical(file),
    lstat: async (file) => lstat(file),
    open: denied("ordinary file open"),
    stat: denied("ordinary file stat"),
    readFile: denied("policy read"),
    appendFile: denied("policy write"),
    mkdir: denied("product directory write"),
  });
  synthetic("node:crypto", { createHash, randomUUID: denied("compact UUID") });
  synthetic("node:os", { homedir: () => "/owned/home" });
  synthetic("node:string_decoder", { StringDecoder });
  const legacyExec = denied("legacy workspaceDiff execFile");
  synthetic("node:util", {
    promisify: (fn) => {
      assert.equal(fn, legacyExec);
      return denied("legacy execFile promisified");
    },
  });
  const spawn = (file, argv, spawnOptions) => {
    assert.equal(state.finalizing, false);
    assert.equal(file, "/host/bin/git");
    assert.equal(spawnOptions.cwd, root);
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.windowsHide, true);
    assert.deepEqual(Array.from(spawnOptions.stdio), ["ignore", "pipe", "pipe"]);
    assert.ok(state.children.length < 32);
    const args = Array.from(argv),
      index = args.findIndex((v) => ["status", "rev-parse", "remote"].includes(v));
    assert.ok(index > 0);
    for (const flag of ["--literal-pathspecs", "--no-lazy-fetch", "--no-optional-locks"])
      assert.ok(args.includes(flag));
    const tail = args.slice(index),
      kind =
        tail[0] === "rev-parse" ? (tail.includes("--show-toplevel") ? "root" : "prefix") : tail[0];
    const spec = scripts[state.nextScript++];
    assert.ok(spec, "unexpected production spawn");
    assert.equal(kind, spec.kind);
    if (kind === "status")
      assert.deepEqual(tail, [
        "status",
        "--porcelain=v1",
        "-z",
        "-b",
        "--untracked-files=all",
        "--",
        ".",
      ]);
    if (kind === "remote") assert.deepEqual(tail, ["remote", "get-url", "origin"]);
    trace("spawn:" + kind);
    const child = new EventEmitter();
    child.stdin = null;
    child.spec = spec;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    for (const stream of [child.stdout, child.stderr]) {
      stream.pause = () => stream;
      stream.resume = () => stream;
    }
    child.closed = new Set();
    child.stops = 0;
    child.kill = () => {
      child.stops++;
      trace("owned-stop");
      return true;
    };
    child.physicalClose = (which) => {
      if (child.closed.has(which)) return;
      child.closed.add(which);
      trace("close:" + kind + ":" + which);
      if (child.closed.size === 3) spec.onClose?.(state);
      if (which === "child") child.emit("close", spec.code ?? 0);
      else child[which].emit("close");
    };
    state.children.push(child);
    own(
      Promise.resolve().then(() => {
        for (const [stream, payload] of [
          ["stdout", spec.out],
          ["stderr", spec.err],
        ]) {
          if (payload === undefined) continue;
          const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
          assert.ok(bytes.length <= 4 * 1024 * 1024 + 1);
          child[stream].emit("data", bytes);
        }
        if (!spec.hold)
          for (const which of ["child", "stdout", "stderr"]) child.physicalClose(which);
      }),
    );
    return child;
  };
  synthetic("node:child_process", { execFile: legacyExec, spawn: denied("bare product spawn") });
  // S1 runner IO contracts; Repository/OS internals are not evaluated.
  class Scope {
    constructor(deps) {
      this.deps = deps;
      this.held = false;
      state.ports.push(this);
    }
    get hasActiveWork() {
      return this.held;
    }
    prepare() {
      this.deps.guard();
      this.held = true;
    }
    assertCurrent() {
      this.deps.guard();
      assert.equal(this.held, true);
    }
    bwrapArgs(argv, at) {
      this.assertCurrent();
      assert.equal(at, root);
      assert.equal(argv[0], "/host/bin/git");
      return [...argv];
    }
    close() {
      this.held = false;
    }
  }
  synthetic("sandbox/linux-read-scope.ts", {
    LinuxReadScope: Scope,
    isLinuxReadScopePlatform: () => true,
  });
  synthetic("sandbox/macos-read-scope.ts", {
    MacosReadScope: forbiddenClass("macOS scope"),
    isMacosReadScopePlatform: () => false,
  });
  synthetic("sandbox/windows-git-read-scope.ts", {
    WindowsGitReadScope: forbiddenClass("Windows scope"),
    isWindowsGitReadPlatform: () => false,
  });
  synthetic("ant/windows-git-read-execution.ts", {
    WindowsGitReadExecution: forbiddenClass("Windows preparation"),
  });
  for (const [name, exported] of [
    ["sandbox/windows-private-directory.ts", "WindowsPrivateDirectory"],
    ["sandbox/windows-checker-input.ts", "WindowsCheckerInputLease"],
  ])
    synthetic(name, { [exported]: forbiddenClass(exported) });
  synthetic("ant/git-read-frozen.ts", {
    GitReadFrozen: class {
      hasActiveWork = false;
      arguments() {
        deny("frozen arguments");
      }
      run() {
        deny("frozen dispatch");
      }
      finish() {
        return own(Promise.resolve());
      }
    },
  });
  synthetic("ant/git-read-repository.ts", {
    GitReadRepository: class {
      constructor(deps) {
        this.deps = deps;
        this.hasActiveWork = false;
        this.environment = { GIT_DIR: repository + "/.git" };
        this.readRoots = [realRoot];
        state.ports.push(this);
      }
      prepare() {
        return own(
          Promise.resolve().then(() => {
            this.deps.guard();
            this.hasActiveWork = true;
          }),
        );
      }
      check() {
        return own(Promise.resolve().then(() => this.deps.guard()));
      }
      close() {
        return own(
          Promise.resolve().then(() => {
            this.hasActiveWork = false;
          }),
        );
      }
    },
  });
  const jobs = [];
  const manager = {
    assertSettled() {
      for (const job of jobs) job.owner.assertSettled();
    },
    drain() {
      const originals = own(Promise.all(jobs.map((job) => job.physical)));
      const pending = jobs.find((job) => !job.closed);
      if (pending)
        state.closeWaits.push({ child: pending.child, at: state.now, deadline: state.now + 2000 });
      return own(
        new Promise((resolve, reject) => {
          const id = timer(() => reject(jobs.find((job) => !job.closed)?.closeCause), 2000);
          own(
            originals.then(
              () => {
                state.timers.delete(id);
                resolve();
              },
              (cause) => {
                state.timers.delete(id);
                reject(cause);
              },
            ),
          );
        }),
      );
    },
    execute(argv, input) {
      assert.equal(input.mode, "read-only");
      assert.equal(input.cwd, root);
      input.readScope.bwrapArgs(argv, input.cwd);
      input.beforeSpawn();
      const child = spawn(argv[0], argv.slice(1), {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: input.cwd,
        env: input.readScope.deps.environment,
      });
      const owner = input.ownedProcess;
      child.owner = owner;
      const job = { owner, child, closed: false, closeCause: undefined };
      jobs.push(job);
      let deliver;
      const result = new Promise((resolve) => {
        deliver = resolve;
      });
      const outcome = (unknown) => ({
        output: "RAM presentation is not raw output",
        stdout: "",
        stderr: "",
        isError: owner.hasFailure || owner.snapshot.exitCode !== 0,
        timedOut: state.now >= deadline,
        denied: false,
        assemblyFailure: false,
        exitCode: owner.snapshot.exitCode,
        outcome: unknown
          ? "unknown"
          : owner.hasFailure || owner.snapshot.exitCode !== 0
            ? "failed"
            : "succeeded",
      });
      const deadline = state.now + input.timeoutMs;
      const stop = () => {
        if (child.stops === 0) child.kill();
        job.closeCause ??= new Error("RAM original tree close unconfirmed", {
          cause: owner.failure,
        });
        deliver(outcome(true));
      };
      owner.bind(child, { stdin: "ignore", stop });
      child.rawListeners = ["stdout", "stderr"].map((channel) => {
        const listener = (raw) => owner.capture(channel, child[channel], raw);
        child[channel].on("data", listener);
        return [channel, listener];
      });
      const abort = () => owner.revoke(input.signal.reason);
      input.signal?.addEventListener("abort", abort, { once: true });
      const timeout = timer(
        () => owner.revoke(new Error("RAM original read deadline")),
        input.timeoutMs,
      );
      job.physical = own(owner.drain());
      own(
        job.physical.then(() => {
          job.closed = true;
          state.timers.delete(timeout);
          input.signal?.removeEventListener("abort", abort);
          for (const [channel, listener] of child.rawListeners)
            child[channel].off("data", listener);
          deliver(outcome(false));
        }),
      );
      return own(result);
    },
  };

  class StorageError extends Error {
    constructor(cause) {
      super("owned storage failure", { cause });
    }
  }
  class SignalError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  synthetic("bus/command-draft.ts", { BusStorageError: StorageError });
  synthetic("bus/signals.ts", { BusError: SignalError });
  for (const [name, exports] of [
    [
      "ant/file-version.ts",
      {
        fileVersion: denied("file version"),
        sameFileMetadata: denied("file metadata"),
        FileVersionConflict: forbiddenClass("file conflict"),
      },
    ],
    ["search/kimi.ts", { executeKimiWebSearch: denied("model/search IO") }],
    [
      "search/kimi-input.ts",
      {
        parseKimiSearchArgs: denied("search args"),
        validateKimiSearchSettings: denied("search config"),
      },
    ],
    [
      "ant/delegate.ts",
      {
        DelegateCancellationReceipt: forbiddenClass("delegate cancel"),
        delegateToolSpecs: denied("delegate specs"),
        executeDelegateTool: denied("delegate IO"),
      },
    ],
    ["ant/file-action.ts", { executeFileActionResult: denied("product mutation") }],
    ["ant/command-action.ts", { executeCommandActionResult: denied("product command") }],
    [
      "ant/mcp-action.ts",
      { executeMcpActionResult: denied("MCP IO"), preflightMcpAction: denied("MCP preflight") },
    ],
    ["ant/hook-action.ts", { executeHookAction: denied("hook command") }],
    ["ant/tools.ts", { executeScoutTool: denied("ordinary scout IO"), scoutToolSpecs: () => [] }],
    ["ant/web-fetch.ts", { webFetchTarget: denied("web target") }],
    ["ant/web-fetch-action.ts", { executeWebFetchAction: denied("web IO") }],
    [
      "ant/memory-tools.ts",
      {
        executeMemoryToolV2: denied("memory IO"),
        memoryToolSpecsV2: denied("memory specs"),
        memoryReadingEnabled: (memory) => {
          assert.equal(memory, undefined);
          return false;
        },
        searchWorkspaceMemory: denied("memory search"),
      },
    ],
    ["ant/patch-format.ts", { parsePatch: denied("patch parse") }],
    ["ant/plan.ts", { parsePlanArgs: denied("DDD30 plan"), renderPlan: denied("DDD30 render") }],
    [
      "ant/skill-package-action.ts",
      {
        executeSkillPackageAction: denied("skill mutation"),
        preflightSkillPackageAction: denied("skill preflight"),
      },
    ],
    [
      "ant/write-domain.ts",
      {
        captureWriteRoot: denied("write root"),
        captureWritableTargets: denied("write targets"),
        resolveWriteTargets: denied("write targets"),
      },
    ],
    ["ant/image-files.ts", { ImageFiles: forbiddenClass("native image owner") }],
    ["ant/session-history.ts", { sessionsDir: denied("session disk") }],
    ["hooks.ts", { hookEngine: denied("default hook engine") }],
    [
      "ant/worker-policy.ts",
      {
        checkBashCommandPolicy: denied("product bash dispatch"),
        loadWorkerPolicyManager: denied("product policy loading"),
      },
    ],
    [
      "sandbox/manager.ts",
      {
        SandboxManager: function () {
          return manager;
        },
      },
    ],
    ["ant/execution-lease.ts", { ExecutionLease: forbiddenClass("native lease/heartbeat") }],
    ["model/native-search.ts", { isNativePause: denied("native pause") }],
    [
      "model/config.ts",
      {
        loadProjectConfig: async (file) => {
          assert.equal(file, posix.join(root, "codant.toml"));
          return { castes: {} };
        },
      },
    ],
    [
      "ant/context.ts",
      {
        discoverProjectDoc: async (workspace) => {
          assert.equal(workspace, root);
          return { content: "owned static project" };
        },
      },
    ],
  ])
    synthetic(name, exports);
  // Exact absent capabilities: these ports do not implement their nonempty feature paths.
  synthetic("ant/collaboration.ts", {
    collaborationToolSpecs: denied("collaboration specs"),
    executeCollaborationTool: denied("collaboration dispatch"),
    isCollaborationTool: (name) => {
      assert.equal(name, "git_status");
      return false;
    },
  });
  synthetic("ant/desktop-tools.ts", {
    isDesktopTool: (name) => {
      assert.equal(name, "git_status");
      return false;
    },
    executeDesktopTool: denied("desktop dispatch"),
    preflightDesktopTool: denied("desktop preflight"),
    desktopDiagnosticInput: denied("desktop input"),
    desktopDiagnosticResult: denied("desktop output"),
  });
  synthetic("ant/desktop-image-history.ts", {
    attachDesktopReceipt: denied("desktop receipt"),
    storeDesktopImageRefs: (message) => {
      assert.equal(message.name, "git_status");
      assert.equal(message.desktopReceipt, undefined);
      return own(Promise.resolve());
    },
    desktopImagesPrepared: (history, projected, messages) => {
      for (const list of [history, projected, messages])
        assert.ok(list.every((message) => typeof message.content === "string"));
      return undefined;
    },
  });
  synthetic("ant/session-init-owner.ts", {
    sessionInitialization: (execution) => {
      assert.ok(execution === undefined || execution === scene);
      return undefined;
    },
  });
  synthetic("ant/session-init-tools.ts", { initializationTools: denied("initialization tools") });
  synthetic("ant/history-manager.ts", {
    messageOfEnvelope: denied("metadata envelope adoption"),
    envelopesOf: denied("compact envelope projection"),
    envelope: denied("compact envelope construction"),
  });
  synthetic("ant/compact-session.ts", {
    runCompact: denied("unselected context compaction"),
    summaryAsMessage: denied("unselected context adoption"),
  });
  const isGit = (name) => ["git_status", "git_diff", "git_log", "git_blame"].includes(name);
  const notSkill = (name) => {
    assert.ok(isGit(name));
    return false;
  };
  class EmptySkills {
    async prepare(text) {
      assert.equal(typeof text, "string");
      return [];
    }
    current() {
      return true;
    }
    projectHistory(history) {
      return Array.from(history);
    }
    observeRequest(messages) {
      assert.ok(messages.length <= 64);
      return [];
    }
    used() {
      return [];
    }
  }
  class EmptySkillTools {
    specs() {
      return [];
    }
  }
  class EmptyPackages {
    specs() {
      return [];
    }
    finishScene() {
      state.finishes++;
      assert.ok(state.finishes <= 4);
    }
  }
  synthetic("skills/execution.ts", { SkillExecution: EmptySkills });
  synthetic("skills/skill-tools.ts", { SkillTools: EmptySkillTools, isSkillTool: notSkill });
  synthetic("skills/package-tools.ts", {
    SkillPackageTools: EmptyPackages,
    isSkillPackageTool: notSkill,
  });
  let gitSpecs;
  synthetic("ant/worker-tool-specs.ts", {
    workerToolSpecs: () => Array.from(gitSpecs),
    taskTools: (plan, delegate, mcp, caste, skills) => {
      assert.equal(plan.mode, "none");
      assert.equal(delegate, undefined);
      assert.equal(mcp.length, 0);
      assert.equal(skills.length, 0);
      return caste === "scout" ? [] : Array.from(gitSpecs);
    },
  });
  synthetic("ant/mcp-round.ts", {
    prepareMcpRound: async (manager) => {
      assert.equal(manager, undefined);
      return { tools: [], selections: new Map(), projections: new Map() };
    },
    adoptMcpRound: (round, tools) => ({ ...round, tools: tools ?? [] }),
    registerMcpCalls: (calls) => {
      assert.ok(calls.length <= 1);
      for (const call of calls) assert.equal(call.name, "git_status");
    },
  });
  synthetic("ant/mcp-audit.ts", {
    attachMcpAudit: denied("MCP audit"),
    projectAuditMessage: (message) => message,
    projectMcpCall: (call) => {
      assert.equal(call.name, "git_status");
      return call;
    },
  });
  synthetic("ant/image-history.ts", {
    hydrateImageMessages: async (messages) => {
      assert.ok(messages.every((message) => typeof message.content === "string"));
      return messages;
    },
  });
  synthetic("ant/mcp-image-history.ts", {
    storeMcpImageRefs: async (message) => {
      assert.equal(message.role, "tool");
      assert.equal(message.name, "git_status");
      assert.equal(message.mcpAudit, undefined);
    },
  });
  for (const [identifier, source] of code)
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: denied("dynamic product import"),
      }),
    );
  const unit = modules.get(id("ant/worker.ts"));
  const linker = (specifier, parent) => {
    const target = specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
      : specifier;
    return modules.get(target) ?? deny("unknown product module " + specifier);
  };
  await unit.link(linker);
  await unit.evaluate();
  if (options.policy === true) {
    const policy = modules.get(id("sandbox/policy-manager.ts"));
    await policy.link(linker);
    await policy.evaluate();
  }
  const namespace = (name) => modules.get(id(name)).namespace;
  gitSpecs = namespace("ant/git-tools.ts").gitToolSpecs();
  const controller = options.controller ?? new AbortController(),
    agentId = "owned-worker",
    taskId = "owned-task",
    generation = 7;
  const scene = {
    signal: controller.signal,
    taskId,
    agentId,
    generation,
    get failure() {
      return state.guardError;
    },
    assertCurrent: () => {
      if (state.guardError !== undefined) throw state.guardError;
      controller.signal.throwIfAborted();
      trace("original-scene");
    },
    assertFor: (actualBus, task, agent, gen) => {
      assert.equal(actualBus, bus);
      assert.equal(task, taskId);
      assert.equal(agent, agentId);
      assert.equal(gen, generation);
      scene.assertCurrent();
    },
    beginToolActivity: () => {
      trace("original-activity");
      return 1;
    },
    recordSafeActivity: (token, kind) => {
      assert.equal(token, 1);
      assert.equal(kind, "read-only");
      state.safe++;
    },
    close: denied("caller lease close"),
    recordEffect: denied("write effect"),
    recordApprovalDenied: denied("approval"),
  };
  const bus = {
    permissionCeilingForTask: (task) => {
      assert.equal(task, taskId);
      return undefined;
    },
    taskGet: (task) => {
      assert.equal(task, taskId);
      return {
        task: { title: "owned question", acceptance: "owned answer", rootTaskId: taskId },
        lease: { agentId, generation },
      };
    },
    assertExecution: (task, agent, gen) => scene.assertFor(bus, task, agent, gen),
    claim: denied("real claim"),
    deposit: denied("bus write"),
  };
  const bound = { model: "fixture-model", contextWindow: 65536, maxOutputTokens: 4096 };
  const answer = (request) => {
    assert.ok(state.requests.length < 2);
    assert.equal(request.signal.aborted, false);
    state.requests.push(request);
    const first = state.requests.length === 1 && options.twoRounds !== false;
    return {
      text: first ? "" : "owned answer",
      toolCalls: first ? [{ callId: "owned-call", name: "git_status", arguments: "{}" }] : [],
      usage: {},
      finishReason: first ? "tool_use" : "stop",
      model: bound.model,
    };
  };
  const adapter = {
    complete: async (actualBound, request) => {
      assert.equal(actualBound, bound);
      return answer(request);
    },
    stream: async function* (actualBound, request) {
      assert.equal(actualBound, bound);
      const result = answer(request);
      if (result.toolCalls.length) yield { kind: "tool-call", call: result.toolCalls[0] };
      else yield { kind: "text-delta", text: result.text };
      yield { kind: "finish", reason: result.finishReason };
    },
  };
  const client = {
    bind: async (alias) => {
      assert.equal(alias, undefined);
      return bound;
    },
    scopeBound: (value) => {
      assert.equal(value, bound);
      return bound;
    },
    adapterFor: (value) => {
      assert.equal(value, bound);
      return adapter;
    },
    resolveWebSearch: async (value) => {
      assert.equal(value, bound);
      return { mode: "none" };
    },
    readProjectDocConfig: async () => ({}),
  };
  const owner = new (namespace("ant/tool-read.ts").ToolReadOwner)();
  let worker;
  const sink = {
    emit: (event) => {
      assert.ok(state.events.length < 64);
      state.events.push(event);
      if (event.type === "turn/failed") options.onFailure?.(event, owner, StorageError);
    },
  };
  worker = new unit.namespace.WorkerAnt({
    id: agentId,
    caste: options.caste ?? "worker",
    bus,
    modelClient: client,
    workspaceRoot: root,
    limits: { maxTurns: 5, maxToolRounds: 5, trailAmount: 1, idleTimeoutS: 10 },
    getMode: () => "plan",
    signal: controller.signal,
    hooks: {
      entriesFor: (event) => {
        assert.ok(["turn_start", "turn_end"].includes(event));
        return [];
      },
      snapshot: () => ({ unknown: 0 }),
      diagnose: denied("absent hook diagnostic"),
      enabled: false,
      emit: async (name) => {
        assert.ok(["turn_start", "turn_end"].includes(name));
      },
    },
    readResources: owner,
    imageFiles: {
      assertSettled: (scope) => {
        assert.equal(scope, worker);
      },
    },
    imageDirectory: "/owned/images",
    onFatal: (error) => state.audit.push(error),
  });
  const history = [],
    observations = new Map();
  const persist = async () => {
    assert.ok(state.audit.length < 32);
    state.audit.push(history.map((message) => ({ role: message.role, content: message.content })));
  };
  const run = (kind) =>
    own(
      kind === "message"
        ? worker.runMessage({
            sessionId: "owned-session",
            taskId,
            generation,
            text: "owned question",
            history,
            projectDoc: { content: "owned static project" },
            execution: scene,
            sink,
          })
        : worker.runTask(taskId, true, {
            execution: scene,
            history,
            observations,
            persistHistory: persist,
          }),
    );
  return {
    state,
    nodes,
    worker,
    owner,
    scene,
    controller,
    history,
    observations,
    StorageError,
    SignalError,
    run,
    ctx: {
      workspaceRoot: root,
      sandbox: () => manager,
      signal: controller.signal,
      assertCurrent: scene.assertCurrent,
    },
    namespace,
    allow: (path, target = posix.join(realRoot, path), directory = false) =>
      nodes.set(posix.resolve(root, path), { target, directory }),
    tick: (milliseconds) => {
      const target = state.now + milliseconds;
      let count = 0;
      while (true) {
        const next = [...state.timers]
          .filter(([, item]) => item.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        assert.ok(++count <= 64);
        state.now = next[1].at;
        state.timers.delete(next[0]);
        next[1].callback();
      }
      state.now = target;
    },
    acknowledge: (error) => {
      for (const original of causes(error)) state.acknowledged.add(original);
    },
    failed: (cause) => {
      if (!state.failed) {
        state.failed = true;
        state.failure = cause;
      }
      retained.add({ state, jobs, worker, owner, controller, scripts, cause: state.failure });
    },
    waitClose: async (pending, count) => {
      for (let turn = 0; turn < 512; turn++) {
        if (state.closeWaits.length >= count) return;
        if (pending.phase === "rejected") throw pending.error;
        await Promise.resolve();
      }
      assert.fail("original read did not reach its next 2000ms close checkpoint");
    },
    complete: () => {
      assert.equal(state.nextScript, scripts.length, "unused fixture response");
      state.complete = true;
    },
    dispose: async () => {
      state.finalizing = true;
      if (state.failed) return;
      try {
        assert.equal(state.complete, true, "business assertions did not complete");
        assert.equal(
          state.records.some((record) => record.phase === "pending"),
          false,
        );
        for (const record of state.records)
          if (record.phase === "rejected")
            assert.ok(state.acknowledged.has(record.error), "unacknowledged original rejection");
        await Promise.all(state.records.map((record) => record.observer));
        for (const child of state.children) {
          assert.equal(child.closed.size, 3);
          for (const [channel, listener] of child.rawListeners)
            assert.equal(child[channel].listeners("data").includes(listener), false);
          child.owner.assertSettled();
        }
        assert.ok(jobs.every((job) => job.closed));
        assert.ok(state.ports.every((port) => !(port.hasActiveWork ?? port.held)));
        assert.equal(owner.hasActiveWork, false);
        owner.assertSettled(worker);
        manager.assertSettled();
        assert.equal(state.timers.size, 0);
        retained.delete(state);
        active = undefined;
      } catch (cause) {
        state.failed = true;
        state.failure = cause;
        retained.add({ state, jobs, worker, owner, controller, scripts, cause });
        throw cause;
      }
    },
  };
}
const snapshots = (messages) =>
  messages.filter(
    (message) =>
      message.role === "system" &&
      typeof message.content === "string" &&
      message.content.includes('"source":"git-workspace-snapshot"'),
  );

test("DDD28 S3 A: real Worker session/task refresh every request and Scout makes zero Git reads", async () => {
  const first = "## branch-one...origin/branch-one\0MM pkg/new/file\0 M sibling/outside\0",
    second = "## HEAD (no branch)\0?? pkg/final\0",
    toolStatus = "## branch-one\0";
  for (const kind of ["message", "task"]) {
    const h = await fixture([
      ...snapshotScripts(first, "https://user:secret@one.example/repo?token=secret#secret"),
      ...statusScripts(toolStatus),
      ...snapshotScripts(second, "git@two.example:group/repo?credential=secret"),
    ]);
    try {
      h.allow("new", posix.join(realRoot, "new"), true);
      const result = await settled(observe(h.run(kind)), "resolved");
      assert.equal(result.reply, "owned answer");
      assert.equal(h.state.requests.length, 2);
      assert.equal(h.state.safe, 1);
      const records = h.state.requests.map((request) => {
        const items = snapshots(request.messages);
        assert.equal(items.length, 1);
        assert.ok(
          request.messages.findIndex((m) => m.content === "owned static project") <
            request.messages.indexOf(items[0]),
        );
        assert.equal(h.namespace("context/estimate.ts").estimateMessage(items[0]) < 1000, true);
        return JSON.parse(items[0].content);
      });
      assert.deepEqual(
        records.map((r) => [r.branch, r.detached, r.dirtyCount, r.omittedCount, r.repositoryUrl]),
        [
          ["branch-one", false, 1, 1, "https://one.example/repo"],
          ["(detached)", true, 1, 0, "two.example:group/repo"],
        ],
      );
      assert.equal(
        snapshots(h.history).length,
        0,
        "request context must not rewrite original audit history",
      );
      assert.equal(h.history.filter((m) => m.role === "tool").length, 1);
      assert.equal(h.owner.hasActiveWork, false);
      assert.equal(
        h.state.children.every((child) => child.closed.size === 3),
        true,
      );
      assert.equal(h.state.finishes, 1);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  for (const kind of ["message", "task"]) {
    const h = await fixture([], { caste: "scout", twoRounds: false });
    try {
      assert.equal((await settled(observe(h.run(kind)), "resolved")).reply, "owned answer");
      assert.equal(h.state.requests.length, 1);
      assert.equal(snapshots(h.state.requests[0].messages).length, 0);
      assert.equal(h.state.children.length, 0);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
});

test("DDD28 S3 B: whole structured budget, redaction and original failure/close ownership", async () => {
  const h = await fixture([], { twoRounds: false });
  try {
    const git = h.namespace("context/git-context.ts"),
      info = h.namespace("ant/git-info.ts"),
      estimate = h.namespace("context/estimate.ts");
    assert.equal(
      info.sanitizeGitUrl("https://user:secret@example.test/a?secret=yes#credential"),
      "https://example.test/a",
    );
    assert.equal(
      info.sanitizeGitUrl("git@host.test:group/repo?secret=yes#credential"),
      "host.test:group/repo",
    );
    for (const raw of [
      "ext::sh owned",
      "file:///private/repo",
      "C:\\private\\repo",
      "https://host/a\nsecret",
      "https://host/" + "x".repeat(1025),
    ])
      assert.equal(info.sanitizeGitUrl(raw), "");
    const context = git.gitWorkspaceContext({
      branch: "b\t" + "雪".repeat(300),
      detached: false,
      unborn: true,
      dirtyCount: 1,
      omittedCount: 2,
      remoteState: "available",
      repositoryUrl: "https://example.test/" + "p".repeat(900),
    });
    assert.equal(context.branchTruncated, true);
    assert.ok(Buffer.byteLength(context.branch) <= 512);
    assert.equal(context.branch.includes("\t"), false);
    assert.equal(context.unborn, true);
    const item = git.projectGitContext(context, 999),
      cost = estimate.estimateMessage(item);
    assert.ok(cost < 1000);
    assert.equal(git.projectGitContext(context, cost).content, item.content);
    assert.equal(git.projectGitContext(context, cost - 1), undefined);
    assert.equal(git.projectGitContext(context, Infinity), undefined);
    assert.equal(
      git.gitWorkspaceSchema.safeParse({ ...context, hostSecret: "secret" }).success,
      false,
    );
    assert.equal(
      git.gitWorkspaceSchema.safeParse({ ...context, remoteState: "omitted" }).success,
      false,
    );
    const view = h.namespace("context/request-view.ts").buildRequestView({
      bound: { contextWindow: 16000, maxOutputTokens: 1000 },
      castePrompt: "owned instruction",
      history: [{ role: "user", content: "owned input" }],
      gitContext: context,
      extras: [
        { role: "system", content: "static prefix" },
        { role: "system", content: "x".repeat(10000) },
      ],
    });
    assert.equal(snapshots(view.request.messages).length, 1);
    assert.ok(view.used.system <= view.limits.system);
    assert.equal(view.request.messages[1].content, "static prefix");
    const small = h.namespace("context/request-view.ts").buildRequestView({
      bound: { contextWindow: 3000, maxOutputTokens: 1000 },
      castePrompt: "owned instruction",
      history: [{ role: "user", content: "owned input" }],
      gitContext: context,
    });
    assert.equal(
      snapshots(small.request.messages).length,
      0,
      "insufficient budget omits entire JSON snapshot",
    );
    h.complete();
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
  // Confirmed metadata absence is optional, while authority, cancellation and storage retain identity.
  const nonrepo = await fixture([
    { kind: "status", out: "", err: "not a git repository", code: 128 },
  ]);
  try {
    assert.equal(
      await settled(
        observe(nonrepo.namespace("ant/git-info.ts").collectGitInfo(nonrepo.ctx)),
        "resolved",
      ),
      undefined,
    );
    assert.equal(nonrepo.state.children[0].closed.size, 3);
    nonrepo.complete();
  } catch (cause) {
    nonrepo.failed(cause);
    throw cause;
  } finally {
    await nonrepo.dispose();
  }
  for (const variant of ["cancelled", "authority", "storage", "root-change"]) {
    const scripts =
      variant === "storage" || variant === "root-change"
        ? [{ kind: "status", out: "## main\0" }]
        : [];
    const h = await fixture(scripts, {
      onRealpath: (file, nodes, state) => {
        if (variant === "root-change" && file === root && state.children[0]?.closed.size === 3)
          nodes.get(root).target = "/outside/changed";
      },
    });
    try {
      const error =
        variant === "storage"
          ? new h.StorageError(new Error("original disk"))
          : new Error("original " + variant);
      if (variant === "cancelled") h.controller.abort(error);
      if (variant === "authority") h.state.guardError = error;
      if (variant === "storage")
        scripts[0].onClose = () => {
          h.state.guardError = error;
        };
      const pending = observe(
        variant === "storage"
          ? h.run("task")
          : h.namespace("ant/git-info.ts").collectGitInfo(h.ctx),
      );
      const actual = await settled(pending, "rejected");
      if (variant === "root-change") assert.match(actual.message, /原工作区已改变/);
      else assert.equal(actual, error);
      h.acknowledge(actual);
      assert.equal(h.state.requests.length, 0);
      assert.equal(h.owner.hasActiveWork, false);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  for (const kind of ["message", "task"]) {
    let observedOwner = false;
    const h = await fixture([{ kind: "status", out: "## main\0", hold: true }], {
      onFailure: (_event, owner, StorageError) => {
        observedOwner = owner.hasActiveWork;
        assert.equal(observedOwner, true);
        throw new StorageError(new Error("owned failed observer"));
      },
    });
    try {
      const pending = observe(h.run(kind));
      for (let turn = 0; turn < 512 && h.state.children.length === 0; turn++) {
        if (pending.phase === "rejected") throw pending.error;
        await Promise.resolve();
      }
      assert.equal(h.state.children.length, 1);
      const child = h.state.children[0],
        reason = new Error("original cancelled Git");
      h.controller.abort(reason);
      child.emit("exit", 0);
      await flush();
      assert.equal(pending.phase, "pending");
      for (const count of [1, 2]) {
        await h.waitClose(pending, count);
        h.tick(2000);
        await flush();
        if (count === 1) assert.equal(pending.phase, "pending");
      }
      const failure = await settled(pending, "rejected"),
        read = h.namespace("ant/tool-read.ts"),
        original = causes(failure).find((cause) => cause instanceof read.ToolReadFailure);
      assert.equal(failure instanceof h.StorageError, kind === "message");
      assert.equal(original instanceof read.ToolReadFailure, true);
      assert.equal(original.cause instanceof AggregateError, true);
      assert.ok(causes(original.cause).includes(reason));
      assert.ok(causes(original.cause).includes(h.state.children[0].owner.failure));
      assert.equal(typeof original.confirmClose, "function");
      assert.equal(observedOwner, kind === "message");
      assert.equal(h.owner.hasActiveWork, true);
      assert.equal(h.state.requests.length, 0);
      const blocked = await settled(observe(h.run(kind)), "rejected");
      assert.equal(blocked.confirmClose, original.confirmClose);
      assert.equal(h.state.children.length, 1);
      const draining = observe(h.owner.drain());
      await h.waitClose(draining, 3);
      h.tick(2000);
      const stillOwned = await settled(draining, "resolved");
      assert.equal(stillOwned.length, 1);
      assert.equal(stillOwned[0] instanceof AggregateError, true);
      assert.ok(causes(stillOwned[0]).includes(reason));
      assert.ok(causes(stillOwned[0]).includes(original.cause));
      assert.equal(h.owner.hasActiveWork, true);
      const same = observe(original.confirmClose());
      await h.waitClose(same, 4);
      child.physicalClose("child");
      child.physicalClose("stdout");
      await flush();
      assert.equal(same.phase, "pending");
      child.physicalClose("stderr");
      await settled(same, "resolved");
      assert.equal((await settled(observe(h.owner.drain()), "resolved")).length, 0);
      h.owner.assertSettled(h.worker);
      assert.equal(h.owner.hasActiveWork, false);
      assert.equal(child.stops, 1);
      h.acknowledge(failure);
      h.acknowledge(blocked);
      h.acknowledge(stillOwned[0]);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
});

test("DDD28 S3 C: actual L1 consumers classify argv only and preserve general forbidden/approval", async () => {
  const h = await fixture([], { twoRounds: false, policy: true });
  try {
    const classify = h.namespace("sandbox/git-command.ts").classifyGitCommand,
      dangerous = h.namespace("sandbox/dangerous.ts").isDangerousCommand,
      { ExecPolicyManager, parseRulesDsl } = h.namespace("sandbox/policy-manager.ts"),
      manager = new ExecPolicyManager();
    const destructive = [
      ["git", "push", "-f", "origin", "main"],
      ["git", "push", "--force-with-lease=main", "origin", "main"],
      ["git", "push", "--mirror", "origin"],
      ["git", "push", "--all", "origin"],
      ["git", "push", "origin", "+main:main"],
      ["git", "push", "origin", ":main"],
      ["git", "push", "--delete", "origin", "main"],
      ["git", "push", "--branches", "origin"],
      ["git", "push", "--prune", "origin"],
      ["git", "push", "origin", ":"], // Matching refspec is a broad push, not a deletion label.
      ["git", "clean", "-f", "--", "-n"],
      ["git", "clean", "-e", "-n", "-f"],
      [
        "git",
        "-C",
        "/owned",
        "-c",
        "core.editor=owned",
        "--git-dir=/owned/.git",
        "reset",
        "--hard",
      ],
      [
        "env",
        "-i",
        "X=owned",
        "nohup",
        "nice",
        "-n",
        "5",
        "C:\\Tools\\git.exe",
        "push",
        "--force",
        "origin",
        "main",
      ],
      ["git", "restore", "--", "."],
      ["git", "reflog", "expire", "--all"],
      ["git", "update-ref", "-d", "refs/heads/main"],
    ];
    for (const argv of destructive) {
      assert.equal(classify(argv), "dangerous");
      assert.equal(dangerous(argv), true);
      assert.equal(manager.checkArgv(argv, "full").decision, "forbidden");
    }
    const dry = ["git", "clean", "-fxd", "--dry-run"];
    assert.equal(classify(dry), "ordinary");
    assert.equal(dangerous(dry), false);
    assert.equal(manager.checkArgv(dry, "confirm").decision, "prompt");
    for (const argv of [
      ["git", "clean", "-f", "-n"],
      ["git", "push", "-o", "+main", "origin", "main"],
    ]) {
      assert.equal(classify(argv), "ordinary");
      assert.equal(dangerous(argv), false);
      assert.equal(manager.checkArgv(argv, "confirm").decision, "prompt");
    }
    const ordinary = ["git", "push", "origin", "main"],
      unknown = ["git", "-Cowned", "push", "origin", "main"];
    assert.equal(classify(ordinary), "ordinary");
    assert.equal(manager.checkArgv(ordinary, "confirm").decision, "prompt");
    assert.equal(classify(unknown), "unknown");
    manager.mergeOverlay(
      parseRulesDsl('prefix_rule(["git"], decision="allow", justification="owned pure rule")'),
    );
    assert.equal(manager.checkArgv(ordinary, "confirm").decision, "allow");
    const uncertain = manager.checkArgv(unknown, "full");
    assert.equal(uncertain.decision, "prompt");
    assert.equal(uncertain.requiresApproval, true);
    const unsupportedRestore = ["git", "restore", "--pathspec-from-file", "owned"];
    assert.equal(classify(unsupportedRestore), "unknown");
    const restoreDecision = manager.checkArgv(unsupportedRestore, "full");
    assert.equal(restoreDecision.decision, "prompt");
    assert.equal(restoreDecision.requiresApproval, true);
    for (const argv of [
      ["doas", "git", "status"],
      ["pkexec", "git", "status"],
      ["sudo", "git", "push", "--force", "origin", "main"],
    ]) {
      assert.equal(classify(argv), "unknown");
      assert.equal(dangerous(argv), true);
      assert.equal(manager.checkArgv(argv, "full").decision, "forbidden");
    }
    assert.equal(classify(["printf", "owned"]), undefined);
    assert.equal(h.state.children.length, 0);
    h.complete();
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
});
