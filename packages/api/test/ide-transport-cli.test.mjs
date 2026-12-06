// DDD28 S5: six NEW finite groups. ROOT alone runs FIRST after full import/IO/finally review.
// Actual pinned bridge/relay/control/discovery/platform/CLI; only external IO and daemon responses are owned memory.
// No actual network/native, child process, deletion, migration, cleanup or product-global monkey patch.
import assert from "node:assert/strict";
import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const packagesRoot = new URL("../../", import.meta.url);
const pins = {
  "api/src/ide-bridge-owner.ts": "92b2a5c0bd46ef573dcba06c9b2562d64349d165e063e358b2bcc16fc783da23",
  "api/src/ide-bridge.ts": "1833d8856fe78c4820bbec9e9d7ae90a63a2f2d6ccb5d707cb66f59b6503ec1c",
  "api/src/ide-relay.ts": "3f7e77b7661b7e1cf283c09e9ccfd56323fa8e0d6f35e8163d5ec4f274de9d8a",
  "api/src/ide-control.ts": "641b632f5dd74e752d9edeb994ce2ae66decdb3808f68c36a054aba25f10523c",
  "api/src/ide-discovery.ts": "d988f96d650a543dde1c1f1adb646a85d5031f4ec7ecbd9ff11b19c69d09498f",
  "api/src/framing.ts": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "api/src/protocol.ts": "2c06ecba253af7ae9036729a3601cbce3f7e9ec3e89fa71ca5b3330f731fa2b5",
  "api/src/protocol-initialization.ts":
    "67b727a4182cdb05acb0bdf4e91cd599f5876e6eedcc00ee0eda992148007511",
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
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "cli/src/serve-ide.ts": "537587fea88db9d403e6c04e898c2a52b2ef584208d90a80e65513a01b040374",
  "cli/src/index.ts": "69d76a266a51440875c2829ab47fc3dcecd76fb56b275078a1ba9e8829b80b92",
  "cli/src/terminal-output.ts": "7a4541f330b8ea29b0accf2f4440b1fb6198a8f941228512c2b3c41071abdf0b",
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
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value));
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const projectRequire = createRequire(import.meta.url);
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
    const url = new URL(name, packagesRoot),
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
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const observe = (promise) => {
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
};
async function settled(state, phase = "resolved") {
  await flush();
  assert.equal(state.phase, phase, "finite microtasks did not reach the expected fact");
  return phase === "resolved" ? state.value : state.error;
}

