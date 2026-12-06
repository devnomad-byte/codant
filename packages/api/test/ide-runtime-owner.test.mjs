// DDD28 S4: three finite groups over the real platform/discovery/control/start owner.
// ROOT must read the full closure and finally paths before its single FIRST run.
// Only frozen source/compiler/library metadata is read from the host.
// All product FS, FFI, HTTP/WSS, sockets and clocks are finite owned memory.
import assert from "node:assert/strict";
import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const packageRoot = new URL("../../", import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const projectRequire = createRequire(import.meta.url);
const pins = {
  "api/src/ide-bridge-owner.ts": "92b2a5c0bd46ef573dcba06c9b2562d64349d165e063e358b2bcc16fc783da23",
  "api/src/ide-bridge.ts": "1833d8856fe78c4820bbec9e9d7ae90a63a2f2d6ccb5d707cb66f59b6503ec1c",
  "api/src/ide-relay.ts": "3f7e77b7661b7e1cf283c09e9ccfd56323fa8e0d6f35e8163d5ec4f274de9d8a",
  "api/src/ide-control.ts": "641b632f5dd74e752d9edeb994ce2ae66decdb3808f68c36a054aba25f10523c",
  "api/src/ide-discovery.ts": "d988f96d650a543dde1c1f1adb646a85d5031f4ec7ecbd9ff11b19c69d09498f",
  "api/src/framing.ts": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "api/src/protocol.ts": "2c06ecba253af7ae9036729a3601cbce3f7e9ec3e89fa71ca5b3330f731fa2b5",
  "api/src/session-event-protocol.ts":
    "389cd6e3f6bc0854be339ee79668d8ec8b9a23f776a4bdceb4738e3825d4d5c8",
  "api/src/mcp-protocol.ts": "6bc97e5ffa5f8936f33aa8d527e225d010527872a29bb5606f2afc0162883a10",
  "api/src/exec-protocol.ts": "ad6cd913867b745838ca48d1e83a0da5feab2a453dc0528ca3c3db7e3c993aa3",
  "api/src/session-input-protocol.ts":
    "42eeca7c2af56838d0c7246170526c3f142379c927771a8daa99464d8da3c45d",
  "api/src/network-protocol.ts": "91b95250285e7eea763d655a6bf514e51b385ddf891f1429cbe5168620d74016",
  "api/src/image-input-protocol.ts":
    "a77eb77167d5bf0887b2b03f63c25fbc8b08e47e62afd450648a615e4d917a80",
  "api/src/skills-protocol.ts": "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
  "api/src/submission-protocol.ts":
    "d3ec3c99fa4753692c878acef45a5b907ed8236d3144abdb8fb6797065f843ff",
  "api/src/scheduler-protocol.ts":
    "aeb9c8b8a03608d1ea4b95f5e3d17820f6feec94d4e607962d442abd63f6c2dc",
  "api/src/protocol-initialization.ts":
    "67b727a4182cdb05acb0bdf4e91cd599f5876e6eedcc00ee0eda992148007511",
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "core/src/runtime-privacy-win32.ts":
    "adaf1deaf66edf07978d79ca268af455001735f03ad46a3254e693877b1ca507",
  "core/src/runtime-privacy-darwin.ts":
    "6c0099476f5df1cf6d2d33b526d107bf0b235c3b0fc6792687c3f6a59d248fcb",
  "core/src/sandbox/win32-ffi.ts":
    "def1c9c4908aea0175793c912ec2dbef8703af08a495fd075b31ee82accf205a",
  "core/src/sandbox/win32-abi.ts":
    "8dd2c97fc0f7b3dfa3d8aa5ecc1164372ab07b892457a95558e7312b65d02097",
  "api/src/desktop-protocol.ts": "6bb073acacf21ccd51ea1efe54d4109649e718e9c6a7631b1e5e189de87b9842",
  "api/src/session-history-protocol.ts":
    "9e632296d8b0e76a8dcab2eb5140187de92e5ddc1f95d8bec29735c58d7ea0c9",
  "api/src/sandbox-protocol.ts": "ed4ecb07a41413937a0778f5889516d1c846004f7d073bd1bba174e6887a345e",
  "api/src/log-protocol.ts": "17ebf7ec5a8e000ae7b50eb19d6683a1c5ed2ab5b9322d8145bb7188019b4691",
  "api/src/model-list-protocol.ts":
    "41be44f6f24d51a6a4692396913ca948f52d59637675d6f167aa7ac90d8f16c6",
  "api/src/permission-ceiling-protocol.ts":
    "a414ce41358b01aa81e87aa55ee2d6d059606c55f3f6556e25858acf1d4be9db",
  "api/src/feature-protocol-registry.ts":
    "0fed30f4e89877623c664336f563ee15bc476ed9060844cdc58a177821ca2c28",
  "api/src/file-suggestion-protocol.ts":
    "a4555c4c2ff8c352dc3e6da5b642d6a9ba70f78c8d794cb31fc351c43e35a3e3",
  "api/src/daily-input-protocol.ts":
    "65c177731129dc55ba3dad9583f1025d6dc76ce56c4b3047b64ca7807a397fba",
  "api/src/hunt-protocol.ts": "b76e032c11fbc8bfa0511f0b50c74cdb875f6ab0dcb8cdace6f71e03648a47fe",
  "api/src/daily-protocol.ts": "972e15106924111764fde6aebb4707cdafed112d8fccc0e70edefc9c93bf6fc1",
  "api/src/memory-usage-protocol.ts":
    "45983366e353dc4bf8d785d083a51c6d06261a47faace8472a78a0ce6a492b7a",
  "api/src/command-rule-protocol.ts":
    "485306e09d675985c1b85d7622bbe4d4d5d31db9d4ee1d5293f5668a5dfc7147",
  "api/src/model-capacity-protocol.ts":
    "17c4486631713d52e96fe3c959430e9bf8b2cc6d6272cb510a17507e69c5b9e7",
  "api/src/task-history-protocol.ts":
    "ec04ddbf806c7104b6595879f8223ade56c8e61b0ab29d4b8de4331cb1ce6745",
  "api/src/task-change-protocol.ts":
    "92bbf288b662a6730407e040d602b66729811d572d6329e156cfb9f63bbf034d",
  "api/src/session-queue-protocol.ts":
    "da98cf19a7355b15c2408c3706ea0abd954631478fb1477a0fc22b41b478b657",
  "api/src/hunt-artifact-protocol.ts":
    "f8274bf9d3587129048811905e331054b676b2202d01545826829f0f496a8f2f",
  "core/src/native-koffi.ts": "31f537786a852feb1a8d08575228e3e423838e14c706c55b190edd4a3e962b2d",
  "core/src/desktop/grant-schema.ts":
    "958a64663564b70946e6aae2462dd37ec2a7317f3d3cb6b983d565ce22ccab41",
  "core/src/model/request-log.ts":
    "7db05b1124b719f09e24291c9bd0be9dc3884cc76236dbedfe4fdeb1954cf599",
  "api/src/session-usage-protocol.ts":
    "7694edb19018f7a9b52d25a1f9171d702c8fb7c714500907be7c6f240fb835b1",
  "api/src/history-attachment-protocol.ts":
    "d62e3703be466f509c94f61fc0a87d9c22c52cdb73ddaacfadcaabbcb527eafe",
  "api/src/approval-notice-protocol.ts":
    "8cdfe96476fd11674056abc6bf316a1d5c14cced41f5e8ed539ced8257d3fe93",
  "api/src/task-plan-protocol.ts":
    "18d46d6ce183abe35e0d6c688879e951fcfb308a9e1de251e5c4aba71ef53515",
  "api/src/session-plan-protocol.ts":
    "4e5aa1388663635b0d537b566faea67315a56ecff8f0b3d37e352df77eff8dab",
  "api/src/task-observe-protocol.ts":
    "060651a53434f6b71965cd0bdb942c3630ed299435bb8ae51c27dfe88f3bafa1",
  "api/src/hook-diagnostic-protocol.ts":
    "a00fd145f20f93f113f5937d6c6e89499ee0e27180e15992ce02283e103477a9",
  "api/src/workspace-diff-protocol.ts":
    "aeda18b0e9088118731b7936dd5199fd5fc68dee8d6ada9de026b0b05022ec95",
  "api/src/model-discovery-protocol.ts":
    "f8baac7246852bd372740efed8a0c6fd6f12f6eac1084f18a5b8d1c3bf3d8dba",
  "core/src/context/file-suggestion-schema.ts":
    "5eec7ea4ae81f63950e5c7261937a9b625b691730f5e4a334bb69ec6e7783953",
  "core/src/context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "core/src/context/memory-usage-schema.ts":
    "47647465f0cca66a5ab2af3fdc22e9ff6e7b8a558642978635c76a65c1e6ca84",
  "core/src/sandbox/command-rule-schema.ts":
    "891fa22cc45aa0704d8d5cc140e15c84aa456c39e147c4190c723eb3d20b24a8",
  "core/src/context/task-history-schema.ts":
    "74196330cc3b3efc67c67cbf957a29d665cd1c11d7dc424ebd5eb1a73589f1de",
  "core/src/context/task-change-schema.ts":
    "d107928ddeb62ea63a64d8b79ba737d75a460ae6f8045cd14e19250399704f3c",
  "core/src/model/types.ts": "30be6dcd93a8ea986f9d82799593c80f46fb034ce485d613953ccb1c999d02c0",
  "core/src/context/history-attachment-schema.ts":
    "d937d9d9afaf7250325d3d3a75a101d2c2f2006ac49432c9ada548c4d6c7f7f7",
  "core/src/context/workspace-diff-schema.ts":
    "fbbe1c8eb8956ab7a4ac0927e94f30502f0379942aceffe7c84556269dbe1c6a",
};
const zodNames =
  "index.cjs package.json v4/classic/checks.cjs v4/classic/coerce.cjs v4/classic/compat.cjs v4/classic/deep-partial.cjs v4/classic/errors.cjs v4/classic/external.cjs v4/classic/from-json-schema.cjs v4/classic/in-out.cjs v4/classic/iso.cjs v4/classic/parse.cjs v4/classic/schemas.cjs v4/core/api.cjs v4/core/checks.cjs v4/core/compile.cjs v4/core/core.cjs v4/core/doc.cjs v4/core/errors.cjs v4/core/index.cjs v4/core/json-schema-generator.cjs v4/core/json-schema-processors.cjs v4/core/json-schema.cjs v4/core/memoizer.cjs v4/core/parse.cjs v4/core/regexes.cjs v4/core/registries.cjs v4/core/schemas.cjs v4/core/to-json-schema.cjs v4/core/util.cjs v4/core/versions.cjs v4/core/visit.cjs v4/locales/ar.cjs v4/locales/az.cjs v4/locales/be.cjs v4/locales/bg.cjs v4/locales/bn.cjs v4/locales/ca.cjs v4/locales/ckb.cjs v4/locales/cs.cjs v4/locales/da.cjs v4/locales/de.cjs v4/locales/el.cjs v4/locales/en.cjs v4/locales/eo.cjs v4/locales/es.cjs v4/locales/fa.cjs v4/locales/fi.cjs v4/locales/fr-CA.cjs v4/locales/fr.cjs v4/locales/gu.cjs v4/locales/he.cjs v4/locales/hi.cjs v4/locales/hr.cjs v4/locales/hu.cjs v4/locales/hy.cjs v4/locales/id.cjs v4/locales/index.cjs v4/locales/is.cjs v4/locales/it.cjs v4/locales/ja.cjs v4/locales/ka.cjs v4/locales/kh.cjs v4/locales/km.cjs v4/locales/kn.cjs v4/locales/ko.cjs v4/locales/lt.cjs v4/locales/mk.cjs v4/locales/ms.cjs v4/locales/ne.cjs v4/locales/nl.cjs v4/locales/nn.cjs v4/locales/no.cjs v4/locales/ota.cjs v4/locales/pl.cjs v4/locales/ps.cjs v4/locales/pt-BR.cjs v4/locales/pt.cjs v4/locales/ro.cjs v4/locales/ru.cjs v4/locales/sk.cjs v4/locales/sl.cjs v4/locales/sv.cjs v4/locales/ta.cjs v4/locales/tg.cjs v4/locales/th.cjs v4/locales/tk.cjs v4/locales/tr.cjs v4/locales/ua.cjs v4/locales/uk.cjs v4/locales/ur.cjs v4/locales/uz.cjs v4/locales/vi.cjs v4/locales/yo.cjs v4/locales/zh-CN.cjs v4/locales/zh-TW.cjs".split(
    " ",
  );
const zodEntry = projectRequire.resolve("zod");
const zodRoot = new URL("./", pathToFileURL(zodEntry));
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
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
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
    const url = new URL(name, packageRoot),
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
  for (let i = 0; i < 256; i++) await Promise.resolve();
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function observe(promise) {
  const state = { phase: "pending", value: undefined, error: undefined };
  void promise.then(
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
async function phase(state, expected) {
  await flush();
  assert.equal(state.phase, expected);
  return expected === "rejected" ? state.error : state.value;
}
const missing = () => Object.assign(new Error("owned missing path"), { code: "ENOENT" });
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");

function objectFacts({
  directory = false,
  symlink = false,
  special = false,
  ino = 11n,
  uid = 1000n,
  mode = directory ? 0o40700n : 0o100600n,
  nlink = 1n,
  size = 0n,
} = {}) {
  return Object.freeze({
    dev: 1n,
    ino,
    uid,
    mode,
    nlink,
    size,
    isDirectory: () => directory,
    isFile: () => !directory && !symlink && !special,
    isSymbolicLink: () => symlink,
  });
}
function volumeReply(change = {}) {
  const out = Buffer.alloc(100);
  out.writeUInt32LE(change.reported ?? 100, 0);
  out.writeUInt32LE(0x80000000, 4);
  out.writeUInt32LE(change.returned ?? 0x40024000, 8);
  out.writeUInt32LE(change.mount ?? 0x1000, 24);
  out.writeUInt32LE(change.format ?? 0, 28);
  out.writeUInt32LE(change.interfaces ?? 0x400, 32);
  out.writeUInt32LE(change.validFormat ?? 0x400000, 44);
  out.writeUInt32LE(change.validInterfaces ?? 0x400, 48);
  out.writeUInt32LE(change.validCommon ?? 0x400000, 60);
  // A VFS-provided ACL need not have the nativeattrs bit; leaving it zero is intentional.
  return out;
}
function aclReply(change = {}) {
  if (change.noAcl !== false && change.count === undefined && change.aceFlags === undefined) {
    const out = Buffer.alloc(32);
    out.writeUInt32LE(change.reported ?? 32, 0);
    out.writeUInt32LE(0x80000000, 4);
    out.writeInt32LE(change.offset ?? 8, 24);
    return out;
  }
  const count = change.count ?? 1,
    entries = count === 0xffffffff ? 0 : count;
  assert.ok(entries >= 0 && entries <= 129);
  const length = 44 + 24 * entries,
    out = Buffer.alloc(32 + length);
  out.writeUInt32LE(change.reported ?? out.length, 0);
  out.writeUInt32LE(0x80400000, 4);
  out.writeInt32LE(change.offset ?? 8, 24);
  out.writeUInt32LE(change.length ?? length, 28);
  out.writeUInt32LE(change.magic ?? 0x012cc16d, 32);
  out.writeUInt32LE(count, 68);
  out.writeUInt32LE(change.flags ?? 0, 72);
  for (let i = 0; i < entries; i++) out.writeUInt32LE(change.aceFlags ?? 2, 76 + 24 * i + 16);
  return out;
}
function sid(subAuthorities) {
  const out = Buffer.alloc(8 + subAuthorities.length * 4);
  out[0] = 1;
  out[1] = subAuthorities.length;
  out[7] = 5;
  subAuthorities.forEach((number, index) => out.writeUInt32LE(number, 8 + 4 * index));
  return out;
}
const userSid = sid([21, 41, 777]),
  foreignSid = sid([21, 41, 778]);
const systemSid = sid([18]),
  adminSid = sid([32, 544]);
function daclReply(entries) {
  const bodies = entries.map(({ who = userSid, rights = 0x1f01ff, flags = 0, type = 0 }) => {
    const out = Buffer.alloc(8 + who.length);
    out[0] = type;
    out[1] = flags;
    out.writeUInt16LE(out.length, 2);
    out.writeUInt32LE(rights, 4);
    who.copy(out, 8);
    return out;
  });
  const out = Buffer.alloc(8 + bodies.reduce((sum, body) => sum + body.length, 0));
  out[0] = 2;
  out.writeUInt16LE(out.length, 2);
  out.writeUInt16LE(entries.length, 4);
  let offset = 8;
  for (const body of bodies) {
    body.copy(out, offset);
    offset += body.length;
  }
  return out;
}

async function fixture(options = {}) {
  const platform = options.platform ?? "linux",
    path = platform === "win32" ? win32 : posix;
  const root = platform === "win32" ? "C:\\owned\\codant" : "/owned/codant";
  const run = path.join(root, "run");
  const state = {
    now: 0,
    timerId: 0,
    timers: new Map(),
    trace: [],
    finalizing: false,
    uuidCount: 0,
    tokenCount: 0,
    files: [],
    entries: new Map(),
    sockets: [],
    servers: [],
    wss: [],
    nativeLoads: [],
    nativeCalls: [],
    memory: new Map(),
    addresses: new WeakMap(),
    addressNext: 0x100000n,
    nativeReleases: [],
    win: options.win ?? {},
    mac: options.mac ?? {},
    opens: [],
    pendingOpen: undefined,
  };
  const trace = (value) => {
    assert.ok(state.trace.length < 4096);
    state.trace.push(value);
  };
  const makeEntry = (
    directory,
    content = Buffer.alloc(0),
    ino = BigInt(state.entries.size + 10),
  ) => ({
    directory,
    content: Buffer.from(content),
    ino,
    mode: directory ? 0o40700n : 0o100600n,
    uid: 1000n,
    nlink: 1n,
    symlink: false,
    real: undefined,
  });
  if (!options.missingDirectories) {
    state.entries.set(root, makeEntry(true));
    state.entries.set(run, makeEntry(true));
  }
  const oldPath = path.join(run, "ide-bridge.lock");
  state.entries.set(oldPath, makeEntry(false, Buffer.from("old-unknown-record")));
  const oldOther = path.join(run, "ide-bridge-old.json");
  state.entries.set(oldOther, makeEntry(false, Buffer.from("old-malformed-record")));
  const oldBytes = Buffer.from(state.entries.get(oldPath).content);
  const facts = (entry) =>
    objectFacts({
      directory: entry.directory,
      symlink: entry.symlink,
      ino: entry.ino,
      uid: entry.uid,
      mode: entry.mode,
      nlink: entry.nlink,
      size: BigInt(entry.content.length),
    });
  const ownedPath = (file) => {
    assert.equal(state.finalizing, false, "new product IO after fixture finalization");
    assert.equal(typeof file, "string");
    assert.ok(
      file === root ||
        file === run ||
        /^ide-bridge-[0-9a-f-]{36}\.json$/u.test(path.basename(file)),
    );
    assert.ok(file === root || path.dirname(file) === run || file === run);
    if (file === oldPath || file === oldOther) deny("historical record read/mutation");
    return file;
  };
  const timer = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 30000);
    assert.ok(state.timers.size < 128);
    const key = ++state.timerId;
    state.timers.set(key, { at: state.now + delay, callback });
    return key;
  };
  const advance = async (milliseconds) => {
    const target = state.now + milliseconds;
    let callbacks = 0;
    for (;;) {
      const next = [...state.timers.entries()]
        .filter(([, value]) => value.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) break;
      assert.ok(++callbacks <= 128);
      state.now = next[1].at;
      state.timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    state.now = target;
    await flush();
  };
  class OwnedDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [state.now] : args));
    }
    static now() {
      return state.now;
    }
  }
  class MemoryFileHandle extends EventEmitter {
    constructor(file, entry) {
      super();
      this.path = file;
      this.entry = entry;
      this.fd = 100 + state.files.length;
      this.originalFd = this.fd;
      this.io = new Set();
      this.closeCalls = 0;
      this.firstClose = deferred();
      this.closeRequested = false;
      this.physicalResult = "pending";
      state.files.push(this);
    }
    stat(statOptions) {
      assert.equal(statOptions.bigint, true);
      return this.operation("stat", () => facts(this.entry));
    }
    read(buffer, offset, length, position) {
      assert.ok(Buffer.isBuffer(buffer));
      assert.ok(Number.isSafeInteger(position) && position >= 0);
      assert.ok(offset >= 0 && length >= 0 && offset + length <= buffer.length);
      return this.operation("read", () => {
        const bytesRead = Math.min(length, Math.max(0, this.entry.content.length - position));
        this.entry.content.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead, buffer };
      });
    }
    write(buffer, offset, length, position) {
      assert.ok(Buffer.isBuffer(buffer) && position >= 0 && length > 0);
      assert.ok(offset >= 0 && offset + length <= buffer.length && position + length <= 4096);
      const bytesWritten = Math.min(length, options.partialWrite ?? length);
      const copied = Buffer.from(buffer.subarray(offset, offset + bytesWritten));
      return this.operation(
        "write",
        () => {
          const content = Buffer.alloc(
            Math.max(this.entry.content.length, position + bytesWritten),
          );
          this.entry.content.copy(content);
          copied.copy(content, position);
          this.entry.content = content;
          return { bytesWritten, buffer };
        },
        options.holdWrite,
      );
    }
    sync() {
      return this.operation("sync", () => undefined, options.holdSync);
    }
    operation(kind, action, held = false) {
      ownedPath(this.path);
      if (this.fd === -1)
        return Promise.reject(Object.assign(new Error("owned file closed"), { code: "EBADF" }));
      const waiting = deferred(),
        operation = { kind, waiting, action };
      this.io.add(operation);
      trace("file-" + kind);
      if (!held) waiting.resolve();
      return waiting.promise.then(action).finally(() => {
        this.io.delete(operation);
        if (this.closeRequested && this.io.size === 0) this.fd = -1;
      });
    }
    finishIo(kind, error) {
      for (const operation of [...this.io])
        if (operation.kind === kind) {
          if (error) operation.waiting.reject(error);
          else operation.waiting.resolve();
        }
    }
    close() {
      this.closeCalls++;
      trace("file-close-request");
      // Match Node22: fd=-1 can make a SECOND close resolve while FIRST is still unknown.
      if (this.fd === -1) return Promise.resolve();
      if (this.closeRequested) return this.firstClose.promise;
      this.closeRequested = true;
      if (this.io.size === 0) this.fd = -1;
      this.emit("close");
      return this.firstClose.promise;
    }
    completeClose(error) {
      assert.ok(this.closeRequested && this.io.size === 0);
      assert.equal(this.physicalResult, "pending");
      this.fd = -1;
      this.physicalResult = error ? "rejected" : "resolved";
      if (error) this.firstClose.reject(error);
      else this.firstClose.resolve();
    }
  }
  const fs = {
    lstat: async (file, statOptions) => {
      ownedPath(file);
      assert.equal(statOptions.bigint, true);
      trace("lstat:" + file);
      const entry = state.entries.get(file);
      if (!entry) throw missing();
      return facts(entry);
    },
    realpath: async (file) => {
      ownedPath(file);
      trace("realpath:" + file);
      const entry = state.entries.get(file);
      if (!entry) throw missing();
      return entry.real ?? file;
    },
    mkdir: async (file, mkdirOptions) => {
      ownedPath(file);
      assert.ok(file === root || file === run);
      assert.equal(mkdirOptions.mode, 0o700);
      assert.equal(mkdirOptions.recursive, true);
      trace("mkdir:" + file);
      if (!state.entries.has(file)) state.entries.set(file, makeEntry(true));
    },
    open: async (file, flags, mode) => {
      ownedPath(file);
      assert.equal(flags, "wx+");
      assert.equal(mode, 0o600);
      state.opens.push(file);
      trace("open-wx");
      if (state.entries.has(file))
        throw Object.assign(new Error("owned wx collision"), { code: "EEXIST" });
      const entry = makeEntry(false);
      state.entries.set(file, entry);
      const handle = new MemoryFileHandle(file, entry);
      if (options.holdOpen) {
        state.pendingOpen = { waiting: deferred(), handle };
        return state.pendingOpen.waiting.promise;
      }
      return handle;
    },
    unlink: denied("product unlink"),
    rename: denied("product rename"),
    rm: denied("product rm"),
    rmdir: denied("product rmdir"),
    chmod: denied("product chmod"),
    chown: denied("product chown"),
    readFile: denied("product readFile"),
    writeFile: denied("product writeFile"),
    appendFile: denied("product appendFile"),
  };

  const region = (buffer, kind = "buffer") => {
    assert.ok(Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= 8192);
    assert.ok(state.memory.size < 128);
    const base = state.addressNext;
    state.addressNext += BigInt(buffer.length + 4096);
    state.memory.set(base, { buffer, kind, released: false });
    state.addresses.set(buffer, base);
    return base;
  };
  const address = (pointer) => {
    if (typeof pointer === "bigint") return pointer;
    assert.ok(Buffer.isBuffer(pointer));
    return state.addresses.get(pointer) ?? region(pointer);
  };
  const bytesAt = (pointer, offset, count) => {
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && count > 0);
    if (Buffer.isBuffer(pointer)) {
      assert.ok(offset + count <= pointer.length);
      return pointer.subarray(offset, offset + count);
    }
    assert.equal(typeof pointer, "bigint");
    for (const [base, entry] of state.memory) {
      const displacement = pointer - base + BigInt(offset);
      if (displacement < 0n || displacement + BigInt(count) > BigInt(entry.buffer.length)) continue;
      assert.equal(entry.released, false, "read of freed native substitute memory");
      return entry.buffer.subarray(Number(displacement), Number(displacement) + count);
    }
    return deny("unowned native pointer");
  };
  const putPointer = (target, pointer) => bytesAt(target, 0, 8).writeBigUInt64LE(pointer ?? 0n);
  const putUint32 = (target, number) => bytesAt(target, 0, 4).writeUInt32LE(number);
  const bindings = new Set(
    (
      "GetFileAttributesW CloseHandle GetLastError FormatMessageW GetStdHandle CreatePipe " +
      "SetHandleInformation CreateProcessAsUserW ReadFile PeekNamedPipe WaitForSingleObject GetExitCodeProcess " +
      "CreateJobObjectW SetInformationJobObject AssignProcessToJobObject ResumeThread TerminateProcess " +
      "TerminateJobObject LocalAlloc LocalFree GetTempPathW SetEnvironmentVariableW SetConsoleCtrlHandler " +
      "CreateFileW LockFileEx UnlockFileEx OpenProcess OpenProcessToken ConvertStringSidToSidW CreateWellKnownSid " +
      "IsValidSid CheckTokenMembership GetLengthSid CopySid GetTokenInformation SetTokenInformation CreateRestrictedToken " +
      "SetEntriesInAclW SetNamedSecurityInfoW GetNamedSecurityInfoW"
    ).split(" "),
  );
  const nativeCall = (name, args) => {
    assert.ok(state.nativeCalls.length < 128);
    state.nativeCalls.push(name);
    switch (name) {
      case "GetFileAttributesW":
        assert.ok(args[0] === root || args[0].startsWith(run + path.sep));
        return state.win.attributes ?? (state.win.directory ? 0x10 : 0x80);
      case "GetLastError":
        return state.lastError ?? 5;
      case "OpenProcess":
        assert.deepEqual(args, [0x400, 0, 777]);
        return 100n;
      case "OpenProcessToken":
        assert.equal(args[0], 100n);
        assert.equal(args[1], 8);
        putPointer(args[2], 200n);
        return 1;
      case "GetTokenInformation": {
        const [token, kind, output, length, needed] = args;
        assert.equal(token, 200n);
        assert.equal(kind, 1);
        const wanted = state.win.tokenSize ?? 16 + userSid.length;
        putUint32(needed, wanted);
        if (output === null) {
          assert.equal(length, 0);
          state.lastError = 122;
          return 0;
        }
        assert.ok(Buffer.isBuffer(output) && output.length === wanted && length === wanted);
        const base = address(output);
        putPointer(output, base + BigInt(state.win.sidDisplacement ?? 16));
        userSid.copy(output, 16);
        return 1;
      }
      case "IsValidSid":
        bytesAt(args[0], 0, 8);
        return state.win.invalidSid ? 0 : 1;
      case "GetNamedSecurityInfoW": {
        const [file, object, information, owner, group, dacl, sacl, descriptor] = args;
        assert.ok(file === root || file.startsWith(run + path.sep));
        assert.equal(object, 1);
        assert.equal(information, 5);
        const acl = state.win.acl ?? daclReply([{ who: userSid }]);
        assert.ok(acl.length <= 2048);
        const buffer = Buffer.alloc(4096),
          base = region(buffer, "LocalFree");
        (state.win.owner ?? userSid).copy(buffer, 16);
        acl.copy(buffer, 96);
        putPointer(descriptor, base);
        putPointer(owner, base + 16n);
        putPointer(group, null);
        putPointer(sacl, null);
        putPointer(dacl, state.win.nullDacl ? null : base + 96n);
        return state.win.securityError ?? 0;
      }
      case "CloseHandle":
        assert.ok(args[0] === 100n || args[0] === 200n);
        assert.ok(!state.nativeReleases.includes("handle:" + args[0]));
        state.nativeReleases.push("handle:" + args[0]);
        if (state.win.closeFailure) state.lastError = 5;
        return state.win.closeFailure ? 0 : 1;
      case "LocalFree": {
        const allocation = state.memory.get(args[0]);
        assert.ok(allocation && allocation.kind === "LocalFree" && !allocation.released);
        state.nativeReleases.push("descriptor:" + args[0]);
        if (state.win.localFreeFailure) {
          state.lastError = 5;
          return args[0];
        }
        allocation.released = true;
        return null;
      }
      default:
        return deny("native invocation " + name);
    }
  };
  const koffi = {
    pointer: (type) => {
      if (type !== null && typeof type === "object") {
        assert.ok(
          (type.name === "CODANT_STARTUPINFOW" && type.size === 104) ||
            (type.name === "CODANT_PROCESS_INFORMATION" && type.size === 24),
        );
        return "*" + type.name;
      }
      assert.ok(type === "void" || type === "uint8" || type === "uint32" || type === "*void");
      return "*" + type;
    },
    struct: (name) => {
      assert.ok(name === "CODANT_STARTUPINFOW" || name === "CODANT_PROCESS_INFORMATION");
      return { size: name === "CODANT_STARTUPINFOW" ? 104 : 24, name };
    },
    alloc: (type, count) => {
      assert.equal(count, 1);
      assert.ok(type === "*void" || type === "uint32");
      return region(Buffer.alloc(type === "uint32" ? 4 : 8), "koffi");
    },
    free: (pointer) => {
      const allocation = state.memory.get(pointer);
      assert.ok(allocation && allocation.kind === "koffi" && !allocation.released);
      allocation.released = true;
      state.nativeReleases.push("slot:" + pointer);
    },
    address,
    decode: (pointer, offsetOrType, maybeType) => {
      const offset = typeof offsetOrType === "number" ? offsetOrType : 0;
      const type = maybeType ?? offsetOrType;
      if (type === "*void") return bytesAt(pointer, offset, 8).readBigUInt64LE();
      if (type === "uint8") return bytesAt(pointer, offset, 1).readUInt8();
      if (type === "uint16") return bytesAt(pointer, offset, 2).readUInt16LE();
      if (type === "uint32") return bytesAt(pointer, offset, 4).readUInt32LE();
      return deny("unknown native decode type");
    },
    encode: denied("unneeded product native encode"),
    load: (library) => {
      assert.ok(["kernel32.dll", "advapi32.dll", "/usr/lib/libSystem.B.dylib"].includes(library));
      state.nativeLoads.push(library);
      return {
        func: (...arguments_) => {
          if (library !== "/usr/lib/libSystem.B.dylib") {
            const [convention, name, , signature] = arguments_;
            assert.equal(convention, "__stdcall");
            assert.ok(bindings.has(name) && Array.isArray(signature));
            return (...args) => nativeCall(name, args);
          }
          const [name, result, signature] = arguments_;
          assert.ok(name === "getattrlist" || name === "fgetattrlist");
          assert.equal(result, "int");
          assert.deepEqual(Array.from(signature), [
            name === "getattrlist" ? "str" : "int",
            "*void",
            "*void",
            "size_t",
            "uint32",
          ]);
          return (target, list, output, length, nativeOptions) => {
            assert.ok(Buffer.isBuffer(list) && list.length === 24);
            assert.equal(list.readUInt16LE(0), 5);
            assert.equal(list.readUInt16LE(2), 0);
            assert.equal(list.readUInt32LE(12), 0);
            assert.equal(list.readUInt32LE(16), 0);
            assert.equal(list.readUInt32LE(20), 0);
            assert.equal(nativeOptions, name === "getattrlist" ? 13 : 12);
            if (name === "fgetattrlist") assert.ok(Number.isSafeInteger(target) && target >= 0);
            else assert.ok(target === root || target.startsWith(run + path.sep));
            const volume = list.readUInt32LE(8) !== 0;
            assert.equal(list.readUInt32LE(4), volume ? 0x80000000 : 0x80400000);
            assert.equal(list.readUInt32LE(8), volume ? 0xc0024000 : 0);
            assert.equal(length, volume ? 100 : 8192);
            assert.equal(output.length, length);
            state.nativeCalls.push(name + (volume ? ":volume" : ":acl"));
            if (state.mac.queryFailure) return -1;
            const response = volume ? volumeReply(state.mac.volume) : aclReply(state.mac.acl);
            assert.ok(response.length <= output.length);
            response.copy(output);
            return 0;
          };
        },
      };
    },
  };

  class MemorySocket extends EventEmitter {
    constructor(socketOptions = { allowHalfOpen: true }) {
      super();
      assert.equal(socketOptions.allowHalfOpen, true);
      assert.ok(state.sockets.length < 16);
      this.writes = [];
      this.destroyed = false;
      this.closeRequested = false;
      this.physical = false;
      this.connected = false;
      this.pendingConnect = false;
      this.paused = false;
      this.timeout = undefined;
      state.sockets.push(this);
    }
    connect(connectOptions) {
      assert.deepEqual(Object.keys(connectOptions), ["path"]);
      assert.equal(connectOptions.path, path.join(run, "daemon.sock"));
      this.pendingConnect = true;
      trace("socket-connect-request");
      return this;
    }
    connectNow() {
      assert.ok(this.pendingConnect && !this.physical);
      this.connected = true;
      this.pendingConnect = false;
      this.emit("connect");
    }
    write(data, callback) {
      assert.ok(typeof data === "string" || Buffer.isBuffer(data));
      assert.equal(typeof callback, "function");
      assert.ok(this.writes.length < 16);
      const bytes = Buffer.from(data);
      assert.ok(bytes.length <= 65537);
      this.writes.push({ bytes, callback, done: false });
      trace("socket-write");
      return true;
    }
    finishWrite(index, error) {
      const write = this.writes[index];
      assert.ok(write && !write.done);
      write.done = true;
      write.callback(error);
    }
    data(value) {
      this.emit("data", Buffer.from(value));
    }
    destroy() {
      this.destroyed = true;
      this.closeRequested = true;
      trace("socket-destroy-request");
      return this;
    }
    end() {
      this.closeRequested = true;
      trace("socket-end-request");
      return this;
    }
    pause() {
      this.paused = true;
      return this;
    }
    resume() {
      this.paused = false;
      return this;
    }
    setTimeout(milliseconds, callback) {
      assert.ok(milliseconds === 0 || milliseconds === 5000);
      this.timeout = { milliseconds, callback };
      return this;
    }
    physicalClose() {
      assert.equal(this.physical, false);
      this.physical = true;
      this.pendingConnect = false;
      this.emit("close", false);
    }
  }
  class MemoryServer extends EventEmitter {
    constructor(serverOptions) {
      super();
      assert.equal(serverOptions.maxHeaderSize, 8192);
      this.listenOptions = undefined;
      this.listenCallback = undefined;
      this.closeRequested = false;
      this.physical = false;
      this.port = undefined;
      state.servers.push(this);
    }
    listen(listenOptions, callback) {
      assert.equal(listenOptions.host, "127.0.0.1");
      assert.equal(listenOptions.exclusive, true);
      assert.ok(
        Number.isSafeInteger(listenOptions.port) &&
          listenOptions.port >= 0 &&
          listenOptions.port <= 65535,
      );
      this.listenOptions = { ...listenOptions };
      this.listenCallback = callback;
      trace("http-listen-request");
      return this;
    }
    listenNow(port = 41337) {
      assert.equal(typeof this.listenCallback, "function");
      this.port = port;
      this.listenCallback();
    }
    address() {
      return this.port === undefined
        ? null
        : { address: "127.0.0.1", family: "IPv4", port: this.port };
    }
    close() {
      this.closeRequested = true;
      trace("http-close-request");
      return this;
    }
    physicalClose() {
      assert.equal(this.physical, false);
      this.physical = true;
      this.emit("close");
    }
  }
  class MemoryWebSocketServer extends EventEmitter {
    constructor(serverOptions) {
      super();
      assert.deepEqual(
        { ...serverOptions },
        {
          noServer: true,
          clientTracking: true,
          maxPayload: 65536,
          perMessageDeflate: false,
          autoPong: false,
        },
      );
      this.closeRequested = false;
      this.physical = false;
      state.wss.push(this);
    }
    close() {
      this.closeRequested = true;
      trace("wss-close-request");
    }
    physicalClose() {
      assert.equal(this.physical, false);
      this.physical = true;
      this.emit("close");
    }
    handleUpgrade() {
      return deny("S4 business WebSocket upgrade; real relay reserved for S5 groups");
    }
  }
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      TextEncoder,
      URL,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      AbortController,
      AbortSignal,
      Date: OwnedDate,
      setTimeout: timer,
      clearTimeout: (key) => state.timers.delete(key),
      setInterval: denied("product interval"),
      fetch: denied("product network"),
      console: { log: denied("product log"), error: denied("product log") },
      process: Object.freeze({
        platform,
        arch: options.arch ?? "x64",
        pid: 777,
        env: Object.freeze({}),
        cwd: () => root,
        getuid: () => 1000,
        kill: denied("product kill"),
        exit: denied("product exit"),
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    id = (name) => new URL(name, packageRoot).href;
  const synthetic = (name, exports) => {
    const unit = new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context, identifier: name },
    );
    modules.set(name, unit);
  };
  synthetic("node:path", {
    win32,
    sep: path.sep,
    isAbsolute: path.isAbsolute,
    join: path.join,
    resolve: path.resolve,
  });
  synthetic("node:os", { homedir: () => root });
  synthetic("node:crypto", {
    createHash,
    timingSafeEqual,
    randomUUID: () => {
      state.uuidCount++;
      return options.uuidQueue?.[state.uuidCount - 1] ?? uuid(state.uuidCount);
    },
    randomBytes: (length) => {
      assert.equal(length, 32);
      state.tokenCount++;
      return Buffer.alloc(32, state.tokenCount);
    },
  });
  synthetic("node:fs/promises", fs);
  synthetic("node:net", { Socket: MemorySocket });
  synthetic("node:http", { createServer: (serverOptions) => new MemoryServer(serverOptions) });
  synthetic("ws", { WebSocketServer: MemoryWebSocketServer });
  synthetic("zod", { z });
  synthetic("node:module", {
    createRequire: (url) => {
      assert.equal(url, id("core/src/native-koffi.ts"));
      return (name) => (name === "koffi" ? koffi : deny("product require " + name));
    },
  });
  const schemaAliases = new Map([
    ["@codant/core/desktop/grant-schema", id("core/src/desktop/grant-schema.ts")],
    ["@codant/core/model-request-log", id("core/src/model/request-log.ts")],
    ["@codant/core/file-suggestion", id("core/src/context/file-suggestion-schema.ts")],
    ["@codant/core/file-attachment", id("core/src/context/file-attachment-schema.ts")],
    ["@codant/core/memory-usage", id("core/src/context/memory-usage-schema.ts")],
    ["@codant/core/command-rules/schema", id("core/src/sandbox/command-rule-schema.ts")],
    ["@codant/core/task-history", id("core/src/context/task-history-schema.ts")],
    ["@codant/core/task-change", id("core/src/context/task-change-schema.ts")],
    ["@codant/core/history-attachment", id("core/src/context/history-attachment-schema.ts")],
    ["@codant/core/workspace-diff", id("core/src/context/workspace-diff-schema.ts")],
  ]);
  const linker = (specifier, parent) => {
    const schema = schemaAliases.get(specifier);
    const target =
      schema ??
      (specifier === "@codant/core/platform"
        ? id("core/src/platform.ts")
        : specifier.startsWith(".")
          ? new URL(specifier.replace(/\.js$/u, ".ts"), parent.identifier).href
          : specifier);
    return modules.get(target) ?? deny("unknown product import " + specifier);
  };
  const load = async (name) => {
    const unit = modules.get(id(name));
    assert.ok(unit);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate();
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  for (const [identifier, source] of code)
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        initializeImportMeta: (meta) => {
          meta.url = identifier;
        },
        importModuleDynamically: async (specifier, parent) => {
          if (
            parent.identifier !== id("core/src/platform.ts") ||
            !["./runtime-privacy-darwin.js", "./runtime-privacy-win32.js"].includes(specifier)
          )
            return deny("unknown product dynamic import " + specifier);
          const target = new URL(specifier.replace(/\.js$/u, ".ts"), parent.identifier);
          const name = Object.keys(pins).find((candidate) => id(candidate) === target.href);
          assert.ok(name);
          await load(name);
          return modules.get(target.href);
        },
      }),
    );
  const finishMemory = async () => {
    state.finalizing = true;
    if (state.pendingOpen) state.pendingOpen.waiting.resolve(state.pendingOpen.handle);
    for (const file of state.files)
      for (const operation of file.io)
        operation.waiting.reject(new Error("owned fixture finalization"));
    await flush();
    for (const file of state.files)
      if (file.closeRequested && file.physicalResult === "pending" && file.io.size === 0)
        file.completeClose();
    for (const socket of state.sockets) {
      for (let i = 0; i < socket.writes.length; i++)
        if (!socket.writes[i].done) socket.finishWrite(i, new Error("owned fixture finalization"));
      if (!socket.physical) socket.physicalClose();
    }
    for (const server of [...state.servers, ...state.wss])
      if (!server.physical) server.physicalClose();
    await flush();
    for (const file of state.files)
      if (file.closeRequested && file.physicalResult === "pending" && file.io.size === 0)
        file.completeClose();
    await flush();
    state.timers.clear();
    assert.deepEqual(state.entries.get(oldPath).content, oldBytes);
    // Only bookkeeping for this fixture's synthetic allocations; never native free or FS cleanup.
    state.memory.clear();
  };
  return {
    state,
    root,
    run,
    oldPath,
    load,
    advance,
    MemorySocket,
    makeEntry,
    finishMemory,
    completeOpen: () => {
      assert.ok(state.pendingOpen);
      state.pendingOpen.waiting.resolve(state.pendingOpen.handle);
    },
    replace: (file, content) => {
      const entry = makeEntry(false, Buffer.from(content), 9999n);
      state.entries.set(file, entry);
      return entry;
    },
  };
}

