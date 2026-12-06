// DDD33 S2a: real TS owner, with every product FS/privacy operation confined to RAM.
// Source/compiler reads below are the ONLY host reads. No SQLite, cleanup or native FD calls.
// Root must inspect this complete closure before its FIRST execution.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = readFileSync(new URL("../src/session-queue-file.ts", import.meta.url));
assert.ok(source.length < 32 * 1024);
assert.equal(digest(source), "b7acdb45821592e5305c0eb88f8991259d2a51ca8ec23bf00890f46bb16ea690");
const compilerRequire = createRequire(import.meta.url);
const compilerPath = compilerRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length < 10 * 1024 * 1024);
assert.equal(
  digest(compilerBytes),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = compilerRequire(compilerPath);
assert.equal(ts.version, "5.9.3");
const denied = (name) => () => {
  throw new Error("DENY: " + name);
};
const descriptors = new Map();
let code;
try {
  for (const name of Object.keys(ts.sys)) {
    if (typeof ts.sys[name] !== "function") continue;
    const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
    descriptors.set(name, descriptor);
    Object.defineProperty(ts.sys, name, { ...descriptor, value: denied("compiler sys." + name) });
  }
  const output = ts.transpileModule(source.toString("utf8"), {
    fileName: "session-queue-file.ts",
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  assert.equal(
    output.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ?? 0,
    0,
  );
  code = output.outputText;
} finally {
  for (const [name, descriptor] of descriptors) Object.defineProperty(ts.sys, name, descriptor);
}

const root = "/ram-vault/codant";
const directory = root + "/inputs";
const database = directory + "/input-queue.sqlite";
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}
function sqliteHeader() {
  const bytes = Buffer.alloc(512);
  bytes.write("SQLite format 3\0", 0);
  bytes.writeUInt16BE(512, 16);
  bytes[18] = bytes[19] = 1;
  return bytes;
}
function missing() {
  return Object.assign(new Error("RAM missing"), { code: "ENOENT" });
}

class RamFiles {
  nodes = new Map();
  calls = [];
  nextInode = 1n;
  openCalls = 0;
  closeCalls = 0;
  reads = [];
  openEntered = deferred();
  closeEntered = deferred();
  privacyEntered = deferred();
  constructor(existing = false) {
    this.add("/ram-vault", "directory");
    if (existing) {
      this.add(root, "directory");
      this.add(directory, "directory");
      this.add(database, "file", sqliteHeader());
    }
  }
  add(path, kind, bytes = Buffer.alloc(0)) {
    const entity = {
      kind,
      bytes,
      ino: this.nextInode++,
      mode: kind === "directory" ? 0o40700n : 0o100600n,
      uid: 7n,
      gid: 7n,
      nlink: 1n,
    };
    this.nodes.set(path, entity);
    return entity;
  }
  check(path) {
    assert.ok(
      path === "/ram-vault" || path === root || path.startsWith(root + "/"),
      "outside RAM boundary",
    );
    const entity = this.nodes.get(path);
    if (!entity) throw missing();
    return entity;
  }
  facts(entity) {
    return {
      dev: 1n,
      ino: entity.ino,
      mode: entity.mode,
      uid: entity.uid,
      gid: entity.gid,
      nlink: entity.nlink,
      size: BigInt(entity.bytes.length),
      mtimeNs: 1n,
      ctimeNs: 1n,
      isFile: () => entity.kind === "file",
      isDirectory: () => entity.kind === "directory",
      isSymbolicLink: () => entity.kind === "link",
    };
  }
  async lstat(path, options) {
    assert.equal(options.bigint, true);
    this.calls.push(["lstat", path]);
    return this.facts(this.check(path));
  }
  async realpath(path) {
    this.calls.push(["realpath", path]);
    return this.check(path).alias ?? path;
  }
  async mkdir(path, options) {
    this.calls.push(["mkdir", path, options]);
    assert.equal(options.mode, 0o700);
    assert.deepEqual(Object.keys(options), ["mode"]);
    assert.equal(this.nodes.has(path), false);
    assert.equal(this.check(posix.dirname(path)).kind, "directory");
    this.add(path, "directory");
  }
  async readdir(path) {
    this.calls.push(["readdir", path]);
    assert.equal(this.check(path).kind, "directory");
    return [...this.nodes.keys()]
      .filter((name) => posix.dirname(name) === path)
      .map((name) => posix.basename(name));
  }
  async privacy(path, facts, fd) {
    this.calls.push(["privacy", path]);
    assert.equal(facts.uid, 7n);
    assert.equal(facts.mode & 0o777n, facts.isDirectory() ? 0o700n : 0o600n);
    if (facts.isFile()) assert.equal(facts.nlink, 1n);
    if (fd !== undefined) assert.equal(fd, 77);
    if (this.privacyDenied === path) throw new Error("RAM native privacy rejected");
    if (path === database && this.privacyGate) {
      const gate = this.privacyGate;
      this.privacyGate = undefined;
      this.privacyEntered.resolve();
      await gate.promise;
    }
  }
  async open(path, flags, mode) {
    assert.equal(path, database);
    assert.equal(mode, 0o600);
    this.calls.push(["open", path, flags]);
    this.openCalls++;
    assert.equal(flags & constants.O_RDWR, constants.O_RDWR);
    if (flags & constants.O_CREAT) {
      assert.equal(flags & constants.O_EXCL, constants.O_EXCL);
      assert.equal(this.nodes.has(path), false);
      this.add(path, "file");
    } else assert.ok(this.nodes.has(path));
    const entity = this.check(path);
    const file = {
      fd: 77,
      stat: async (options) => {
        assert.equal(options.bigint, true);
        return this.facts(this.fdReplacement ?? entity);
      },
      read: async (buffer, offset, length, position) => {
        assert.equal(buffer.length, 100);
        assert.equal(offset, position);
        assert.ok(length > 0 && position + length <= 100);
        this.reads.push([position, length]);
        const bytesRead = Math.min(length, 29, entity.bytes.length - position);
        entity.bytes.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead, buffer };
      },
      close: async () => {
        this.closeCalls++;
        file.fd = -1; // Native completion is still pending; fd=-1 is deliberately insufficient.
        this.closeEntered.resolve();
        if (this.closeGate) await this.closeGate.promise;
        if (this.closeError) throw this.closeError;
      },
    };
    this.file = file;
    this.openEntered.resolve();
    if (this.openGate) await this.openGate.promise;
    return file;
  }
}

async function fixture(existing = false) {
  const ram = new RamFiles(existing);
  const context = createContext({
    Buffer,
    Error,
    process: undefined,
    console: undefined,
    fetch: undefined,
  });
  const dependencies = new Map([
    [
      "node:fs",
      {
        constants: Object.freeze({
          O_RDWR: constants.O_RDWR,
          O_CREAT: constants.O_CREAT,
          O_EXCL: constants.O_EXCL,
          O_NOFOLLOW: constants.O_NOFOLLOW,
          O_NONBLOCK: constants.O_NONBLOCK,
        }),
      },
    ],
    [
      "node:fs/promises",
      Object.fromEntries(
        ["lstat", "mkdir", "open", "readdir", "realpath"].map((name) => [
          name,
          ram[name].bind(ram),
        ]),
      ),
    ],
    ["node:path", { basename: posix.basename, dirname: posix.dirname, join: posix.join }],
    [
      "@codant/core/platform",
      {
        dataRoot: (value) => {
          assert.ok(value === undefined || value === root);
          return root;
        },
        filesystemPathKey: (value) => value,
        assertPrivateRuntimePath: ram.privacy.bind(ram),
        usesNativeWindowsPrivateStorage: () => false,
        createWindowsInputQueueObject: denied("Windows native creation in the Unix fixture"),
        WindowsPrivateStoragePins: class {
          physicallyClosed = true;
          pin = denied("Windows native pin in the Unix fixture");
          close() {}
        },
      },
    ],
  ]);
  const module = new SourceTextModule(code, {
    context,
    identifier: "ram:session-queue-file",
    importModuleDynamically: denied("dynamic import"),
  });
  await module.link((specifier) => {
    const exports = dependencies.get(specifier);
    assert.ok(exports, "DENY module " + specifier);
    return new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      },
      { context },
    );
  });
  await module.evaluate();
  const owner = new module.namespace.SessionQueueFile(root);
  assert.deepEqual(ram.calls, [], "construction must have no product IO");
  return { ram, owner };
}