async function fixture(options = {}) {
  const state = {
    now: 0,
    uuid: 0,
    timer: 0,
    timers: new Map(),
    ipc: [],
    raw: [],
    ws: [],
    servers: [],
    wss: [],
    records: new Map(),
    handles: [],
    stdout: "",
    stderr: "",
    ensures: 0,
    timingComparisons: 0,
    dynamicImports: [],
    trace: [],
  };
  const root = "/fixture/ide",
    run = root + "/run",
    endpoint = run + "/daemon.sock";
  const trace = (value) => {
    assert.ok(state.trace.length < 8192);
    state.trace.push(value);
  };
  class OwnedStream extends EventEmitter {
    constructor(name) {
      super();
      this.name = name;
      this.frames = [];
      this.hold = false;
      this.isTTY = false;
      this.destroyed = false;
    }
    write(text, callback) {
      if (this.destroyed)
        throw Object.assign(new Error("owned destroyed output stream write"), {
          code: "ERR_STREAM_DESTROYED",
        });
      if (this.throwNext) {
        const cause = this.throwNext;
        this.throwNext = undefined;
        throw cause;
      }
      assert.ok(state[this.name].length < 32768);
      state[this.name] += String(text);
      assert.ok(this.frames.length < 32);
      this.frames.push({ text: String(text), callback, done: false });
      if (callback !== undefined) {
        assert.equal(typeof callback, "function");
        if (!this.hold) this.complete(this.frames.length - 1);
      }
      return true;
    }
    complete(index, error) {
      const frame = this.frames[index];
      assert.ok(frame);
      if (frame.done) return;
      frame.done = true;
      if (frame.callback !== undefined) frame.callback(error);
    }
    // Host stdio can _undestroy after its dummy destroy. A permanently bad channel is a separate fact.
    physicalError(error, remainDestroyed = false) {
      this.destroyed = remainDestroyed;
      this.emit("error", error);
    }
    physicalClose(remainDestroyed = false) {
      this.destroyed = remainDestroyed;
      this.emit("close");
    }
    destroy() {
      deny("host output stream destroy");
    }
    end() {
      deny("host output stream end");
    }
  }
  const proc = new EventEmitter();
  Object.assign(proc, {
    argv: ["owned-node", "codant", ...(options.argv ?? [])],
    pid: 71,
    platform: "linux",
    env: Object.freeze({ CODANT_DATA_DIR: root }),
    getuid: () => 17,
    stdin: Object.freeze({ isTTY: false }),
    stdout: new OwnedStream("stdout"),
    stderr: new OwnedStream("stderr"),
    exit: denied("process.exit"),
    kill: denied("process.kill"),
    cwd: () => "/fixture/workspace",
  });
  const timer = (callback, delay) => {
    assert.ok([2000, 5000, 30000].includes(delay), "unexpected production timeout");
    assert.ok(state.timers.size < 128);
    const handle = {
      id: ++state.timer,
      ref: true,
      unref() {
        handle.ref = false;
        return handle;
      },
    };
    state.timers.set(handle, { at: state.now + delay, callback });
    return handle;
  };
  const advance = async (milliseconds) => {
    assert.ok(milliseconds >= 0 && milliseconds <= 120000);
    const target = state.now + milliseconds;
    for (let count = 0; count < 256; count++) {
      const next = [...state.timers.entries()]
        .filter(([, value]) => value.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) {
        state.now = target;
        await flush();
        return;
      }
      state.now = next[1].at;
      state.timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    deny("unbounded owned timer loop");
  };
  class OwnedSocket extends EventEmitter {
    constructor(value) {
      const kind = typeof value === "string" ? value : "ipc";
      if (kind === "ipc") assert.deepEqual(plain(value), { allowHalfOpen: true });
      else assert.equal(kind, "http");
      super();
      this.kind = kind;
      this.writes = [];
      this.destroyed = false;
      this.destroyCalls = 0;
      this.closed = false;
      this.pauses = 0;
      this.resumes = 0;
      this.writeResult = true;
      const list = kind === "ipc" ? state.ipc : state.raw;
      assert.ok(list.length < 66);
      list.push(this);
    }
    connect(value) {
      assert.deepEqual(plain(value), { path: endpoint });
      this.connectedTo = value.path;
      trace("connect:" + this.kind);
      return this;
    }
    write(data, callback) {
      assert.equal(typeof callback, "function");
      assert.ok(this.writes.length < 128);
      const bytes = Buffer.from(data);
      assert.ok(bytes.length <= 1024 * 1024 + 1);
      const frame = { bytes, callback, done: false };
      this.writes.push(frame);
      trace("write:" + this.kind);
      if (this.throwWrite) throw this.throwWrite;
      if (this.syncWrites) this.complete(this.writes.length - 1);
      return this.writeResult;
    }
    complete(index, error) {
      const frame = this.writes[index];
      assert.ok(frame);
      if (frame.done) return;
      frame.done = true;
      frame.callback(error);
    }
    destroy() {
      this.destroyCalls++;
      this.destroyed = true;
      trace("destroy:" + this.kind);
      return this;
    }
    pause() {
      this.pauses++;
      return this;
    }
    resume() {
      this.resumes++;
      return this;
    }
    setTimeout(delay, callback) {
      assert.ok(delay === 0 || delay === 5000);
      this.timeout = delay;
      this.timeoutCallback = callback;
      return this;
    }
    physicalClose() {
      if (this.closed) return;
      this.closed = true;
      this.emit("close");
    }
    end() {
      deny("unexpected product Socket.end");
    }
  }
  class OwnedWs extends EventEmitter {
    constructor(server, socket) {
      super();
      this.server = server;
      this.socket = socket;
      this.frames = [];
      this.pauses = 0;
      this.resumes = 0;
      this.terminations = 0;
      this.closed = false;
      assert.ok(state.ws.length < 33);
      state.ws.push(this);
    }
    send(data, value, callback) {
      assert.deepEqual(plain(value), { binary: false, compress: false });
      this.submit(data, false, callback);
    }
    pong(data, mask, callback) {
      assert.equal(mask, false);
      this.submit(data, true, callback);
    }
    submit(data, pong, callback) {
      assert.ok(this.frames.length < 128);
      assert.equal(typeof callback, "function");
      const bytes = Buffer.from(data);
      assert.ok(bytes.length <= 65536);
      this.frames.push({ bytes, pong, callback, done: false });
      if (this.throwSend) throw this.throwSend;
      if (this.syncSends) this.complete(this.frames.length - 1);
    }
    complete(index, error) {
      const frame = this.frames[index];
      assert.ok(frame);
      if (frame.done) return;
      frame.done = true;
      frame.callback(error);
    }
    pause() {
      this.pauses++;
    }
    resume() {
      this.resumes++;
    }
    terminate() {
      this.terminations++;
    }
    physicalClose() {
      if (this.closed) return;
      this.closed = true;
      this.server.clients.delete(this);
      this.emit("close");
    }
  }
  class OwnedWss extends EventEmitter {
    constructor(value) {
      super();
      assert.deepEqual(plain(value), {
        noServer: true,
        clientTracking: true,
        maxPayload: 65536,
        perMessageDeflate: false,
        autoPong: false,
      });
      this.clients = new Set();
      this.closeCalls = 0;
      this.closed = false;
      this.upgrades = 0;
      assert.equal(state.wss.length, 0);
      state.wss.push(this);
    }
    handleUpgrade(request, socket, head, callback) {
      assert.ok(Buffer.isBuffer(head));
      this.upgrades++;
      if (options.upgradeFailure) throw options.upgradeFailure;
      const ws = new OwnedWs(this, socket);
      this.clients.add(ws);
      options.beforeUpgradeCallback?.(proc);
      callback(ws);
    }
    close() {
      this.closeCalls++;
    }
    physicalClose() {
      assert.equal(this.clients.size, 0, "WSS cannot close with original clients");
      if (this.closed) return;
      this.closed = true;
      this.emit("close");
    }
  }
  class OwnedHttp extends EventEmitter {
    constructor(value) {
      super();
      assert.deepEqual(plain(value), { maxHeaderSize: 8192 });
      this.closeCalls = 0;
      this.closed = false;
      assert.equal(state.servers.length, 0);
      state.servers.push(this);
    }
    listen(value, callback) {
      assert.equal(value.host, "127.0.0.1");
      assert.equal(value.exclusive, true);
      this.requestedPort = value.port;
      this.listening = callback;
      trace("listen");
      return this;
    }
    address() {
      return this.listeningAddress ?? null;
    }
    listened() {
      assert.equal(typeof this.listening, "function");
      this.listeningAddress = {
        port: this.requestedPort === 0 ? 43123 : this.requestedPort,
        address: "127.0.0.1",
        family: "IPv4",
      };
      this.listening();
    }
    close() {
      this.closeCalls++;
      return this;
    }
    physicalClose() {
      if (this.closed) return;
      this.closed = true;
      this.emit("close");
    }
  }
  const directoryFacts = (ino) => ({
    dev: 1n,
    ino,
    mode: 0o40700n,
    uid: 17n,
    nlink: 1n,
    size: 0n,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  });
  const facts = (path) => {
    if (path === root) return directoryFacts(1n);
    if (path === run) return directoryFacts(2n);
    const record = state.records.get(path);
    if (!record) deny("unknown mock FS path " + path);
    return {
      dev: 1n,
      ino: record.ino,
      mode: 0o100600n,
      uid: 17n,
      nlink: 1n,
      size: BigInt(record.body.length),
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    };
  };
  const fs = {
    lstat: async (path, value) => {
      assert.equal(value.bigint, true);
      return facts(path);
    },
    realpath: async (path) => {
      facts(path);
      return path;
    },
    mkdir: denied("unexpected FS.mkdir"),
    readFile: denied("ordinary FS.readFile"),
    unlink: denied("FS.unlink"),
    rename: denied("FS.rename"),
    rm: denied("FS.rm"),
    open: async (path, flags, mode) => {
      assert.match(path, /^\/fixture\/ide\/run\/ide-bridge-[0-9a-f-]{36}\.json$/u);
      assert.equal(flags, "wx+");
      assert.equal(mode, 0o600);
      assert.equal(state.records.has(path), false);
      const record = { ino: 3n, body: Buffer.alloc(0) };
      state.records.set(path, record);
      const closing = deferred();
      const handle = {
        fd: 77,
        path,
        closeCalls: 0,
        closing,
        stat: async (value) => {
          assert.equal(value.bigint, true);
          return facts(path);
        },
        read: async (out, offset, length, position) => {
          assert.ok(position >= 0 && offset >= 0 && length <= 4097);
          const bytesRead = Math.max(0, Math.min(length, record.body.length - position));
          record.body.copy(out, offset, position, position + bytesRead);
          return { bytesRead };
        },
        write: async (input, offset, length, position) => {
          assert.ok(length > 0 && length <= 4096);
          assert.equal(position, record.body.length);
          record.body = Buffer.concat([record.body, input.subarray(offset, offset + length)]);
          return { bytesWritten: length };
        },
        sync: async () => undefined,
        close: () => {
          handle.closeCalls++;
          handle.fd = -1;
          trace("FIRST-FD-close");
          return closing.promise;
        },
      };
      state.handles.push(handle);
      return handle;
    },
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
      TextEncoder,
      AbortController,
      AbortSignal,
      AggregateError,
      URL,
      Error,
      Date: OwnedDate,
      process: proc,
      setTimeout: timer,
      clearTimeout: (handle) => state.timers.delete(handle),
      setInterval: denied("product interval"),
      fetch: denied("product network"),
      console: { log: denied("product console"), error: denied("product console") },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    sourceId = (name) => new URL(name, packagesRoot).href;
  const synthetic = (id, values) => {
    const module = new SyntheticModule(
      Object.keys(values),
      function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      },
      { context, identifier: id },
    );
    modules.set(id, module);
    return module;
  };
  synthetic("zod", { z });
  synthetic("node:crypto", {
    createHash,
    randomBytes: (length) => {
      assert.equal(length, 32);
      return Buffer.alloc(32, 0xa7);
    },
    randomUUID: () => {
      assert.ok(state.uuid < 3);
      return "00000000-0000-4000-8000-" + String(++state.uuid).padStart(12, "0");
    },
    timingSafeEqual: (left, right) => {
      assert.equal(left.length, 32);
      assert.equal(right.length, 32);
      state.timingComparisons++;
      return timingSafeEqual(left, right);
    },
  });
  synthetic("node:path", { ...posix });
  synthetic("node:os", { homedir: () => "/fixture/home" });
  synthetic("node:fs/promises", fs);
  synthetic("node:net", { Socket: OwnedSocket });
  synthetic("node:http", { createServer: (value) => new OwnedHttp(value) });
  synthetic("ws", { WebSocketServer: OwnedWss });
  synthetic(sourceId("cli/src/daemon-spawn.ts"), {
    ensureDaemon: async () => {
      state.ensures++;
      assert.ok(state.ensures <= 1);
      return options.daemonStatus ?? "running";
    },
  });
  const schemaAliases = new Map([
    ["@codant/core/desktop/grant-schema", sourceId("core/src/desktop/grant-schema.ts")],
    ["@codant/core/model-request-log", sourceId("core/src/model/request-log.ts")],
    ["@codant/core/file-suggestion", sourceId("core/src/context/file-suggestion-schema.ts")],
    ["@codant/core/file-attachment", sourceId("core/src/context/file-attachment-schema.ts")],
    ["@codant/core/memory-usage", sourceId("core/src/context/memory-usage-schema.ts")],
    ["@codant/core/command-rules/schema", sourceId("core/src/sandbox/command-rule-schema.ts")],
    ["@codant/core/task-history", sourceId("core/src/context/task-history-schema.ts")],
    ["@codant/core/task-change", sourceId("core/src/context/task-change-schema.ts")],
    ["@codant/core/history-attachment", sourceId("core/src/context/history-attachment-schema.ts")],
    ["@codant/core/workspace-diff", sourceId("core/src/context/workspace-diff-schema.ts")],
  ]);
  const resolveImport = (specifier, referring) => {
    const schema = schemaAliases.get(specifier);
    if (schema !== undefined) return schema;
    if (specifier === "@codant/core/platform") return sourceId("core/src/platform.ts");
    if (specifier === "@codant/api/ide-bridge") return sourceId("api/src/ide-bridge.ts");
    if (specifier.startsWith("./"))
      return new URL(specifier.replace(/\.js$/u, ".ts"), referring.identifier).href;
    if (modules.has(specifier)) return specifier;
    return deny("unknown product import " + specifier);
  };
  const get = (id) => {
    if (modules.has(id)) return modules.get(id);
    const output = code.get(id);
    if (output === undefined) deny("unfrozen source import " + id);
    const module = new SourceTextModule(output, {
      context,
      identifier: id,
      initializeImportMeta: (meta) => {
        meta.url = id;
      },
      importModuleDynamically: async (specifier, referring) => {
        state.dynamicImports.push(specifier);
        assert.ok(state.dynamicImports.length < 8);
        const imported = get(resolveImport(specifier, referring));
        if (imported.status === "unlinked") await imported.link(linker);
        if (imported.status === "linked") await imported.evaluate();
        return imported;
      },
    });
    modules.set(id, module);
    return module;
  };
  const linker = (specifier, referring) => get(resolveImport(specifier, referring));
  const load = async (name) => {
    const module = get(sourceId(name));
    if (module.status === "unlinked") await module.link(linker);
    return module;
  };
  const api = async () => {
    const module = await load("api/src/ide-bridge.ts");
    await module.evaluate();
    return module.namespace;
  };
  const runIndex = async () => {
    const module = await load("cli/src/index.ts");
    return observe(module.evaluate());
  };
  const initializeControl = async () => {
    await flush();
    const control = state.ipc[0];
    assert.ok(control);
    assert.equal(control.connectedTo, endpoint);
    control.emit("connect");
    assert.equal(control.writes.length, 1);
    const initial = JSON.parse(control.writes[0].bytes);
    assert.equal(initial.method, "daemon/initialize");
    assert.equal(initial.params.protocolVersion, "0.11");
    control.complete(0);
    control.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initial.id,
          result: {
            protocolVersion: "0.11",
            serverVersion: "0.0.1",
            instanceId: "same-daemon",
            capabilities: ["daemon/ping"],
          },
        }) + "\n",
      ),
    );
    assert.equal(control.writes.length, 2);
    const ping = JSON.parse(control.writes[1].bytes);
    assert.equal(ping.method, "daemon/ping");
    control.complete(1);
    control.emit(
      "data",
      Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id: ping.id, result: { instanceId: "same-daemon" } }) +
          "\n",
      ),
    );
    await flush();
  };
  const ready = async (port, signal) => {
    const exports = await api();
    const starting = observe(
      exports.startIdeBridge({
        ...(port === undefined ? {} : { port }),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    await initializeControl();
    state.servers[0].listened();
    return settled(starting);
  };
  const token = () => JSON.parse([...state.records.values()][0].body.toString()).token;
  const raw = () => {
    const socket = new OwnedSocket("http");
    state.servers[0].emit("connection", socket);
    return socket;
  };
  const upgrade = (headers, socket = raw()) => {
    const before = state.ws.length;
    state.servers[0].emit("upgrade", { rawHeaders: headers, socket }, socket, Buffer.alloc(0));
    return { raw: socket, ws: state.ws[before], ipc: state.ipc[state.ipc.length - 1] };
  };
  const client = () => {
    const peer = upgrade(["Host", "127.0.0.1:43123", "Authorization", "Bearer " + token()]);
    assert.ok(peer.ws);
    assert.equal(peer.ipc.connectedTo, endpoint);
    peer.ipc.emit("connect");
    return peer;
  };
  const physicalNetwork = () => {
    for (const socket of [...state.ipc, ...state.raw]) socket.physicalClose();
    for (const ws of state.ws) ws.physicalClose();
    state.servers[0]?.physicalClose();
    state.wss[0]?.physicalClose();
  };
  const finish = async () => {
    physicalNetwork();
    for (const socket of [...state.ipc, ...state.raw]) {
      for (let i = 0; i < socket.writes.length; i++) socket.complete(i);
    }
    for (const ws of state.ws) for (let i = 0; i < ws.frames.length; i++) ws.complete(i);
    await flush();
    for (const handle of state.handles) {
      assert.equal(handle.closeCalls, 1);
      handle.closing.resolve();
    }
    await flush();
  };
  const assertNoBusinessControl = () => {
    assert.deepEqual(
      state.ipc[0].writes.map((frame) => JSON.parse(frame.bytes).method),
      ["daemon/initialize", "daemon/ping"],
    );
  };
  return {
    state,
    proc,
    api,
    load,
    ready,
    runIndex,
    initializeControl,
    raw,
    upgrade,
    client,
    token,
    advance,
    physicalNetwork,
    finish,
    assertNoBusinessControl,
  };
}

async function dispose(h, bridge) {
  if (bridge) void bridge.close();
  h.proc.emit("SIGINT");
  await h.finish();
  if (bridge) await bridge.closed.catch(() => undefined);
  assert.equal(h.state.timers.size, 0, "original production timers remain after finite closure");
}

test("DDD28 S5 NEW A: actual CLI strict argv, daemon failure and changed help/ready snapshots", async () => {
  const invalid = [
    ["serve", "--ide", "0"],
    ["serve", "--ide", "65536"],
    ["serve", "--ide", "01"],
    ["serve", "--ide", "-1"],
    ["serve", "--ide", "1.5"],
    ["serve", "--ide", "1e3"],
    ["serve", "--ide", "NaN"],
    ["serve", "--ide", ""],
    ["serve", "--ide", " 42"],
    ["serve", "--ide", "42", "extra"],
    ["serve", "--ide", "--ide"],
    ["serve", "--stdio", "--ide"],
    ["serve", "--ide", "--stdio"],
    ["serve", "--stdio", "extra"],
    ["serve", "--unknown"],
    ["serve", "42"],
  ];
  for (const argv of invalid) {
    const h = await fixture({ argv });
    await settled(await h.runIndex());
    assert.equal(h.proc.exitCode, 1);
    assert.match(h.state.stderr, /Usage: codant serve/u);
    assert.equal(h.state.stdout, "");
    assert.equal(h.state.ensures, 0);
    assert.deepEqual(h.state.dynamicImports, ["./terminal-output.js"]);
    assert.equal(h.state.servers.length, 0);
    assert.equal(h.state.records.size, 0);
    assert.equal(h.state.ipc.length, 0);
  }
  const help = await fixture({ argv: ["--help"] });
  await settled(await help.runIndex());
  assert.equal(
    help.state.stdout
      .split("\n")
      .filter((line) => line.startsWith("  serve --"))
      .join("\n"),
    "  serve --ide [port] Start an authenticated IDE bridge (port 1..65535; default random)\n" +
      "  serve --stdio Relay stdin/stdout to the running daemon (same as bridge)",
  );
  assert.equal(help.state.stderr, "");
  assert.equal(help.state.ensures, 0);
  const failed = await fixture({ argv: ["serve", "--ide", "43210"], daemonStatus: "failed" });
  await settled(await failed.runIndex());
  assert.equal(failed.proc.exitCode, 1);
  assert.equal(failed.state.ensures, 1);
  assert.equal(failed.state.stdout, "");
  assert.equal(failed.state.servers.length, 0);
  assert.equal(failed.state.stderr, "codant: IDE 桥：daemon 自动启动失败，请先运行 codant serve\n");
  assert.equal(failed.proc.listenerCount("SIGINT"), 0);
  assert.equal(failed.proc.listenerCount("SIGTERM"), 0);
  for (const kind of ["throw", "callback then error"]) {
    const h = await fixture({ argv: ["serve", "--ide"], daemonStatus: "failed" });
    const cause = new Error("owned final diagnostic " + kind);
    h.proc.stderr.hold = true;
    if (kind === "throw") h.proc.stderr.throwNext = cause;
    const running = await h.runIndex();
    await flush();
    assert.equal(h.proc.exitCode, 1, "nonzero precedes any final diagnostic IO");
    if (kind !== "throw") {
      assert.equal(running.phase, "pending");
      assert.equal(typeof h.proc.stderr.frames[0].callback, "function");
      h.proc.stderr.complete(0, cause);
      h.proc.stderr.physicalError(cause);
    }
    await settled(running);
    assert.equal(h.proc.exitCode, 1);
    assert.equal(h.state.servers.length, 0);
    assert.equal(h.proc.stderr.listenerCount("error"), 0);
    assert.equal(h.proc.stderr.listenerCount("close"), 0);
    assert.equal(h.proc.listenerCount("SIGINT"), 0);
    assert.equal(h.proc.listenerCount("SIGTERM"), 0);
  }
  for (const port of [undefined, "1", "65535"]) {
    const h = await fixture({ argv: ["serve", "--ide", ...(port === undefined ? [] : [port])] });
    const running = await h.runIndex();
    try {
      await h.initializeControl();
      assert.equal(h.state.stdout, "");
      assert.equal(h.state.servers[0].requestedPort, port === undefined ? 0 : Number(port));
      h.state.servers[0].listened();
      await flush();
      const selectedPort = port === undefined ? 43123 : Number(port);
      assert.equal(
        h.state.stdout,
        `IDE 桥已启动：ws://127.0.0.1:${selectedPort}（发现 /fixture/ide/run/ide-bridge-00000000-0000-4000-8000-000000000001.json；Ctrl+C 停止）\n`,
      );
      assert.equal(h.state.stdout.includes(h.token()), false);
      assert.equal(h.state.stderr.includes(h.token()), false);
      assert.equal(running.phase, "pending");
      assert.equal(h.state.ensures, 1);
      h.assertNoBusinessControl();
    } finally {
      await dispose(h);
    }
    await settled(running);
    assert.equal(h.proc.exitCode, undefined);
  }
});

test("DDD28 S5 NEW B: raw pre-upgrade token/Host/Origin authentication owns zero rejected peer IPC", async () => {
  const h = await fixture();
  const bridge = await h.ready();
  try {
    const token = h.token(),
      host = ["Host", "127.0.0.1:43123"],
      auth = ["Authorization", "Bearer " + token];
    const rejected = [
      host,
      [...host, ...auth, ...auth],
      [...host, ...auth, "Host", "127.0.0.1:43123"],
      ["Host", "localhost:43123", ...auth],
      ["Host", "127.0.0.1", ...auth],
      ["Host", "127.0.0.1:43124", ...auth],
      ["Host", "127.0.0.1:043123", ...auth],
      [...host, ...auth, "Origin", ""],
      [...host, ...auth, "oRiGiN", "http://localhost"],
      [...host, ...auth, "Origin", "null", "Origin", ""],
      [...host, "Authorization", "Bearer " + "00".repeat(32)],
      [...host, "Authorization", "Bearer " + token.toUpperCase()],
      [...host, "Authorization", "Bearer " + token + " "],
      [...host, "Authorization", "Basic " + token],
      [...host, "Authorization", "Bearer " + token.slice(2)],
      ["Host"],
    ];
    for (const headers of rejected) {
      const before = h.state.ipc.length;
      const peer = h.upgrade(headers);
      assert.equal(peer.ws, undefined);
      assert.equal(h.state.ipc.length, before);
      assert.equal(peer.raw.writes.length, 1);
      assert.match(peer.raw.writes[0].bytes.toString(), /^HTTP\/1\.1 403 Rejected/u);
      assert.equal(peer.raw.writes[0].bytes.includes(Buffer.from(token)), false);
      peer.raw.complete(0);
      peer.raw.physicalClose();
    }
    assert.equal(h.state.wss[0].upgrades, 0);
    assert.equal(h.state.ipc.length, 1);
    assert.equal(
      h.state.timingComparisons,
      1,
      "only syntactically valid wrong token reaches constant-time compare",
    );
    const accepted = h.upgrade(["hOsT", "127.0.0.1:43123", "aUtHoRiZaTiOn", "Bearer " + token]);
    assert.ok(accepted.ws);
    assert.equal(h.state.ipc.length, 2);
    assert.equal(h.state.wss[0].upgrades, 1);
    assert.equal(h.state.timingComparisons, 2);
    assert.equal(accepted.raw.timeout, 0);
    accepted.ipc.emit("connect");
    assert.equal(accepted.ipc.writes.length, 0);
    h.assertNoBusinessControl();
    const ordinary = h.raw();
    h.state.servers[0].emit("request", { socket: ordinary });
    assert.match(ordinary.writes[0].bytes.toString(), /^HTTP\/1\.1 404 Rejected/u);
    ordinary.complete(0);
    ordinary.physicalClose();
  } finally {
    await dispose(h, bridge);
  }
});

test("DDD28 S5 NEW C: authenticated clients each use one same-daemon IPC; disconnect never replays or cancels peers", async () => {
  const h = await fixture();
  const bridge = await h.ready();
  try {
    const first = h.client(),
      second = h.client();
    assert.notEqual(first.ipc, second.ipc);
    assert.equal(h.state.ipc.length, 3);
    assert.equal(first.ipc.writes.length, 0);
    assert.equal(second.ipc.writes.length, 0);
    const messages = [
      '{"jsonrpc":"2.0","id":"client-init","method":"daemon/initialize","params":{"protocolVersion":"0.11"}}',
      '{"jsonrpc":"2.0","id":"approval","method":"approval/respond","params":{"allowed":true}}',
      '{"jsonrpc":"2.0","method":"session/state","params":{"sessionId":"existing"}}',
      '{"jsonrpc":"2.0","id":"reply","result":{"same":true}}',
    ];
    for (const body of messages) {
      first.ws.emit("message", Buffer.from(body), false);
      assert.equal(first.ipc.writes.at(-1).bytes.toString(), body + "\n");
      first.ipc.complete(first.ipc.writes.length - 1);
    }
    first.ws.physicalClose();
    assert.equal(first.ipc.destroyCalls, 1);
    assert.equal(second.ipc.destroyCalls, 0);
    assert.equal(second.ws.terminations, 0);
    assert.equal(h.state.ipc[0].destroyCalls, 0);
    assert.equal(first.ipc.writes.length, messages.length);
    assert.equal(h.state.ipc.length, 3);
    const body =
      '{"jsonrpc":"2.0","id":"still-live","method":"session/context","params":{"sessionId":"existing"}}';
    second.ws.emit("message", Buffer.from(body), false);
    second.ipc.complete(0);
    assert.equal(second.ipc.writes[0].bytes.toString(), body + "\n");
    const answer = '{"jsonrpc":"2.0","id":"still-live","result":{"big":9007199254740993}}';
    second.ipc.emit("data", Buffer.from(answer + "\n"));
    assert.equal(second.ws.frames[0].bytes.toString(), answer);
    second.ws.complete(0);
    const eofBody = '{"jsonrpc":"2.0","method":"session/state","params":{"done":true}}';
    second.ipc.emit("data", Buffer.from(eofBody + "\n"));
    second.ipc.emit("end");
    assert.equal(second.ws.terminations, 0, "EOF must drain already accepted outbound frame");
    second.ws.complete(1);
    assert.equal(second.ws.terminations, 1);
    assert.equal(second.ipc.writes.length, 1);
    h.assertNoBusinessControl();
    assert.equal(h.state.records.size, 1);
  } finally {
    await dispose(h, bridge);
  }
});

test("DDD28 S5 NEW D: strict whole JSON/JSONL and UTF8/frame limits preserve original tokens without cross-message join", async () => {
  const h = await fixture();
  const bridge = await h.ready();
  try {
    const peer = h.client();
    const original = '{"big":9007199254740993,"key":1,"key":2,"escaped":"\\n"}';
    peer.ws.emit(
      "message",
      [Buffer.from(original.slice(0, 17)), Buffer.from(original.slice(17))],
      false,
    );
    assert.equal(peer.ipc.writes[0].bytes.toString(), original + "\n");
    peer.ipc.complete(0);
    const pretty = '{\n  "big":9007199254740993,\n  "key":1,"key":2,"escaped":"\\n"\n}';
    peer.ws.emit("message", Buffer.from(pretty), false);
    assert.equal(peer.ipc.writes[1].bytes.toString(), pretty.replaceAll("\n", " ") + "\n");
    peer.ipc.complete(1);
    peer.ws.emit("message", Buffer.from(original + "\n{}\n"), false);
    assert.equal(peer.ipc.writes[2].bytes.toString(), original + "\n");
    peer.ipc.complete(2);
    assert.equal(peer.ipc.writes[3].bytes.toString(), "{}\n");
    peer.ipc.complete(3);
    const max = '{"p":"' + "a".repeat(65536 - 8) + '"}';
    assert.equal(Buffer.byteLength(max), 65536);
    peer.ws.emit("message", Buffer.from(max), false);
    assert.equal(peer.ipc.writes[4].bytes.length, 65537);
    peer.ipc.complete(4);
    const ipc = Buffer.from('{"字":"码蚁","big":9007199254740993,"key":1,"key":2}\n');
    const split = ipc.indexOf(Buffer.from("码")) + 1;
    peer.ipc.emit("data", ipc.subarray(0, split));
    assert.equal(peer.ws.frames.length, 0);
    peer.ipc.emit("data", ipc.subarray(split));
    assert.deepEqual(peer.ws.frames[0].bytes, ipc.subarray(0, ipc.length - 1));
    peer.ws.complete(0);
    peer.ipc.emit("data", Buffer.from(max + "\n"));
    assert.equal(peer.ws.frames[1].bytes.length, 65536);
    peer.ws.complete(1);
    const invalidWs = [
      [Buffer.from("{}"), true],
      [Buffer.from([0xc3, 0x28]), false],
      [Buffer.from("null"), false],
      [Buffer.from("[]"), false],
      [Buffer.from("1"), false],
      [Buffer.from(""), false],
      [Buffer.from("{}\n\n{}"), false],
      [Buffer.from("{}\n{"), false],
      [Buffer.from("{"), false],
      [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]), false],
      [Buffer.from(max + " "), false],
    ];
    for (const [bytes, binary] of invalidWs) {
      const bad = h.client();
      bad.ws.emit("message", bytes, binary);
      assert.equal(bad.ws.terminations, 1);
      assert.equal(bad.ipc.writes.length, 0);
      bad.ws.emit("message", Buffer.from("}"), false);
      assert.equal(bad.ipc.writes.length, 0);
      bad.ws.physicalClose();
      bad.ipc.physicalClose();
      bad.raw.physicalClose();
    }
    const invalidIpc = [
      Buffer.from("[]\n"),
      Buffer.from([0xc3, 0x28, 10]),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}\n")]),
      Buffer.from(max + " \n"),
    ];
    for (const bytes of invalidIpc) {
      const bad = h.client();
      bad.ipc.emit("data", bytes);
      assert.equal(bad.ws.terminations, 1);
      assert.equal(bad.ws.frames.length, 0);
      bad.ws.physicalClose();
      bad.ipc.physicalClose();
      bad.raw.physicalClose();
    }
    const incomplete = h.client();
    incomplete.ipc.emit("data", Buffer.from('{"partial":'));
    incomplete.ipc.emit("end");
    assert.equal(incomplete.ws.terminations, 1);
    assert.equal(h.state.ipc[0].destroyCalls, 0);
    h.assertNoBusinessControl();
  } finally {
    await dispose(h, bridge);
  }
});