async function withFixture(options, action) {
  const fx = await fixture(options);
  try {
    await action(fx);
  } finally {
    await fx.finishMemory();
  }
}
async function driveControl(fx, options = {}) {
  await flush();
  const socket = fx.state.sockets[0];
  assert.ok(socket && socket.pendingConnect);
  socket.connectNow();
  const first = JSON.parse(socket.writes[0].bytes.toString());
  assert.equal(first.jsonrpc, "2.0");
  assert.equal(typeof first.id, "string");
  assert.equal(first.method, "daemon/initialize");
  assert.equal(first.params.protocolVersion, "0.11");
  socket.data(
    JSON.stringify({ jsonrpc: "2.0", method: "session/event", params: { text: "消息" } }) + "\n",
  );
  socket.data(
    JSON.stringify({
      jsonrpc: "2.0",
      id: first.id,
      result: {
        protocolVersion: "0.11",
        serverVersion: "owned",
        instanceId: "daemon-owned",
        capabilities: ["daemon/ping"],
      },
    }) + "\n",
  );
  assert.equal(socket.writes.length, 2);
  const second = JSON.parse(socket.writes[1].bytes.toString());
  assert.equal(second.method, "daemon/ping");
  assert.equal(typeof second.id, "string");
  assert.notEqual(first.id, second.id);
  socket.data(
    JSON.stringify({
      jsonrpc: "2.0",
      id: second.id,
      result: { instanceId: options.pingInstance ?? "daemon-owned" },
    }) + "\n",
  );
  if (!options.holdCallbacks) {
    socket.finishWrite(0);
    socket.finishWrite(1);
  }
  await flush();
  return socket;
}
async function startReady(fx, options = {}) {
  const entry = await fx.load("api/src/ide-bridge.ts");
  const starting = observe(entry.startIdeBridge({ dataDirectory: fx.root, ...options }));
  const socket = await driveControl(fx, { holdCallbacks: true });
  assert.equal(starting.phase, "pending");
  assert.equal(fx.state.servers[0].listenOptions, undefined);
  socket.finishWrite(0);
  socket.finishWrite(1);
  await flush();
  assert.ok(fx.state.servers[0].listenOptions);
  assert.equal(starting.phase, "pending");
  fx.state.servers[0].listenNow(options.port ?? 41337);
  const bridge = await phase(starting, "resolved");
  assert.equal(bridge.instanceId, "daemon-owned");
  assert.ok(bridge.discoveryPath.endsWith(uuid(1) + ".json"));
  assert.equal(fx.state.sockets.length, 1);
  assert.equal(socket.physical, false);
  assert.equal(fx.state.timers.size, 0);
  return { bridge, socket, entry };
}