test("S2a new and existing private files keep one FD and read at most the SQLite header", async () => {
  for (const existing of [false, true]) {
    const { ram, owner } = await fixture(existing);
    const opening = owner.open();
    assert.equal(owner.open(), opening);
    await opening;
    assert.equal(owner.path, database);
    assert.equal(owner.physicallyClosed, false);
    assert.equal(ram.openCalls, 1);
    assert.equal(ram.reads.length, existing ? 4 : 0);
    await owner.verify();
    assert.equal(ram.openCalls, 1);
    const closing = owner.close();
    assert.equal(owner.drain(), closing);
    await closing;
    assert.equal(owner.physicallyClosed, true);
    assert.equal(ram.closeCalls, 1);
    assert.ok(ram.nodes.has(database), "closing never removes the database");
  }
});

test("S2a rejects privacy, sidecars, links, changed identities and unknown headers without replacement", async () => {
  const cases = [
    {
      name: "broad root",
      mutate: (r) => {
        r.nodes.get(root).mode = 0o40755n;
      },
      opens: 0,
    },
    {
      name: "native ACL denial",
      mutate: (r) => {
        r.privacyDenied = root;
      },
      opens: 0,
    },
    {
      name: "hard link",
      mutate: (r) => {
        r.nodes.get(database).nlink = 2n;
      },
      opens: 0,
    },
    {
      name: "symlink",
      mutate: (r) => {
        r.nodes.get(database).kind = "link";
      },
      opens: 0,
    },
    {
      name: "unknown journal",
      mutate: (r) => {
        r.add(database + "-journal", "file");
      },
      opens: 0,
    },
    {
      name: "WAL header",
      mutate: (r) => {
        r.nodes.get(database).bytes[18] = 2;
      },
      opens: 1,
    },
    {
      name: "short header",
      mutate: (r) => {
        r.nodes.get(database).bytes = Buffer.alloc(99);
      },
      opens: 1,
    },
    {
      name: "wrong magic",
      mutate: (r) => {
        r.nodes.get(database).bytes[0] = 0;
      },
      opens: 1,
    },
  ];
  for (const entry of cases) {
    const { ram, owner } = await fixture(true);
    entry.mutate(ram);
    await assert.rejects(owner.open(), undefined, entry.name);
    assert.equal(ram.openCalls, entry.opens, entry.name);
    await assert.rejects(owner.drain());
    assert.equal(owner.physicallyClosed, true);
    assert.equal(ram.closeCalls, entry.opens);
    assert.ok(ram.nodes.has(database));
  }
  for (const kind of ["directory", "named", "descriptor"]) {
    const { ram, owner } = await fixture(true);
    await owner.open();
    if (kind === "directory") ram.add(root, "directory");
    if (kind === "named") ram.add(database, "file", sqliteHeader());
    if (kind === "descriptor") ram.fdReplacement = { ...ram.nodes.get(database), ino: 999n };
    await assert.rejects(owner.verify(), /replaced|identity/);
    await assert.rejects(owner.open(), /replaced|identity/);
    await assert.rejects(owner.drain(), /replaced|identity/);
    assert.equal(ram.openCalls, 1);
    assert.equal(ram.closeCalls, 1);
    assert.equal(owner.physicallyClosed, true);
  }
});