test("DDD28 S5 NEW E: real write/send/pong callbacks, pause/drain, finite queues/client/global budgets and pending-only deadlines", async () => {
  {
    const h = await fixture(),
      bridge = await h.ready();
    try {
      const peer = h.client();
      assert.ok(peer.ws.pauses >= 1);
      assert.ok(peer.ws.resumes >= 1);
      await h.advance(60000);
      assert.equal(peer.ws.terminations, 0, "idle model work has no transport deadline");
      peer.ipc.writeResult = false;
      peer.ws.emit("message", Buffer.from('{"first":1}'), false);
      peer.ws.emit("message", Buffer.from('{"second":2}'), false);
      assert.equal(peer.ipc.writes.length, 1);
      const beforeResume = peer.ws.resumes;
      peer.ipc.complete(0);
      assert.equal(peer.ipc.writes.length, 1);
      assert.equal(peer.ws.resumes, beforeResume, "callback does not replace required drain");
      peer.ipc.writeResult = true;
      peer.ipc.emit("drain");
      assert.equal(peer.ipc.writes.length, 2);
      peer.ipc.complete(1);
      assert.ok(peer.ws.resumes > beforeResume);
      peer.ipc.emit("data", Buffer.from('{"out":1}\n{"out":2}\n'));
      assert.equal(peer.ws.frames.length, 1);
      assert.ok(peer.ipc.pauses >= 2);
      const ipcResume = peer.ipc.resumes;
      peer.ws.complete(0);
      assert.equal(peer.ws.frames.length, 2);
      assert.equal(peer.ipc.resumes, ipcResume);
      peer.ws.complete(1);
      assert.ok(peer.ipc.resumes > ipcResume);
      peer.ws.emit("ping", Buffer.from("owned-ping"));
      assert.equal(peer.ws.frames[2].pong, true);
      assert.equal(peer.ws.frames[2].bytes.toString(), "owned-ping");
      peer.ws.complete(2);
      const callback = peer.ws.frames[2].callback;
      callback();
      assert.equal(
        peer.ws.terminations,
        0,
        "duplicate original callback must not release ownership twice",
      );
      await h.advance(60000);
      assert.equal(peer.ws.terminations, 0);
      peer.ws.emit("message", Buffer.from('{"pending":true}'), false);
      await h.advance(29999);
      assert.equal(peer.ws.terminations, 0);
      await h.advance(1);
      assert.equal(peer.ws.terminations, 1);
      assert.equal(h.state.ipc[0].destroyCalls, 0);
      h.assertNoBusinessControl();
    } finally {
      await dispose(h, bridge);
    }
  }
  for (const direction of ["WS-to-IPC frames", "IPC-to-WS frames", "WS-to-IPC bytes"]) {
    const h = await fixture(),
      bridge = await h.ready();
    try {
      const peer = h.client();
      if (direction === "WS-to-IPC frames") {
        for (let i = 0; i < 16; i++) peer.ws.emit("message", Buffer.from("{}"), false);
        assert.equal(peer.ws.terminations, 0);
        assert.equal(peer.ipc.writes.length, 1);
        peer.ws.emit("message", Buffer.from("{}"), false);
      } else if (direction === "IPC-to-WS frames") {
        peer.ipc.emit("data", Buffer.from("{}\n".repeat(16)));
        assert.equal(peer.ws.terminations, 0);
        assert.equal(peer.ws.frames.length, 1);
        peer.ipc.emit("data", Buffer.from("{}\n"));
        assert.equal(peer.ws.terminations, 0, "a bounded seventeenth raw frame waits for a slot");
        for (let i = 0; i < 17; i++) peer.ws.complete(i);
        assert.equal(peer.ws.frames.length, 17);
        assert.equal(peer.ws.terminations, 0);
        peer.ipc.emit("data", Buffer.from("{}\n".repeat(16)));
        peer.ipc.emit("data", Buffer.alloc(1024 * 1024));
      } else {
        const body = Buffer.from('{"p":"' + "a".repeat(65536 - 8) + '"}');
        for (let i = 0; i < 15; i++) peer.ws.emit("message", body, false);
        assert.equal(peer.ws.terminations, 0);
        peer.ws.emit("message", body, false);
      }
      assert.equal(peer.ws.terminations, 1);
      assert.equal(h.state.ipc[0].destroyCalls, 0);
    } finally {
      await dispose(h, bridge);
    }
  }
  {
    const h = await fixture(),
      bridge = await h.ready();
    try {
      const peer = h.upgrade(["Host", "127.0.0.1:43123", "Authorization", "Bearer " + h.token()]);
      assert.ok(peer.ws);
      assert.equal(peer.ws.terminations, 0);
      await h.advance(4999);
      assert.equal(peer.ws.terminations, 0);
      await h.advance(1);
      assert.equal(peer.ws.terminations, 1, "only pending IPC connect gets 5s limit");
      assert.equal(h.state.ipc[0].destroyCalls, 0);
    } finally {
      await dispose(h, bridge);
    }
  }
  {
    const h = await fixture(),
      bridge = await h.ready();
    try {
      const peers = Array.from({ length: 32 }, () => h.client());
      assert.equal(h.state.ipc.length, 33);
      assert.equal(h.state.ws.length, 32);
      const deniedPeer = h.upgrade([
        "Host",
        "127.0.0.1:43123",
        "Authorization",
        "Bearer " + h.token(),
      ]);
      assert.equal(deniedPeer.ws, undefined);
      assert.equal(deniedPeer.raw.destroyCalls, 1);
      assert.equal(h.state.ipc.length, 33, "33rd raw/client admission never creates business IPC");
      const body = Buffer.from('{"p":"' + "a".repeat(65535 - 8) + '"}');
      assert.equal(body.length + 1, 65536);
      for (const peer of peers) {
        for (let i = 0; i < 16; i++) peer.ws.emit("message", body, false);
        assert.equal(peer.ws.terminations, 0);
        assert.equal(peer.ipc.writes.length, 1);
      }
      // 32 * 16 * 65536 is the real owner's full 32MiB reserved budget.
      peers[0].ipc.emit("data", Buffer.from("{}\n"));
      assert.equal(peers[0].ws.terminations, 1);
      assert.equal(peers[1].ws.terminations, 0);
      assert.equal(h.state.ipc[0].destroyCalls, 0);
      h.assertNoBusinessControl();
    } finally {
      await dispose(h, bridge);
    }
  }
  {
    const h = await fixture(),
      bridge = await h.ready();
    try {
      const peer = h.client();
      peer.ws.throwSend = new Error("owned send threw");
      peer.ipc.emit("data", Buffer.from("{}\n"));
      assert.equal(peer.ws.terminations, 1);
      assert.equal(peer.ipc.destroyCalls, 1);
    } finally {
      await dispose(h, bridge);
    }
  }
});