test("DDD28 S4 A: actual platform facts, bounded Win32 DACL and Darwin volume/ACL", async () => {
  await withFixture({}, async (fx) => {
    const { assertPrivateRuntimePath } = await fx.load("core/src/platform.ts");
    await assertPrivateRuntimePath(fx.root, objectFacts({ directory: true }));
    await assertPrivateRuntimePath(posix.join(fx.run, uuid(1) + ".json"), objectFacts(), 100);
    for (const facts of [
      objectFacts({ uid: 1001n }),
      objectFacts({ mode: 0o100644n }),
      objectFacts({ symlink: true }),
      objectFacts({ special: true }),
      objectFacts({ nlink: 2n }),
    ])
      await assert.rejects(assertPrivateRuntimePath(fx.root, facts), /Runtime privacy/u);
    await assert.rejects(assertPrivateRuntimePath("relative", objectFacts()), /Runtime privacy/u);
    await assert.rejects(assertPrivateRuntimePath(fx.root, objectFacts(), -1), /Runtime privacy/u);
    assert.equal(fx.state.nativeLoads.length, 0);
  });

  const badExtent = daclReply([{ who: userSid }]);
  badExtent.writeUInt16LE(2, 4);
  const winCases = [
    {
      win: {
        directory: true,
        acl: daclReply([{ who: userSid }, { who: systemSid }, { who: adminSid }]),
      },
      ok: true,
    },
    { win: { acl: daclReply([{ who: foreignSid, rights: 1 }]) }, error: /sensitive access/u },
    {
      win: { directory: true, acl: daclReply([{ who: foreignSid, rights: 2, flags: 9 }]) },
      error: /sensitive access/u,
    },
    {
      win: {
        acl: daclReply([
          { who: foreignSid, rights: 1, type: 1 },
          { who: foreignSid, rights: 1 },
        ]),
      },
      error: /sensitive access/u,
    },
    { win: { owner: foreignSid }, error: /another user/u },
    { win: { nullDacl: true }, error: /missing original owner or required DACL/u },
    { win: { acl: daclReply([]) }, error: /missing or invalid DACL/u },
    { win: { acl: daclReply([{ type: 5 }]) }, error: /unsupported or malformed ACE/u },
    { win: { acl: badExtent }, error: /truncated ACE header/u },
    { win: { attributes: 0x400 }, error: /reparse point/u },
    { win: { sidDisplacement: 8 }, error: /outside its original buffer/u },
    { win: { localFreeFailure: true }, error: /LocalFree/u },
    { win: { closeFailure: true }, error: /resource release failed/u },
  ];
  for (const scenario of winCases)
    await withFixture({ platform: "win32", win: scenario.win }, async (fx) => {
      const { assertPrivateRuntimePath } = await fx.load("core/src/platform.ts");
      const operation = assertPrivateRuntimePath(
        fx.root,
        objectFacts({ directory: !!scenario.win.directory }),
      );
      if (scenario.ok) await operation;
      else await assert.rejects(operation, scenario.error);
      assert.ok(
        fx.state.nativeCalls.every((name) =>
          [
            "GetFileAttributesW",
            "OpenProcess",
            "OpenProcessToken",
            "GetTokenInformation",
            "GetLastError",
            "IsValidSid",
            "GetNamedSecurityInfoW",
            "LocalFree",
            "CloseHandle",
          ].includes(name),
        ),
      );
      assert.equal(new Set(fx.state.nativeReleases).size, fx.state.nativeReleases.length);
      if (fx.state.nativeCalls.includes("GetNamedSecurityInfoW")) {
        assert.equal(
          fx.state.nativeReleases.filter((value) => value.startsWith("slot:")).length,
          7,
        );
        assert.equal(
          fx.state.nativeReleases.filter((value) => value.startsWith("handle:")).length,
          2,
        );
        assert.equal(
          fx.state.nativeReleases.filter((value) => value.startsWith("descriptor:")).length,
          1,
        );
      }
    });
  await withFixture({ platform: "win32" }, async (fx) => {
    const { assertPrivateRuntimePath } = await fx.load("core/src/platform.ts");
    await assert.rejects(
      assertPrivateRuntimePath("\\\\server\\shared\\record.json", objectFacts()),
      /shared/u,
    );
    assert.equal(fx.state.nativeLoads.length, 0);
  });

  const macCases = [
    { mac: {}, ok: true },
    { mac: { acl: { noAcl: false, aceFlags: 2, flags: 0x20000 } }, ok: true },
    { mac: { acl: { count: 0xffffffff } }, ok: true },
    { mac: { volume: { mount: 0x201000 } }, error: /ownership/u },
    { mac: { volume: { validFormat: 0 } }, error: /ownership/u },
    { mac: { volume: { format: 0x400000 } }, error: /ownership/u },
    { mac: { volume: { interfaces: 0 } }, error: /ACL support/u },
    { mac: { volume: { reported: 99 } }, error: /volume attribute/u },
    { mac: { acl: { noAcl: false, aceFlags: 1 } }, error: /may grant/u },
    { mac: { acl: { noAcl: false, flags: 1 } }, error: /unsupported file security/u },
    { mac: { acl: { count: 129 } }, error: /unsupported file security/u },
    { mac: { acl: { offset: -1 } }, error: /invalid ACL reference/u },
    { mac: { acl: { reported: 9000 } }, error: /truncated Darwin/u },
    { mac: { queryFailure: true }, error: /query failed/u },
  ];
  for (const scenario of macCases)
    await withFixture({ platform: "darwin", mac: scenario.mac }, async (fx) => {
      const { assertPrivateRuntimePath } = await fx.load("core/src/platform.ts");
      const operation = assertPrivateRuntimePath(fx.root, objectFacts({ directory: true }), 77);
      if (scenario.ok) await operation;
      else await assert.rejects(operation, scenario.error);
      assert.deepEqual(fx.state.nativeLoads, ["/usr/lib/libSystem.B.dylib"]);
      if (scenario.mac.volume || scenario.mac.queryFailure)
        assert.equal(fx.state.nativeCalls.length, 1);
      else assert.deepEqual(fx.state.nativeCalls, ["fgetattrlist:volume", "fgetattrlist:acl"]);
    });
});