test("S2a close waits for pending open or verification and then the FIRST native close", async () => {
  for (const phase of ["open", "verify"]) {
    const { ram, owner } = await fixture(true);
    const gate = deferred();
    ram.closeGate = deferred();
    let pending;
    if (phase === "open") {
      ram.openGate = gate;
      pending = owner.open();
      await ram.openEntered.promise;
    } else {
      await owner.open();
      ram.privacyGate = gate;
      pending = owner.verify();
      await ram.privacyEntered.promise;
    }
    const operationRejected = assert.rejects(pending, /stopped/);
    const closing = owner.close();
    const closeRejected = assert.rejects(closing, /stopped/);
    assert.equal(owner.drain(), closing);
    await flush();
    assert.equal(ram.closeCalls, 0, phase);
    assert.equal(owner.physicallyClosed, false);
    gate.resolve();
    await ram.closeEntered.promise;
    assert.equal(ram.file.fd, -1);
    assert.equal(owner.physicallyClosed, false, "fd=-1 cannot release original close ownership");
    ram.closeGate.resolve();
    await Promise.all([operationRejected, closeRejected]);
    assert.equal(ram.openCalls, 1);
    assert.equal(ram.closeCalls, 1);
    assert.equal(owner.physicallyClosed, true);
  }
});

test("S2a rejected native close preserves its original owner and never retries or reopens", async () => {
  const { ram, owner } = await fixture();
  await owner.open();
  ram.closeError = new Error("RAM native close failed");
  const closing = owner.close();
  await assert.rejects(closing, /physical close is unconfirmed/);
  assert.equal(owner.physicallyClosed, false);
  assert.equal(owner.close(), closing);
  assert.equal(owner.drain(), closing);
  await assert.rejects(owner.open(), /closed/);
  await assert.rejects(owner.verify(), /not available/);
  assert.equal(ram.openCalls, 1);
  assert.equal(ram.closeCalls, 1);
  assert.ok(ram.nodes.has(database));
});