test("DDD28 S5 NEW F: all original resources and late callbacks gate close; startup/CLI unknown retain same cap and signals", async () => {
  {
    const h = await fixture(),
      bridge = await h.ready();
    const closed = observe(bridge.closed);
    try {
      const peer = h.client();
      peer.ws.emit("message", Buffer.from('{"input":true}'), false);
      peer.ipc.emit("data", Buffer.from('{"output":true}\n'));
      const pongPeer = h.client();
      pongPeer.ws.emit("ping", Buffer.from("pending-original-pong"));
      assert.equal(pongPeer.ws.frames[0].pong, true);
      const rejected = h.upgrade(["Host", "127.0.0.1:43123"]);
      const close = observe(bridge.close());
      const withdrew = observe(bridge.closeRequested);
      await settled(withdrew);
      const late = h.upgrade(["Host", "127.0.0.1:43123", "Authorization", "Bearer " + h.token()]);
      assert.equal(late.ws, undefined);
      assert.equal(h.state.ipc.length, 3);
      assert.ok(late.raw.destroyCalls >= 1);
      late.raw.physicalClose();
      h.physicalNetwork();
      await flush();
      assert.equal(closed.phase, "pending");
      assert.equal(
        h.state.handles[0].closeCalls,
        0,
        "raw close cannot erase pending IPC/WS/HTTP callbacks",
      );
      await h.advance(2000);
      const first = await settled(close);
      assert.equal(first.state, "unknown");
      const confirm = first.confirmClose,
        again = observe(confirm());
      peer.ipc.complete(0);
      peer.ws.complete(0);
      await flush();
      assert.equal(
        h.state.handles[0].closeCalls,
        0,
        "rejected HTTP write remains original owned IO",
      );
      rejected.raw.complete(0);
      await flush();
      assert.equal(
        h.state.handles[0].closeCalls,
        0,
        "original pong callback remains owned after WS physical close",
      );
      pongPeer.ws.complete(0);
      await flush();
      assert.equal(h.state.handles[0].closeCalls, 1);
      assert.equal(h.state.handles[0].fd, -1);
      assert.equal(closed.phase, "pending", "fd=-1 is not FIRST close fulfillment");
      await h.advance(2000);
      const second = await settled(again);
      assert.equal(second.state, "unknown");
      assert.equal(second.confirmClose, confirm);
      const last = observe(confirm());
      h.state.handles[0].closing.resolve();
      await settled(closed);
      const final = await settled(last);
      assert.equal(final.state, "closed");
      assert.equal(final.error, undefined);
      assert.equal(h.state.servers[0].closeCalls, 1);
      assert.equal(h.state.wss[0].closeCalls, 1);
      assert.equal(h.state.handles[0].closeCalls, 1);
      assert.equal(h.state.records.size, 1);
      await bridge.close();
      assert.equal(h.state.servers[0].closeCalls, 1);
    } finally {
      await dispose(h, bridge);
    }
  }
  {
    const h = await fixture({ argv: ["serve", "--ide"] });
    const running = await h.runIndex();
    try {
      await h.initializeControl();
      h.state.servers[0].listened();
      await flush();
      assert.match(h.state.stdout, /IDE 桥已启动/u);
      h.proc.emit("SIGINT");
      await flush();
      await h.advance(2000);
      assert.equal(running.phase, "pending");
      assert.equal(
        h.state.stderr,
        "IDE 桥正在关闭，原连接或写入尚未确认结束；继续等待，未重启桥。\n",
      );
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      assert.equal(h.proc.listenerCount("SIGTERM"), 1);
      assert.ok(
        [...h.state.timers.keys()].some((timer) => timer.ref),
        "unknown close must retain a ref'd confirmation timer",
      );
      h.proc.emit("SIGTERM");
      await h.advance(2000);
      assert.equal(h.state.ensures, 1);
      assert.equal(h.state.servers.length, 1);
      assert.equal(h.state.records.size, 1);
      assert.equal(h.state.stderr.split("未重启桥").length, 2, "unknown notice prints once");
      await h.finish();
      await settled(running);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
      assert.equal(h.proc.listenerCount("SIGTERM"), 0);
      assert.equal(h.proc.exitCode, undefined);
      assert.equal(h.state.timers.size, 0);
    } finally {
      await dispose(h);
    }
  }
  {
    const cause = new Error("owned EADDRINUSE");
    const h = await fixture({ argv: ["serve", "--ide", "43333"] });
    const running = await h.runIndex();
    try {
      await h.initializeControl();
      assert.equal(h.state.servers[0].requestedPort, 43333);
      h.state.servers[0].emit("error", cause);
      await flush();
      assert.equal(h.state.stdout, "");
      assert.equal(h.proc.exitCode, 1);
      assert.match(h.state.stderr, /^IDE 桥启动失败，正在等待原资源关闭。\n/u);
      assert.equal(running.phase, "pending");
      await h.advance(2000);
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      assert.equal(h.proc.listenerCount("SIGTERM"), 1);
      assert.equal(
        h.state.servers.length,
        1,
        "explicit occupied port must not retry random listener",
      );
      assert.equal(h.state.handles[0].closeCalls, 0);
      await h.finish();
      await settled(running);
      assert.equal(h.proc.exitCode, 1);
      assert.equal(h.state.handles[0].closeCalls, 1);
      assert.equal(h.state.records.size, 1);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
      assert.equal(h.proc.listenerCount("SIGTERM"), 0);
      assert.equal(h.state.stderr.includes("a7".repeat(32)), false);
    } finally {
      await dispose(h);
    }
  }
  for (const failureKind of [
    "stdout throw",
    "stdout callback then error",
    "stdout callback then close",
    "stdout error then callback",
  ]) {
    const h = await fixture({ argv: ["serve", "--ide"] });
    const cause = new Error("owned " + failureKind);
    h.proc.stdout.hold = true;
    if (failureKind === "stdout throw") h.proc.stdout.throwNext = cause;
    const running = await h.runIndex();
    try {
      await h.initializeControl();
      h.state.servers[0].listened();
      await flush();
      if (failureKind !== "stdout throw") {
        assert.equal(typeof h.proc.stdout.frames[0].callback, "function");
        assert.equal(h.proc.stdout.listenerCount("error"), 1);
        if (failureKind.startsWith("stdout callback then")) {
          h.proc.stdout.complete(0, cause);
          assert.equal(
            h.state.servers[0].closeCalls,
            1,
            "output error callback withdraws bridge before later stream event",
          );
          assert.equal(h.proc.listenerCount("SIGINT"), 1);
          if (failureKind.endsWith("close")) h.proc.stdout.physicalClose();
          else h.proc.stdout.physicalError(cause);
        } else {
          h.proc.stdout.physicalError(cause);
          h.proc.stdout.complete(0);
        }
      }
      await flush();
      assert.equal(running.phase, "pending");
      assert.equal(
        h.state.servers[0].closeCalls,
        1,
        "failed ready output must withdraw original bridge admission",
      );
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      assert.equal(h.proc.listenerCount("SIGTERM"), 1);
      await h.advance(2000);
      assert.equal(running.phase, "pending");
      assert.equal(h.state.ensures, 1);
      assert.equal(h.state.servers.length, 1);
      await h.finish();
      await settled(running);
      assert.equal(h.proc.exitCode, 1);
      assert.ok(
        h.state.stderr.includes(cause.message),
        "preserve first output failure after original closure",
      );
      assert.equal(h.proc.stdout.listenerCount("error"), 0);
      assert.equal(h.proc.stdout.listenerCount("close"), 0);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
      assert.equal(h.proc.listenerCount("SIGTERM"), 0);
    } finally {
      await dispose(h);
    }
  }
  for (const failureKind of [
    "unknown notice throw",
    "unknown notice callback then error",
    "unknown notice callback then close",
    "unknown notice error then callback",
  ]) {
    const h = await fixture({ argv: ["serve", "--ide"] });
    const running = await h.runIndex();
    const cause = new Error("owned " + failureKind);
    try {
      await h.initializeControl();
      h.state.servers[0].listened();
      await flush();
      h.proc.stderr.hold = true;
      if (failureKind === "unknown notice throw") h.proc.stderr.throwNext = cause;
      h.proc.emit("SIGINT");
      await flush();
      await h.advance(2000);
      if (failureKind !== "unknown notice throw") {
        assert.equal(typeof h.proc.stderr.frames[0].callback, "function");
        assert.equal(h.proc.stderr.listenerCount("error"), 1);
        if (failureKind.startsWith("unknown notice callback then")) {
          h.proc.stderr.complete(0, cause);
          assert.equal(h.proc.listenerCount("SIGINT"), 1);
          if (failureKind.endsWith("close")) h.proc.stderr.physicalClose(true);
          else h.proc.stderr.physicalError(cause);
        } else {
          h.proc.stderr.physicalError(cause);
          h.proc.stderr.complete(0);
        }
      }
      await flush();
      assert.equal(running.phase, "pending");
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      assert.equal(h.proc.listenerCount("SIGTERM"), 1);
      assert.ok([...h.state.timers.keys()].some((timer) => timer.ref));
      await h.advance(2000);
      assert.equal(running.phase, "pending");
      assert.equal(h.state.servers.length, 1);
      assert.equal(h.state.records.size, 1);
      assert.equal(h.state.handles[0].closeCalls, 0);
      h.proc.stderr.hold = false;
      await h.finish();
      await settled(running);
      assert.equal(h.proc.exitCode, 1);
      if (!h.proc.stderr.destroyed) assert.ok(h.state.stderr.includes(cause.message));
      assert.equal(h.proc.stderr.listenerCount("error"), 0);
      assert.equal(h.proc.stderr.listenerCount("close"), 0);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
      assert.equal(h.proc.listenerCount("SIGTERM"), 0);
    } finally {
      await dispose(h);
    }
  }
  {
    const h = await fixture({ argv: ["serve", "--ide", "43334"] });
    const running = await h.runIndex();
    try {
      await h.initializeControl();
      h.proc.stderr.throwNext = new Error("owned startup diagnostic throw");
      h.state.servers[0].emit("error", new Error("owned startup listener failed"));
      await flush();
      assert.equal(h.state.stdout, "");
      assert.equal(running.phase, "pending");
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      assert.equal(h.proc.listenerCount("SIGTERM"), 1);
      await h.advance(2000);
      assert.equal(running.phase, "pending");
      assert.equal(h.state.servers.length, 1);
      assert.equal(h.state.handles[0].closeCalls, 0);
      await h.finish();
      await settled(running);
      assert.equal(h.proc.exitCode, 1);
      assert.equal(h.state.handles[0].closeCalls, 1);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
    } finally {
      await dispose(h);
    }
  }
  {
    const h = await fixture();
    const module = await h.load("cli/src/serve-ide.ts");
    await module.evaluate();
    const running = observe(module.namespace.runIdeServe());
    const first = new Error("first original notice callback failure"),
      later = new Error("later notice error event");
    try {
      await h.initializeControl();
      h.state.servers[0].listened();
      await flush();
      h.proc.stderr.hold = true;
      h.proc.emit("SIGINT");
      await flush();
      await h.advance(2000);
      h.proc.stderr.complete(0, first);
      h.proc.stderr.physicalError(later);
      await flush();
      assert.equal(running.phase, "pending");
      assert.equal(h.proc.listenerCount("SIGINT"), 1);
      await h.finish();
      assert.equal(await settled(running, "rejected"), first);
      assert.equal(h.proc.listenerCount("SIGINT"), 0);
      assert.equal(h.proc.listenerCount("SIGTERM"), 0);
    } finally {
      await dispose(h);
    }
  }
  {
    const h = await fixture(),
      exports = await h.api();
    const starting = observe(exports.startIdeBridge());
    try {
      await h.initializeControl();
      const cause = new Error("first listener cause");
      h.state.servers[0].emit("error", cause);
      const startup = await settled(starting, "rejected");
      assert.equal(startup instanceof exports.IdeBridgeStartupError, true);
      assert.equal(startup.cause, cause);
      const closing = startup.closing,
        closed = observe(closing.closed),
        close = observe(closing.close());
      await h.advance(2000);
      const first = await settled(close);
      assert.equal(first.state, "unknown");
      assert.equal(first.error, cause);
      const sameCap = first.confirmClose;
      const another = observe(sameCap());
      await h.advance(2000);
      assert.equal((await settled(another)).confirmClose, sameCap);
      assert.equal(closed.phase, "pending");
      await h.finish();
      assert.equal(await settled(closed, "rejected"), cause);
      const final = await closing.close();
      assert.equal(final.state, "closed");
      assert.equal(final.error, cause);
      assert.equal(h.state.records.size, 1);
      assert.equal(h.state.handles[0].closeCalls, 1);
    } finally {
      await h.finish();
      assert.equal(h.state.timers.size, 0);
    }
  }
});