test("DDD28 S4 B: retained original wx record, collisions, replacement and FIRST FD close", async () => {
  await withFixture({ partialWrite: 17, missingDirectories: true }, async (fx) => {
    const { IdeDiscovery } = await fx.load("api/src/ide-discovery.ts");
    const discovery = new IdeDiscovery(fx.root);
    await discovery.reserve();
    await discovery.publish(41337, "daemon-owned");
    const file = fx.state.files[0],
      original = Buffer.from(file.entry.content);
    const record = JSON.parse(original.toString());
    assert.equal(record.version, 1);
    assert.equal(record.instanceId, "daemon-owned");
    assert.equal(record.nonce, uuid(1));
    assert.equal(record.token.length, 64);
    assert.ok(original.length <= 4096);
    assert.equal(record.pid, 777);
    assert.equal(discovery.path, posix.join(fx.run, "ide-bridge-" + uuid(1) + ".json"));
    assert.ok(fx.state.trace.includes("mkdir:" + fx.root));
    assert.ok(fx.state.trace.includes("mkdir:" + fx.run));
    const originalRelease = discovery.release(),
      releasing = observe(originalRelease);
    assert.equal(discovery.physicallyClosed, false);
    await phase(releasing, "pending");
    assert.equal(file.closeCalls, 1);
    assert.equal(file.fd, -1);
    assert.equal(discovery.release(), originalRelease);
    // The primitive's later successful close cannot replace the FIRST pending Promise.
    await file.close();
    await phase(releasing, "pending");
    assert.equal(discovery.physicallyClosed, false);
    file.completeClose();
    await phase(releasing, "resolved");
    assert.equal(discovery.physicallyClosed, true);
    assert.deepEqual(fx.state.entries.get(discovery.path).content, original);
    const later = new IdeDiscovery(fx.root);
    await later.reserve();
    await later.publish(41338, "daemon-owned");
    assert.notEqual(later.path, discovery.path);
    const laterReleasing = observe(later.release());
    await phase(laterReleasing, "pending");
    fx.state.files[1].completeClose();
    await phase(laterReleasing, "resolved");
    assert.deepEqual(fx.state.entries.get(discovery.path).content, original);
    assert.equal(fx.state.opens.length, 2);
  });

  await withFixture({ uuidQueue: [uuid(1)] }, async (fx) => {
    const { IdeDiscovery } = await fx.load("api/src/ide-discovery.ts");
    const collisionPath = posix.join(fx.run, "ide-bridge-" + uuid(1) + ".json");
    const collision = fx.makeEntry(false, Buffer.from("unknown-collision"));
    fx.state.entries.set(collisionPath, collision);
    const discovery = new IdeDiscovery(fx.root);
    await assert.rejects(discovery.reserve(), /wx collision/u);
    assert.equal(fx.state.uuidCount, 1);
    assert.equal(fx.state.opens.length, 1);
    assert.equal(fx.state.files.length, 0);
    assert.equal(collision.content.toString(), "unknown-collision");
    const releasing = observe(discovery.release());
    assert.equal(discovery.physicallyClosed, false);
    await phase(releasing, "rejected");
    assert.equal(discovery.physicallyClosed, true);
    assert.equal(collision.content.toString(), "unknown-collision");
  });

  await withFixture({}, async (fx) => {
    const { IdeDiscovery } = await fx.load("api/src/ide-discovery.ts");
    const discovery = new IdeDiscovery(fx.root);
    await discovery.reserve();
    await discovery.publish(41337, "daemon-owned");
    const file = fx.state.files[0],
      original = Buffer.from(file.entry.content);
    const replacement = fx.replace(discovery.path, "replacement-must-survive");
    const releasing = observe(discovery.release());
    await phase(releasing, "pending");
    assert.equal(file.closeCalls, 1);
    file.completeClose();
    const error = await phase(releasing, "rejected");
    assert.match(error.message, /replaced/u);
    assert.equal(discovery.physicallyClosed, true);
    assert.equal(replacement.content.toString(), "replacement-must-survive");
    assert.deepEqual(file.entry.content, original);
    assert.equal(fx.state.entries.get(discovery.path), replacement);
  });

  await withFixture({ holdOpen: true }, async (fx) => {
    const { IdeDiscovery } = await fx.load("api/src/ide-discovery.ts");
    const discovery = new IdeDiscovery(fx.root),
      reserving = observe(discovery.reserve());
    await phase(reserving, "pending");
    assert.ok(fx.state.pendingOpen);
    discovery.stop();
    const originalRelease = discovery.release(),
      releasing = observe(originalRelease);
    await phase(releasing, "pending");
    assert.equal(discovery.physicallyClosed, false);
    assert.equal(fx.state.files[0].closeCalls, 0);
    fx.completeOpen();
    await phase(reserving, "rejected");
    await phase(releasing, "pending");
    const file = fx.state.files[0];
    assert.equal(file.closeCalls, 1);
    const firstFailure = new Error("owned FIRST native close failed");
    file.completeClose(firstFailure);
    const error = await phase(releasing, "rejected");
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.includes(firstFailure));
    assert.equal(discovery.physicallyClosed, false);
    assert.equal(discovery.release(), originalRelease);
    await file.close();
    assert.equal(discovery.physicallyClosed, false);
    assert.equal(file.entry.content.length, 0);
  });

  await withFixture({ holdWrite: true, partialWrite: 7 }, async (fx) => {
    const { IdeDiscovery } = await fx.load("api/src/ide-discovery.ts");
    const discovery = new IdeDiscovery(fx.root);
    await discovery.reserve();
    const publishing = observe(discovery.publish(41337, "daemon-owned"));
    await phase(publishing, "pending");
    const file = fx.state.files[0];
    assert.ok([...file.io].some((operation) => operation.kind === "write"));
    const releasing = observe(discovery.release());
    await phase(releasing, "pending");
    assert.equal(file.closeCalls, 0);
    assert.equal(discovery.physicallyClosed, false);
    file.finishIo("write");
    await phase(publishing, "rejected");
    await phase(releasing, "pending");
    assert.equal(file.closeCalls, 1);
    file.completeClose();
    await phase(releasing, "rejected");
    assert.equal(discovery.physicallyClosed, true);
    assert.equal(file.entry.content.length, 7);
  });
});

test("DDD28 S4 C: actual typed control and entry owner retain every original startup/close fact", async () => {
  await withFixture({}, async (fx) => {
    const { bridge, socket } = await startReady(fx);
    assert.equal(fx.state.servers[0].listenOptions.port, 0);
    const closed = observe(bridge.closed),
      withdrawn = observe(bridge.closeRequested);
    const raw = new fx.MemorySocket();
    fx.state.servers[0].emit("connection", raw);
    fx.state.servers[0].emit("request", { socket: raw });
    assert.equal(raw.writes.length, 1);
    assert.match(raw.writes[0].bytes.toString(), /^HTTP\/1\.1 404/u);
    const confirming = observe(bridge.close());
    await phase(withdrawn, "resolved");
    assert.ok(raw.destroyed && socket.destroyed);
    // No callback or request alone is a physical close fact.
    await phase(closed, "pending");
    assert.equal(fx.state.files[0].closeCalls, 0);
    fx.state.servers[0].physicalClose();
    fx.state.wss[0].physicalClose();
    socket.physicalClose();
    raw.physicalClose();
    await phase(closed, "pending");
    assert.equal(
      fx.state.files[0].closeCalls,
      0,
      "pending rejection write must hold original release",
    );
    await fx.advance(2000);
    const unknown = await phase(confirming, "resolved");
    assert.equal(unknown.state, "unknown");
    const stable = unknown.confirmClose;
    for (let i = 0; i < 3; i++) {
      const next = observe(stable());
      await fx.advance(2000);
      const result = await phase(next, "resolved");
      assert.equal(result.state, "unknown");
      assert.equal(result.confirmClose, stable);
      assert.equal(fx.state.timers.size, 0);
    }
    raw.finishWrite(0);
    await phase(closed, "pending");
    const file = fx.state.files[0];
    assert.equal(file.closeCalls, 1);
    assert.equal(file.fd, -1);
    await phase(closed, "pending");
    file.completeClose();
    await phase(closed, "resolved");
    const final = await bridge.close();
    assert.equal(final.state, "closed");
    assert.equal(final.error, undefined);
    assert.ok(fx.state.entries.has(bridge.discoveryPath));
    assert.equal(fx.state.sockets.length, 2);
  });

  await withFixture({}, async (fx) => {
    const { bridge, socket } = await startReady(fx);
    const closed = observe(bridge.closed),
      withdrawn = observe(bridge.closeRequested);
    const firstCause = new Error("original control failed");
    socket.emit("error", firstCause);
    await phase(withdrawn, "resolved");
    fx.state.servers[0].emit("error", new Error("later listener error"));
    const raw = new fx.MemorySocket();
    fx.state.servers[0].emit("connection", raw);
    assert.equal(raw.destroyed, true, "control failure withdraws original admission immediately");
    const confirming = observe(bridge.close());
    await fx.advance(2000);
    const unknown = await phase(confirming, "resolved");
    assert.equal(unknown.state, "unknown");
    assert.equal(unknown.error, firstCause);
    fx.state.servers[0].physicalClose();
    fx.state.wss[0].physicalClose();
    socket.physicalClose();
    raw.physicalClose();
    await phase(closed, "pending");
    const file = fx.state.files[0];
    assert.equal(file.closeCalls, 1);
    file.completeClose(new Error("FIRST FD close failed"));
    await phase(closed, "pending");
    const reconfirming = observe(unknown.confirmClose());
    await fx.advance(2000);
    const stillUnknown = await phase(reconfirming, "resolved");
    assert.equal(stillUnknown.state, "unknown");
    assert.equal(stillUnknown.error, firstCause);
    assert.equal(stillUnknown.confirmClose, unknown.confirmClose);
    assert.equal(file.closeCalls, 1);
    assert.equal(fx.state.opens.length, 1);
  });

  await withFixture({}, async (fx) => {
    const entry = await fx.load("api/src/ide-bridge.ts");
    const starting = observe(entry.startIdeBridge({ dataDirectory: fx.root }));
    const socket = await driveControl(fx, { pingInstance: "different-daemon" });
    const error = await phase(starting, "rejected");
    assert.ok(error instanceof entry.IdeBridgeStartupError);
    assert.match(error.cause.message, /invalid frame/u);
    assert.match(error.cause.cause.message, /instance changed/u);
    assert.equal(fx.state.servers[0].listenOptions, undefined);
    const closing = error.closing,
      closed = observe(closing.closed);
    const confirming = observe(closing.close());
    await fx.advance(2000);
    assert.equal((await phase(confirming, "resolved")).state, "unknown");
    await phase(closed, "pending");
    fx.state.servers[0].physicalClose();
    fx.state.wss[0].physicalClose();
    socket.physicalClose();
    await phase(closed, "pending");
    fx.state.files[0].completeClose();
    const finalCause = await phase(closed, "rejected");
    assert.equal(finalCause, error.cause);
    assert.equal(fx.state.files[0].entry.content.length, 0);
  });

  await withFixture({}, async (fx) => {
    const entry = await fx.load("api/src/ide-bridge.ts"),
      controller = new AbortController();
    const starting = observe(
      entry.startIdeBridge({ port: 43123, dataDirectory: fx.root, signal: controller.signal }),
    );
    const socket = await driveControl(fx);
    assert.equal(fx.state.servers[0].listenOptions.port, 43123);
    assert.equal(starting.phase, "pending");
    // A pending DNS/listen continuation produces no callback; explicit stop must reject its ORIGINAL start.
    controller.abort(new Error("owned stop before listen callback"));
    const error = await phase(starting, "rejected");
    assert.ok(error instanceof entry.IdeBridgeStartupError);
    const closed = observe(error.closing.closed),
      withdrawn = observe(error.closing.closeRequested);
    await phase(withdrawn, "resolved");
    await phase(closed, "pending");
    const confirming = observe(error.closing.close());
    await fx.advance(2000);
    assert.equal((await phase(confirming, "resolved")).state, "unknown");
    assert.equal(fx.state.files[0].entry.content.length, 0);
    fx.state.servers[0].physicalClose();
    fx.state.wss[0].physicalClose();
    socket.physicalClose();
    await phase(closed, "pending");
    fx.state.files[0].completeClose();
    assert.equal(await phase(closed, "rejected"), error.cause);
    assert.equal(fx.state.opens.length, 1);
    assert.equal(fx.state.sockets.length, 1);
  });

  await withFixture({}, async (fx) => {
    const entry = await fx.load("api/src/ide-bridge.ts");
    await assert.rejects(
      entry.startIdeBridge({ port: 1.5, dataDirectory: fx.root }),
      /port must be/u,
    );
    assert.equal(fx.state.servers.length, 0);
    assert.equal(fx.state.wss.length, 0);
    assert.equal(fx.state.sockets.length, 0);
    assert.equal(fx.state.opens.length, 0);
  });
});
