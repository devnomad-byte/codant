// Finite metadata/IO/private-map units. Actual Runtime producer/owner evidence remains G/H/I/J.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { getSystemErrorMap } from "node:util";
import test from "node:test";
import { corePorts, createSourceLoader, deny, sourceUrl } from "./fixtures/source-vm.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const denied = (label) => () => deny(label);

const sources = {
  "core/ant/hunt-artifact": "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/ant/file-version": "f0ae999de542eb3d04a9d979e53ab59f61bfc47888c4ef562924a7342fe0aeff",
  "core/ant/hunt-snapshot-metadata":
    "071f168582fe38be93dc24c275203e955691c4064521c0aec513d01d95fa70e1",
  "core/ant/hunt-snapshot-files":
    "b2af127381c63e95cedf24314385fd1e02edc47a14fca8b9e579e4857211ee78",
  "core/ant/hunt-snapshot-io": "916918b9363e5152c27952a4164e4c467f9bbe18a0fe4e40c4ccff57ae10af1e",
  "core/ant/hunt-snapshot-private":
    "9030903b70a7cae05f2ea3574c88cdcbd15fe6a495f0bd8ee76824c12552fa5c",
  "core/ant/hunt-snapshot-private-objects":
    "2ba9e2f99e6ebdcfc5f4431cdc7237f3b1c39dc1eeca9a9d37d927cf03cf3ac2",
  "core/ant/hunt-git-index": "7933b7bc93f5a9545a68cb4d9c1fcc0f597cd30fb32c6dabb84b5e04f931435c",
  "core/ant/hunt-git-working-selection":
    "3e3dfe58cdad08236e0a31916fc0aaa327492b3e9a4b5aea3f830ad12f50a7d3",
  "core/ant/hunt-git-ignore": "4a07d5b192030a7dd4417a44540bb63b359cf5095d001e57d9a3cb5c5efb9e87",
  "core/ant/hunt-git-ignore-inputs":
    "4aa0947145dc43c8a237cb902bd7913e98a022fec311d503a9a0f90de413305f",
  "core/ant/directory-name-bytes":
    "041e2b466099371674c93b427d9660f821f6747e451c5acd4953c2cc1f53b57d",
  "core/platform": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
};
const loaderSHA256 = "e60453519ef4b815fe2e7c60e493217e7563296342705b3ced26eb5e13ac442f";
for (const [name, sha256] of Object.entries(sources))
  assert.equal(hash(readFileSync(new URL(sourceUrl(name)))), sha256, name);
assert.equal(
  hash(readFileSync(new URL("./fixtures/source-vm.mjs", import.meta.url))),
  loaderSHA256,
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function finiteFileSystem() {
  // External finite FS/FD facts; Artifact manifest bytes/identity remain real.
  const state = {
    privatePaths: new Set(),
    directories: new Map(),
    files: new Map(),
    calls: [],
    nextFd: 900,
    nextInode: 1000n,
    maxWrite: Infinity,
    maxRead: Infinity,
    autoClose: false,
    onCall: undefined,
    onAcceptedWrite: undefined,
    hold: new Set(),
    accepted: [],
    closeThrow: undefined,
    failStat: undefined,
  };
  for (const path of ["/", "/owned", "/owned/user", "/owned/project"])
    state.directories.set(path, {
      path,
      ino: ++state.nextInode,
      mode: path === "/" || path === "/owned" ? 0o755 : 0o700,
    });
  const log = (call) => {
    state.calls.push(call);
    state.onCall?.(call);
  };
  const withinFixture = (path) => {
    assert.equal(typeof path, "string");
    const ancestors = ["/", "/owned", "/owned/user", "/owned/project"];
    const privateRoots = ["/owned/data", "/owned/user/.codant"];
    const allowed =
      state.privatePaths.has(path) ||
      ancestors.includes(path) ||
      privateRoots.some((root) => {
        if (path === root || path === root + "/artifacts") return true;
        if (!path.startsWith(root + "/artifacts/")) return false;
        const rest = path.slice((root + "/artifacts/").length).split("/");
        return (
          (rest.length === 1 ||
            (rest.length === 2 && ["manifest.jsonl", "baseline"].includes(rest[1]))) &&
          /^[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}$/u.test(rest[0])
        );
      });
    assert.ok(allowed && !path.includes("\0"), "unknown product IO path DENY");
    assert.equal(posix.normalize(path), path);
    return path;
  };
  const missing = () =>
    Object.assign(new Error("finite original path is absent"), { code: "ENOENT" });
  const facts = (record, directory) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt((directory ? (record.mode ?? 0o700) : 0o600) | (directory ? 0o040000 : 0o100000)),
    uid: 7000n,
    nlink: 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  });
  const originalPath = (path) =>
    state.directories.get(path) ??
    state.files.get(path) ??
    (() => {
      throw missing();
    })();
  const acceptedOriginal = (kind, record, result) => {
    assert.ok(["manifest-open", "manifest-write", "manifest-read"].includes(kind));
    assert.ok(record.path.endsWith("/manifest.jsonl"));
    const original = deferred();
    const fact = { kind, record, original, succeed: () => original.resolve(result) };
    state.accepted.push(fact);
    if (!state.hold.has(kind)) fact.succeed();
    return original.promise;
  };
  const ports = {
    async mkdir(path, options) {
      withinFixture(path);
      assert.ok(options === undefined || typeof options === "object");
      log({ kind: "mkdir", path, options });
      if (state.directories.has(path) && options?.recursive !== true)
        throw Object.assign(new Error("finite original directory already exists"), {
          code: "EEXIST",
        });
      if (!state.directories.has(path))
        state.directories.set(path, { path, ino: ++state.nextInode });
    },
    async lstat(path, options) {
      withinFixture(path);
      assert.equal(options?.bigint, true);
      const record = originalPath(path);
      log({ kind: "lstat", path, record });
      return facts(record, state.directories.has(path));
    },
    async realpath(path) {
      withinFixture(path);
      originalPath(path);
      log({ kind: "realpath", path });
      return path;
    },
    open(path, flags, mode) {
      withinFixture(path);
      // Node wx+ is exclusive read/write. wx alone cannot read the same original FD for hash.
      assert.equal(flags, "wx+", "artifact requires exclusive same-FD read/write provenance");
      assert.equal(mode, 0o600);
      assert.equal(state.files.has(path), false);
      const record = {
        path,
        flags,
        ino: ++state.nextInode,
        fd: ++state.nextFd,
        bytes: Buffer.alloc(0),
        cursor: 0,
        writes: 0,
        reads: 0,
        syncs: 0,
        closes: 0,
        close: deferred(),
        closed: false,
      };
      state.files.set(path, record);
      log({ kind: "open", path, flags, record });
      const handle = {
        get fd() {
          return record.closed ? -1 : record.fd;
        },
        write(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) && length >= 0 && offset + length <= buffer.length,
          );
          assert.ok(position === null || (Number.isSafeInteger(position) && position >= 0));
          const bytesWritten = Math.min(length, state.maxWrite);
          const written = Buffer.from(buffer.subarray(offset, offset + bytesWritten));
          const at = position ?? record.cursor;
          const bytes = Buffer.alloc(Math.max(record.bytes.length, at + bytesWritten));
          record.bytes.copy(bytes);
          written.copy(bytes, at);
          record.bytes = bytes;
          if (position === null) record.cursor += bytesWritten;
          record.writes++;
          log({ kind: "write", path, buffer: written, bytesWritten, position: at, record });
          state.onAcceptedWrite?.(record, written);
          return acceptedOriginal("manifest-write", record, { bytesWritten, buffer });
        },
        read(buffer, offset, length, position) {
          assert.equal(record.flags, "wx+");
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 65536 &&
              offset + length <= buffer.length,
          );
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const bytesRead = Math.min(
            length,
            state.maxRead,
            Math.max(0, record.bytes.length - position),
          );
          record.bytes.copy(buffer, offset, position, position + bytesRead);
          record.reads++;
          log({ kind: "read", path, bytesRead, position, record });
          return acceptedOriginal("manifest-read", record, { bytesRead, buffer });
        },
        async stat(options) {
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.equal(options?.bigint, true);
          log({ kind: "stat", path, fd: record.fd, record });
          if (state.failStat !== undefined) throw state.failStat;
          return facts(record, false);
        },
        async sync() {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          record.syncs++;
          log({ kind: "sync", path, record });
        },
        close() {
          record.closes++;
          assert.equal(record.closes, 1, "first native close is the one original capability");
          log({ kind: "close", path, record, promise: record.close.promise });
          if (state.closeThrow !== undefined) throw state.closeThrow;
          void record.close.promise.then(
            () => {
              record.closed = true;
            },
            () => undefined,
          );
          if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
          return record.close.promise;
        },
      };
      record.handle = handle;
      return acceptedOriginal("manifest-open", record, handle);
    },
  };
  return {
    state,
    ports,
    withinFixture,
    facts: (path) => facts(originalPath(path), state.directories.has(path)),
  };
}
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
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
const flush = async () => {
  for (let i = 0; i < 192; i++) await Promise.resolve();
};
function containsCause(error, expected, seen = new Set()) {
  if (error === expected) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    containsCause(error.cause, expected, seen) ||
    (Array.isArray(error.errors) &&
      error.errors.some((item) => containsCause(item, expected, seen)))
  );
}

const until = async (predicate, label) => {
  for (let i = 0; i < 16384; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("finite microtask boundary: " + label);
};
function finiteSnapshotPorts(fileSystem, options) {
  // Only external original Dir/FD and byte/metadata facts. No production scanner/owner logic.
  const originalRoot = fileSystem.state.directories.get(ROOT);
  assert.ok(originalRoot);
  const rows = new Map([[ROOT, { ...originalRoot, kind: "directory" }]]);
  const metadataPaths = new Set([
    "/owned/.git/HEAD",
    "/owned/.git/index",
    "/owned/.git/worktrees/fixture/HEAD",
    "/owned/.git/worktrees/fixture/index",
    ...(options.metadata ?? []).map((entry) => entry.path),
  ]);
  for (const path of metadataPaths) {
    assert.ok(
      /^\/owned\/\.git\/(?:worktrees\/fixture\/)?(?:HEAD|index|sharedindex\.[a-f0-9]{40}|sharedindex\.[a-f0-9]{64})$/u.test(
        path,
      ),
      "DENY unknown metadata fixture input",
    );
  }
  const state = {
    rows,
    calls: [],
    handles: [],
    accepted: [],
    hold: new Set(),
    fail: new Map(),
    maxRead: 11003,
    maxWrite: 7001,
    autoClose: options.autoClose === true,
    nextFd: 2100,
    nextInode: 6000n,
    beforeCall: undefined,
    payloadNameAllowed: () => false,
  };
  for (const path of [
    "/",
    "/owned",
    "/owned/.git",
    ...(options.linked ? ["/owned/.git/worktrees", "/owned/.git/worktrees/fixture"] : []),
  ]) {
    const existing = fileSystem.state.directories.get(path);
    const record = existing ?? { path, ino: ++state.nextInode, mode: 0o700 };
    fileSystem.state.directories.set(path, record);
    rows.set(path, { ...record, kind: "directory", mtimeNs: 11n, ctimeNs: 11n });
  }
  for (const input of [...(options.input ?? []), ...(options.metadata ?? [])]) {
    assert.equal(typeof input.path, "string");
    assert.ok(
      (input.path.startsWith(ROOT + "/") || metadataPaths.has(input.path)) &&
        posix.normalize(input.path) === input.path,
    );
    assert.equal(rows.has(input.path), false);
    assert.ok(["directory", "file", "link"].includes(input.kind));
    rows.set(input.path, {
      ...input,
      ino: ++state.nextInode,
      bytes: input.kind === "file" ? Buffer.from(input.bytes ?? []) : undefined,
      link: input.kind === "link" ? Buffer.from(input.link ?? []) : undefined,
      mode:
        input.mode ?? (input.kind === "directory" ? 0o755 : input.kind === "link" ? 0o777 : 0o644),
      mtimeNs: 11n,
      ctimeNs: 11n,
    });
  }
  const missing = () =>
    Object.assign(new Error("original finite source is absent"), { code: "ENOENT" });
  const row = (path) =>
    rows.get(path) ??
    (() => {
      throw missing();
    })();
  const fact = (record) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size:
      record.declaredSize ??
      BigInt(
        record.kind === "file"
          ? record.bytes.length
          : record.kind === "link"
            ? record.link.length
            : 0,
      ),
    mode: BigInt(
      record.mode |
        (record.kind === "directory" ? 0o040000 : record.kind === "link" ? 0o120000 : 0o100000),
    ),
    uid: 7000n,
    nlink: record.nlink ?? 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => record.kind === "directory",
    isFile: () => record.kind === "file",
    isSymbolicLink: () => record.kind === "link",
  });
  const accepted = (kind, path, result, detail = {}) => {
    const original = deferred();
    const call = { kind, path, result, original, promise: original.promise, ...detail };
    call.succeed = () => original.resolve(result);
    state.calls.push(call);
    state.beforeCall?.(call);
    const error = state.fail.get(kind + ":" + path);
    if (error !== undefined) original.reject(error);
    else if (state.hold.has(kind + ":" + path)) state.accepted.push(call);
    else call.succeed();
    return original.promise;
  };
  const close = (record, kind) => {
    record.closes++;
    assert.equal(record.closes, 1, "the original first close must never be replaced");
    const call = { kind, path: record.path, original: record.close, record };
    state.calls.push(call);
    state.beforeCall?.(call);
    const failure = state.fail.get(kind + ":" + record.path);
    if (failure !== undefined) throw failure;
    void record.close.promise.then(
      () => {
        record.closed = true;
      },
      () => undefined,
    );
    if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
    return record.close.promise;
  };
  const originalFile = (record, source) => {
    const native = {
      path: record.path,
      record,
      source,
      fd: ++state.nextFd,
      closes: 0,
      closed: false,
      close: deferred(),
    };
    state.handles.push(native);
    const current = () => {
      assert.equal(native.closed, false);
      assert.equal(native.closes, 0);
    };
    const handle = {
      get fd() {
        return native.closed ? -1 : native.fd;
      },
      stat(params) {
        current();
        assert.equal(params?.bigint, true);
        return accepted("fd-stat", record.path, fact(record));
      },
      read(buffer, offset, length, position) {
        current();
        assert.ok(Buffer.isBuffer(buffer));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0);
        assert.ok(
          Number.isSafeInteger(length) &&
            length >= 0 &&
            length <= 65536 &&
            offset + length <= buffer.length,
        );
        assert.ok(Number.isSafeInteger(position) && position >= 0);
        const bytesRead = Math.min(
          length,
          state.maxRead,
          Math.max(0, record.bytes.length - position),
        );
        record.bytes.copy(buffer, offset, position, position + bytesRead);
        return accepted(
          source ? "source-read" : "payload-read",
          record.path,
          {
            bytesRead,
            buffer,
          },
          { position, requested: length, record: native },
        );
      },
      write(buffer, offset, length, position) {
        current();
        assert.equal(source, false);
        assert.ok(Buffer.isBuffer(buffer));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0);
        assert.ok(
          Number.isSafeInteger(length) &&
            length > 0 &&
            length <= 65536 &&
            offset + length <= buffer.length,
        );
        assert.ok(Number.isSafeInteger(position) && position >= 0);
        const bytesWritten = Math.min(length, state.maxWrite);
        const next = Buffer.alloc(Math.max(record.bytes.length, position + bytesWritten));
        record.bytes.copy(next);
        buffer.copy(next, position, offset, offset + bytesWritten);
        record.bytes = next;
        return accepted(
          "payload-write",
          record.path,
          { bytesWritten, buffer },
          { position, requested: length, record: native },
        );
      },
      sync() {
        current();
        assert.equal(source, false);
        return accepted("payload-sync", record.path, undefined);
      },
      close: () => close(native, source ? "source-first-close" : "payload-first-close"),
    };
    native.handle = handle;
    return handle;
  };
  const base = fileSystem.ports;
  const ports = {
    async lstat(path, params) {
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (!rows.has(path)) return base.lstat(path, params);
      assert.equal(params?.bigint, true);
      return accepted("source-lstat", path, fact(row(path)));
    },
    async realpath(path) {
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (!rows.has(path)) return base.realpath(path);
      const record = row(path);
      assert.notEqual(record.kind, "link", "external link target IO denied");
      return accepted("source-realpath", path, record.realPath ?? path);
    },
    async readlink(path, params) {
      const record = row(path);
      assert.equal(record.kind, "link");
      assert.equal(typeof params === "string" ? params : params?.encoding, "buffer");
      return accepted("source-readlink", path, Buffer.from(record.link));
    },
    open(path, flags, mode) {
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (rows.has(path)) {
        const record = row(path);
        assert.equal(record.kind, "file");
        assert.ok(
          flags === "r" ||
            flags ===
              (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)),
          "only exact original readonly flags",
        );
        assert.equal(mode, undefined);
        return accepted("source-open", path, originalFile(record, true), { requestedFlags: flags });
      }
      if (path.endsWith("/manifest.jsonl")) return base.open(path, flags, mode);
      assert.equal(state.payloadNameAllowed(path), true);
      assert.equal(flags, "wx+");
      assert.equal(mode, 0o600);
      assert.equal(fileSystem.state.files.has(path), false);
      const record = {
        path,
        kind: "file",
        ino: ++state.nextInode,
        mode: 0o100600,
        bytes: Buffer.alloc(0),
        mtimeNs: 11n,
        ctimeNs: 11n,
      };
      fileSystem.state.files.set(path, record);
      return accepted("payload-open", path, originalFile(record, false), {
        requestedFlags: flags,
        mode,
      });
    },
  };
  const syncStat = (path, params) => {
    assert.equal(params?.bigint, true);
    if (metadataPaths.has(path) && !rows.has(path)) throw missing();
    if (rows.has(path)) return fact(row(path));
    fileSystem.withinFixture(path);
    return fileSystem.facts(path);
  };
  const syncRealpath = (path) => {
    syncStat(path, { bigint: true });
    return path;
  };
  return { state, ports, fact, metadataPaths, syncStat, syncRealpath };
}

// Small binary external inputs follow Git's documented on-disk format. This serializes
// supplied facts only; the actual production parser must locate and validate every field.
const indexEntry = (version, algorithm, pathname, { extended = false, strip = 0 } = {}) => {
  const name = Buffer.from(pathname),
    oidBytes = algorithm === "sha1" ? 20 : 32,
    fixed = Buffer.alloc(40 + oidBytes + 2 + (extended ? 2 : 0));
  fixed.writeUInt32BE(0o100644, 24);
  fixed.fill(0x11, 40, 40 + oidBytes);
  fixed.writeUInt16BE(name.length | (extended ? 0x4000 : 0), 40 + oidBytes);
  if (extended) fixed.writeUInt16BE(0x4000, 42 + oidBytes);
  if (version === 4) {
    assert.ok(strip >= 0 && strip < 128, "only a supplied one-byte OFS_DELTA value is used");
    return Buffer.concat([fixed, Buffer.from([strip]), name, Buffer.from([0])]);
  }
  const unpadded = Buffer.concat([fixed, name, Buffer.from([0])]);
  return Buffer.concat([unpadded, Buffer.alloc((8 - (unpadded.length % 8)) % 8)]);
};
const indexExtension = (signature, bytes) => {
  assert.equal(Buffer.byteLength(signature), 4);
  const header = Buffer.alloc(8);
  header.write(signature, 0, "ascii");
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
};
const rawIndex = (version, algorithm, entries, extensions = [], omitted = false) => {
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "ascii");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(entries.length, 8);
  const content = Buffer.concat([header, ...entries, ...extensions]);
  const checksum = createHash(algorithm).update(content).digest();
  return Buffer.concat([content, omitted ? Buffer.alloc(checksum.length) : checksum]);
};
const splitIndexFacts = () => {
  const shared = rawIndex(2, "sha1", [indexEntry(2, "sha1", "project/file.txt")]);
  const oid = shared.subarray(-20),
    emptyDelete = Buffer.from("0000000000000001000000000000000000000000", "hex"),
    replaceFirst = Buffer.from("00000001000000020000000200000000000000000000000100000000", "hex");
  const main = rawIndex(
    2,
    "sha1",
    [indexEntry(2, "sha1", "")],
    [indexExtension("link", Buffer.concat([oid, emptyDelete, replaceFirst]))],
  );
  return { shared, main, oid: oid.toString("hex") };
};

// These are supplied Git context/descriptor contracts, not HuntGit or object capabilities.
const inputOptions = ({
  algorithm = "sha1",
  noHead = false,
  linked = false,
  main,
  shared,
  sharedOID,
  ...other
} = {}) => {
  const gitDir = linked ? "/owned/.git/worktrees/fixture" : "/owned/.git";
  const head = Buffer.from(
    noHead ? "ref: refs/heads/main\n" : "a".repeat(algorithm === "sha1" ? 40 : 64) + "\n",
  );
  const metadata = [{ kind: "file", path: gitDir + "/HEAD", bytes: head }];
  if (main !== undefined) metadata.push({ kind: "file", path: gitDir + "/index", bytes: main });
  if (shared !== undefined)
    metadata.push({ kind: "file", path: gitDir + "/sharedindex." + sharedOID, bytes: shared });
  return {
    algorithm,
    noHead,
    linked,
    main,
    shared,
    sharedOID,
    metadata,
    autoClose: true,
    ...other,
  };
};

async function constructors(fileSystem, native) {
  const ports = corePorts({
    ...fileSystem.ports,
    ...native.ports,
    access: denied("unissued executable metadata signature"),
  });
  ports.set("node:fs", {
    ...ports.get("node:fs"),
    constants,
    lstatSync: native.syncStat,
    realpathSync: Object.assign(native.syncRealpath, { native: native.syncRealpath }),
    readlinkSync: denied("unissued metadata link"),
  });
  ports.set("node:path", { ...posix, win32 });
  ports.set("node:os", { homedir: () => "/owned/user" });
  ports.set("node:util", { getSystemErrorMap });
  ports.set("node:crypto", { createHash, randomUUID: () => uuid(201) });
  // Unprepared WorkingSelection.describe rejects before these executable dependencies.
  ports.set(sourceUrl("core/ant/git-read"), {
    fixedGitEnvironment: denied("unprepared Git environment"),
    gitHostPrefix: denied("unprepared Git executable"),
  });
  ports.set(sourceUrl("core/ant/hunt-git-process"), {
    runHuntGitProcess: denied("unprepared Git process"),
  });
  const loader = createSourceLoader();
  const classes = await loader.sourceGraph(
    [
      ["HuntArtifact", "core/ant/hunt-artifact"],
      ["HuntSnapshotMetadata", "core/ant/hunt-snapshot-metadata"],
      ["HuntSnapshotFiles", "core/ant/hunt-snapshot-files"],
      ["HuntSnapshotIO", "core/ant/hunt-snapshot-io"],
      ["HuntSnapshotPrivate", "core/ant/hunt-snapshot-private"],
      ["HuntGitWorkingSelection", "core/ant/hunt-git-working-selection"],
      ["parseCapturedGitIndex", "core/ant/hunt-git-index"],
    ],
    ports,
    {
      Error,
      RangeError,
      AggregateError,
      process: Object.freeze({
        platform: "linux",
        env: Object.freeze({}),
        getuid: () => 7000,
        cwd: () => ROOT,
        kill: deny,
        exit: deny,
      }),
    },
  );
  assert.equal(loader.inventory().sources.length, Object.keys(sources).length);
  assert.deepEqual(
    loader
      .inventory()
      .sources.map(([, sha]) => sha)
      .sort(),
    Object.values(sources).sort(),
  );
  return classes;
}

function dependencyContext(options, guard) {
  const gitDir = options.linked ? "/owned/.git/worktrees/fixture" : "/owned/.git";
  const layout = Object.freeze({
    sourceRoot: ROOT,
    gitDir,
    commonDir: "/owned/.git",
    headPath: gitDir + "/HEAD",
    indexPath: gitDir + "/index",
  });
  const format = Object.freeze({
    objectFormat: options.algorithm,
    repositoryFormatVersion: options.algorithm === "sha1" ? 0 : 1,
    compatObjectFormat: null,
    refStorage: "files",
    refStoragePayload: null,
    worktreeConfig: false,
    preciousObjects: false,
    relativeWorktrees: false,
    submodulePathConfig: false,
  });
  const worktree = Object.freeze({
    source: layout,
    root: "/owned",
    prefix: "project/",
    bare: false,
    assert: guard,
  });
  const issued = new Set();
  const prefix = options.linked ? "common/worktrees/fixture/" : "common/";
  const descriptor = (purpose, name) => {
    const value = Object.freeze({
      purpose,
      sourcePath: gitDir + "/" + name,
      privatePath: prefix + name,
      allowDirectory: purpose === "head",
      source: layout,
    });
    issued.add(value);
    return value;
  };
  const descriptors = [descriptor("head", "HEAD"), descriptor("index", "index")];
  if (options.shared !== undefined)
    descriptors.push(descriptor("shared-index", "sharedindex." + options.sharedOID));
  const current = (value) => {
    guard();
    assert.ok(issued.has(value));
    assert.equal(value.source, layout);
  };
  const git = {
    assertMetadataDescriptor: current,
    assertMetadataDescriptorCurrent: current,
    assertMetadataTargetPath: (value, path) => {
      current(value);
      assert.equal(path, value.sourcePath, "this finite input supplies no redirects");
    },
    authorizeMetadataTarget: denied("unissued metadata target"),
    checkCapturedReferenceName: denied("unissued symbolic metadata reference"),
  };
  return { layout, format, worktree, descriptors, git };
}

const factKeys = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "uid", "nlink"];
const factsOf = (value) => Object.fromEntries(factKeys.map((key) => [key, value[key]]));
const sameFacts = (before, after) => factKeys.every((key) => before[key] === after[key]);
const onlyOriginalCauses = (error, allowed, seen = new Set()) => {
  if (allowed.has(error)) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  const next = new Set(seen).add(error);
  const children = [
    ...(Array.isArray(error.errors) ? error.errors : []),
    ...(error.cause === undefined ? [] : [error.cause]),
  ];
  return children.length > 0 && children.every((child) => onlyOriginalCauses(child, allowed, next));
};

async function withMetadata(options, action) {
  const fileSystem = finiteFileSystem(),
    fs = fileSystem.state;
  fs.autoClose = options.autoClose;
  const native = finiteSnapshotPorts(fileSystem, options),
    state = native.state;
  state.maxRead = 13;
  state.maxWrite = 7;
  if (options.closeFailure !== undefined)
    state.fail.set("source-first-close:/owned/.git/HEAD", options.closeFailure);
  const classes = await constructors(fileSystem, native);
  const controller = new AbortController(),
    guard = () => controller.signal.throwIfAborted();
  const taskId = uuid(options.number);
  const artifact = new classes.HuntArtifact("/owned/data", {
    taskId,
    rootTaskId: taskId,
    parentTaskId: null,
    agentId: uuid(202),
    generation: 7,
    attempt: { logicalTaskId: taskId, ordinal: 0, previousTaskId: null, decisionId: null },
    intentId: null,
    semanticRoot: ROOT,
    sourceExecutionRoot: ROOT,
    ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
  });
  const context = dependencyContext(options, guard),
    baseline = artifact.dir + "/baseline";
  const privateRoot = baseline + "/git-read-view",
    privateFiles = new Set();
  const directories = [
    baseline,
    privateRoot,
    privateRoot + "/common",
    privateRoot + "/worktree",
    privateRoot + "/worktree/project",
    privateRoot + "/common/objects",
    privateRoot + "/common/refs",
    ...(options.linked
      ? [privateRoot + "/common/worktrees", privateRoot + "/common/worktrees/fixture"]
      : []),
  ];
  for (const descriptor of context.descriptors)
    privateFiles.add(privateRoot + "/" + descriptor.privatePath);
  privateFiles.add(privateRoot + "/common/config");
  if (options.linked) privateFiles.add(privateRoot + "/common/worktrees/fixture/commondir");
  for (const path of [...directories, ...privateFiles]) fs.privatePaths.add(path);
  state.payloadNameAllowed = (path) => privateFiles.has(path);
  const handles = new Set(),
    operations = new Set(),
    managed = new Map(),
    payloads = new Map();
  const retains = new Map(),
    outers = [],
    closing = new Map(),
    artifactCloses = [];
  const status = {
    retaining: 0,
    metadataBytes: 0,
    ramBytes: 0,
    failure: undefined,
    failedIO: undefined,
    closeFailures: [],
    captures: [],
    mappings: [],
  };
  const physical = new classes.HuntSnapshotIO({
    handles,
    operations,
    guard,
    notify: () => {},
    rejectIO: (original, error) => {
      status.failedIO ??= original;
      status.failure ??= error;
    },
    rejectClose: (error) => {
      status.failure ??= error;
      status.closeFailures.push(error);
    },
  });
  const beginRetain = () => {
    guard();
    status.retaining++;
  };
  const holdRetain = (original) => {
    if (retains.has(original)) return;
    const observation = observe(original);
    retains.set(original, observation);
    void original.then(
      () => status.retaining--,
      () => status.retaining--,
    );
  };
  const checkManaged = async () => {
    for (const [path, expected] of managed) {
      const actual = await physical.io(() => native.ports.lstat(path, { bigint: true }));
      assert.ok(actual.isDirectory() && !actual.isSymbolicLink());
      assert.ok(sameFacts(expected, actual));
      assert.equal(await physical.io(() => native.ports.realpath(path)), path);
    }
  };
  let initialized;
  const initialize = () =>
    (initialized ??= Promise.resolve().then(async () => {
      await physical.io(() => fileSystem.ports.mkdir(baseline, { mode: 0o700 }));
      const facts = await physical.io(() => native.ports.lstat(baseline, { bigint: true }));
      managed.set(baseline, factsOf(facts));
      await checkManaged();
    }));
  const metadataBudget = (bytes) => {
    guard();
    assert.ok(Number.isSafeInteger(bytes) && bytes >= 0);
    status.metadataBytes += bytes;
    assert.ok(status.metadataBytes <= 32 * 1024 * 1024);
  };
  const files = new classes.HuntSnapshotFiles({
    physical,
    payloads,
    dir: () => baseline,
    boundary: denied("unused ordinary source boundary"),
    same: sameFacts,
    checkManaged,
    metadata: metadataBudget,
    facts: factsOf,
    sourceBytes: () => 0,
    addSourceBytes: denied("unused ordinary payload budget"),
    nextPayloadName: denied("unused ordinary payload name"),
    limits: { fileBytes: 32 * 1024 * 1024, sourceBytes: 2 * 1024 * 1024 * 1024 },
  });
  const metadata = new classes.HuntSnapshotMetadata({
    physical,
    initialize,
    guard,
    assertReadablePath: (path) => {
      assert.ok(state.rows.has(path) || native.metadataPaths.has(path));
    },
    metadata: metadataBudget,
    reserve: (bytes) => {
      guard();
      assert.ok(Number.isSafeInteger(bytes) && bytes >= 0);
      status.ramBytes += bytes;
      assert.ok(status.ramBytes <= 32 * 1024 * 1024);
    },
    facts: factsOf,
    same: sameFacts,
    read: (path, facts, bytes, boundary) => files.readConfig(path, facts, bytes, boundary),
    record: (proof) => artifact.append(proof.kind, guard, proof),
    beginRetain,
  });
  const privateView = new classes.HuntSnapshotPrivate({
    dir: () => baseline,
    physical,
    managed,
    payloads,
    guard,
    facts: factsOf,
    same: sameFacts,
    checkManaged,
    assertCaptured: (captured) => metadata.assertCaptured(captured),
    assertSelection: denied("unissued selection"),
    assertNested: denied("unissued nested input"),
    assertBlob: denied("unissued blob"),
    assertObjectFile: denied("unissued object file"),
    assertObjectStore: denied("unissued object store"),
    beginRetain,
    holdRetain,
  });
  const selection = new classes.HuntGitWorkingSelection({
    git: denied("unprepared selection Git"),
    executable: denied("unprepared selection executable"),
    signal: () => controller.signal,
    guard,
    settled: denied("unprepared selection completion"),
    verifySource: denied("unprepared selection verification"),
    progress: deny,
    register: deny,
    recordProgressFailure: deny,
  });
  const requestClose = () => {
    for (const held of handles) {
      if (closing.has(held)) continue;
      if (held.closeAttempted) {
        if (held.firstClose !== undefined) closing.set(held, held.firstClose);
        continue; // A synchronous failed first dispatch has no return Promise to replace.
      }
      const original = physical.close(held);
      closing.set(held, original);
      observe(original);
    }
  };
  const closeArtifact = (mode = "normal", cause) => {
    const original = artifact.close(mode, cause);
    if (!artifactCloses.includes(original)) artifactCloses.push(original);
    observe(original);
    return original;
  };
  const abort = () => {
    requestClose();
    closeArtifact("interrupted", controller.signal.reason);
  };
  controller.signal.addEventListener("abort", abort, { once: true });
  let view;
  const fx = {
    fs,
    native,
    state,
    status,
    physical,
    handles,
    operations,
    retains,
    artifact,
    controller,
    context,
    metadata,
    selection,
    privateFiles,
    managed,
    payloads,
    parseIndex: classes.parseCapturedGitIndex,
    get file() {
      return fs.files.get(artifact.path);
    },
    get view() {
      return view;
    },
    capture(descriptor) {
      const original = metadata.capture(context.git, descriptor);
      holdRetain(original);
      if (!status.captures.some((entry) => entry.original === original))
        status.captures.push({ descriptor, original, observation: observe(original) });
      return original;
    },
    prepare() {
      const original = initialize().then(() =>
        privateView.prepare(context.layout, context.format, [], context.worktree),
      );
      outers.push({ original, observation: observe(original) });
      void original.then(
        (value) => {
          view = value;
        },
        () => {},
      );
      return original;
    },
    map(captured) {
      const original = view.map(captured);
      status.mappings.push({ captured, original, observation: observe(original) });
      return original;
    },
    assertSettled() {
      physical.assertSettled(status.failure, status.failedIO, status.retaining);
    },
    confirm() {
      for (const held of state.handles)
        if (
          held.closes === 1 &&
          !held.closed &&
          !(options.closeFailure !== undefined && held.path === "/owned/.git/HEAD")
        )
          held.close.resolve();
      for (const file of fs.files.values())
        if (file.closes === 1 && !file.closed) file.close.resolve();
    },
  };
  let failure;
  const errors = [];
  try {
    await artifact.reserve(guard);
    await action(fx);
  } catch (cause) {
    failure = cause;
  } finally {
    try {
      if (
        [...retains.values(), ...outers.map((entry) => entry.observation)].some(
          (entry) => entry.phase === "pending",
        ) &&
        !controller.signal.aborted
      )
        controller.abort(failure ?? new Error("original metadata unit cleanup"));
      requestClose();
      closeArtifact();
      state.autoClose = true;
      fs.autoClose = true;
      for (const accepted of state.accepted) accepted.succeed();
      for (const accepted of fs.accepted) accepted.succeed();
      await until(() => {
        fx.confirm();
        return (
          [...retains.values(), ...outers.map((entry) => entry.observation)].every(
            (entry) => entry.phase !== "pending",
          ) &&
          operations.size === 0 &&
          [...fs.files.values()]
            .filter((file) => file.path === artifact.path)
            .every((file) => file.closes === 1 && file.closed) &&
          state.handles.every(
            (held) =>
              (options.closeFailure !== undefined && held.path === "/owned/.git/HEAD") ||
              (held.closes === 1 && held.closed),
          )
        );
      }, "same accepted IO and all confirmable original closes return");
      const results = await Promise.allSettled([
        ...retains.keys(),
        ...outers.map((entry) => entry.original),
        ...closing.values(),
        ...artifactCloses,
      ]);
      const allowed = new Set([
        ...(controller.signal.aborted ? [controller.signal.reason] : []),
        ...(options.closeFailure === undefined ? [] : [options.closeFailure]),
      ]);
      for (const result of results)
        if (result.status === "rejected" && !onlyOriginalCauses(result.reason, allowed))
          errors.push(result.reason);
      assert.equal(status.retaining, 0);
      assert.equal(operations.size, 0);
      if (options.closeFailure === undefined) fx.assertSettled();
      else {
        assert.equal(handles.size, 1);
        const held = [...handles][0],
          source = state.handles.find((entry) => entry.path === "/owned/.git/HEAD");
        assert.equal(held.handle, source.handle);
        assert.equal(held.closeAttempted, true);
        assert.equal(held.firstClose, undefined);
        assert.equal(source.closes, 1);
        assert.equal(source.closed, false);
        assert.equal(observe(source.close.promise).phase, "pending");
        assert.equal(status.failure, options.closeFailure);
        assert.equal(status.failedIO, undefined);
        assert.deepEqual(status.closeFailures, [options.closeFailure]);
        assert.throws(
          () => fx.assertSettled(),
          (error) => containsCause(error, options.closeFailure),
        );
      }
      artifact.assertSettled();
      assert.equal(artifact.provenance.sha256, hash(fx.file.bytes));
      assert.equal(artifact.provenance.firstCloseConfirmed, true);
      assert.ok(
        [...fs.files.values()]
          .filter((file) => file.path !== artifact.path)
          .every((file) =>
            state.handles.some((held) => held.record === file && held.closes === 1 && held.closed),
          ),
      );
    } catch (cause) {
      errors.push(cause);
    }
    if (options.closeFailure === undefined) controller.signal.removeEventListener("abort", abort);
    // The explicit unknown keeps its Held and cancellation hook; no owner is declared settled.
  }
  if (failure !== undefined || errors.length > 0)
    throw new AggregateError(
      [...new Set([...(failure === undefined ? [] : [failure]), ...errors])],
      "metadata unit assertion/original cleanup failed",
      { cause: failure ?? errors[0] },
    );
}
const rowsOf = (fx, kind) =>
  fx.file.bytes
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.data?.kind === kind)
    .map((row) => row.data);

// A keeps the original four binary datasets. It proves capture/private mapping and parsing,
// not full Inputs/Objects completion or an actual Git-issued descriptor/selection capability.
test("DDD29 C1b1 UNIT A: original HEAD/index/shared bytes survive actual capture, private map and parser", async () => {
  const split = splitIndexFacts();
  const cases = [
    {
      number: 211,
      caste: "worker",
      linked: true,
      main: split.main,
      shared: split.shared,
      sharedOID: split.oid,
    },
    {
      number: 212,
      caste: "scout",
      algorithm: "sha256",
      noHead: true,
      main: rawIndex(4, "sha256", [indexEntry(4, "sha256", "project/file.txt")], [], true),
    },
    {
      number: 213,
      caste: "worker",
      main: rawIndex(3, "sha1", [indexEntry(3, "sha1", "project/sparse.txt", { extended: true })]),
    },
    { number: 214, caste: "scout", algorithm: "sha256", noHead: true },
  ];
  for (const scenario of cases) {
    const options = inputOptions(scenario);
    await withMetadata(options, async (fx) => {
      const { layout, format, descriptors } = fx.context,
        native = fx.state;
      const gates = ["stage", "others"].map((kind) =>
        observe(
          Promise.resolve().then(() =>
            fx.selection.readInventory(fx.metadata, kind, denied("unready private-view sink")),
          ),
        ),
      );
      await until(
        () => gates.every((gate) => gate.phase !== "pending"),
        "real unprepared inventory gate",
      );
      assert.equal(gates.length, 2);
      for (const gate of gates) {
        assert.equal(gate.phase, "rejected");
        assert.equal(gate.error.message, "原Git选择尚未真实完成");
      }
      assert.equal(format.objectFormat, scenario.algorithm ?? "sha1");
      assert.equal(layout.sourceRoot, ROOT);
      assert.equal(
        layout.gitDir,
        scenario.linked ? "/owned/.git/worktrees/fixture" : "/owned/.git",
      );
      assert.equal(layout.commonDir, "/owned/.git");
      assert.equal(layout.headPath, layout.gitDir + "/HEAD");
      assert.equal(layout.indexPath, layout.gitDir + "/index");
      const view = await fx.prepare();
      assert.equal(
        view.gitDir,
        fx.artifact.dir +
          "/baseline/git-read-view/" +
          (scenario.linked ? "common/worktrees/fixture" : "common"),
      );
      const parsed = new Map();
      for (const descriptor of descriptors) {
        assert.equal(descriptor.source, layout);
        const original = fx.capture(descriptor);
        assert.equal(fx.capture(descriptor), original, "capture keeps its original cached Promise");
        const value = await original;
        assert.equal(value.descriptor, descriptor);
        await fx.map(value); // Match the current persistent producer boundary before parsing.
        const proof = value.proof,
          input = options.metadata.find((row) => row.path === descriptor.sourcePath);
        assert.equal(proof.kind, "git-metadata-input");
        assert.equal(proof.purpose, descriptor.purpose);
        assert.equal(proof.path, descriptor.sourcePath);
        assert.equal(proof.privatePath, descriptor.privatePath);
        assert.equal(proof.resourcesClosed, true);
        assert.equal(proof.ramOnly, true);
        const parents = [];
        for (let path = posix.dirname(descriptor.sourcePath); ; path = posix.dirname(path)) {
          parents.push(path);
          if (path === posix.dirname(path)) break;
        }
        assert.deepEqual(
          Array.from(proof.ancestors, (row) => row.path),
          parents.reverse(),
        );
        for (const ancestor of proof.ancestors) {
          const provided = fx.native.fact(native.rows.get(ancestor.path));
          for (const key of factKeys) assert.equal(ancestor.version[key], String(provided[key]));
        }
        const destination = fx.artifact.dir + "/baseline/git-read-view/" + descriptor.privatePath;
        if (input === undefined) {
          assert.equal(descriptor.purpose, "index");
          assert.equal(proof.state, "absent");
          assert.equal(proof.version, undefined);
          assert.equal(proof.bytes, 0);
          assert.equal(proof.sha256, null);
          assert.equal(value.bytes.length, 0);
          assert.deepEqual(JSON.parse(JSON.stringify(proof.negative)), [
            { path: layout.indexPath, code: "ENOENT" },
          ]);
          assert.equal(
            native.handles.some((held) => held.path === layout.indexPath),
            false,
          );
          assert.equal(fx.fs.files.has(destination), false);
          assert.equal(fx.payloads.has(destination), false);
          continue;
        }
        assert.equal(proof.state, "file");
        assert.deepEqual(Array.from(proof.negative), []);
        assert.ok(value.bytes.equals(input.bytes));
        assert.equal(proof.bytes, input.bytes.length);
        assert.equal(proof.sha256, hash(input.bytes));
        const provided = fx.native.fact(native.rows.get(input.path));
        for (const key of factKeys) assert.equal(proof.version[key], String(provided[key]));
        const file = fx.fs.files.get(destination),
          held = native.handles.find((entry) => entry.path === destination);
        assert.ok(file.bytes.equals(input.bytes));
        assert.equal(hash(file.bytes), proof.sha256);
        assert.equal(file.bytes.length, proof.bytes);
        assert.equal(held.record, file);
        assert.equal(held.source, false);
        assert.equal(held.closes, 1);
        assert.equal(held.closed, true);
        assert.equal(held.handle.fd, -1);
        assert.ok(sameFacts(fx.payloads.get(destination), fx.native.fact(file)));
        const opens = native.calls.filter(
          (call) => call.kind === "payload-open" && call.path === destination,
        );
        assert.equal(opens.length, 1);
        assert.equal(opens[0].result, held.handle);
        assert.equal(opens[0].requestedFlags, "wx+");
        assert.equal(opens[0].mode, 0o600);
        const writes = native.calls.filter(
          (call) => call.kind === "payload-write" && call.path === destination,
        );
        const reads = native.calls.filter(
          (call) => call.kind === "payload-read" && call.path === destination,
        );
        assert.equal(
          writes.reduce((bytes, call) => bytes + call.result.bytesWritten, 0),
          input.bytes.length,
        );
        assert.equal(
          reads.reduce((bytes, call) => bytes + call.result.bytesRead, 0),
          input.bytes.length,
        );
        assert.ok(
          writes.every((call) => call.result.bytesWritten > 0 && call.result.bytesWritten <= 7),
        );
        assert.ok(reads.every((call) => call.result.bytesRead > 0 && call.result.bytesRead <= 13));
        assert.equal(
          native.calls.filter((call) => call.kind === "payload-sync" && call.path === destination)
            .length,
          1,
        );
        const source = native.handles.find((entry) => entry.path === input.path);
        assert.equal(source.source, true);
        assert.equal(source.closes, 1);
        assert.equal(source.closed, true);
        const sourceReads = native.calls.filter(
          (call) => call.kind === "source-read" && call.path === input.path,
        );
        assert.equal(
          sourceReads.reduce((bytes, call) => bytes + call.result.bytesRead, 0),
          input.bytes.length,
        );
        assert.equal(sourceReads.at(-1).result.bytesRead, 0, "the original reader confirms EOF");
        assert.ok(
          sourceReads.every((call) => call.result.bytesRead >= 0 && call.result.bytesRead <= 13),
        );
        if (descriptor.purpose !== "head") {
          const result = fx.parseIndex(value.bytes, format.objectFormat, true);
          parsed.set(descriptor.purpose, result);
          assert.equal(result.checksum, scenario.number === 212 ? "omitted" : "verified");
          assert.equal(result.entryFlags.length, 1);
          assert.equal(
            result.entryFlags[0].oid,
            "11".repeat(format.objectFormat === "sha1" ? 20 : 32),
          );
          assert.equal(result.entryFlags[0].mode, 0o100644);
          assert.equal(result.entryFlags[0].stage, 0);
          assert.equal(result.entryFlags[0].skipWorktree, scenario.number === 213);
          assert.ok(
            value.bytes.equals(input.bytes),
            "actual parsing cannot replace the original bytes",
          );
        } else {
          assert.ok(
            value.bytes.equals(
              Buffer.from(
                scenario.noHead
                  ? "ref: refs/heads/main\n"
                  : "a".repeat(format.objectFormat === "sha1" ? 40 : 64) + "\n",
              ),
            ),
          );
        }
      }
      if (scenario.main === undefined) assert.equal(parsed.size, 0);
      else {
        assert.equal(
          scenario.main.readUInt32BE(4),
          scenario.number === 212 ? 4 : scenario.number === 213 ? 3 : 2,
        );
        assert.equal(parsed.get("index").sharedOID, scenario.sharedOID ?? null);
        assert.equal(
          parsed.get("index").entryFlags[0].rawPath.toString("utf8"),
          scenario.shared
            ? ""
            : scenario.number === 213
              ? "project/sparse.txt"
              : "project/file.txt",
        );
      }
      if (scenario.shared) {
        assert.equal(parsed.get("shared-index").checksum, "verified");
        assert.equal(
          parsed.get("shared-index").entryFlags[0].rawPath.toString("utf8"),
          "project/file.txt",
        );
        assert.ok(
          parsed.get("index").splitLink.subarray(0, 20).equals(scenario.shared.subarray(-20)),
        );
      }
      await fx.metadata.check();
      view.assert();
      fx.assertSettled();
      assert.equal(fx.status.captures.length, scenario.shared ? 3 : 2);
      assert.ok(fx.status.captures.every((entry) => entry.observation.phase === "resolved"));
      assert.ok(fx.status.mappings.every((entry) => entry.observation.phase === "resolved"));
      const proofRows = rowsOf(fx, "git-metadata-input");
      assert.equal(proofRows.length, fx.status.captures.length);
      for (const [index, row] of proofRows.entries())
        assert.deepEqual(
          row,
          JSON.parse(JSON.stringify(fx.status.captures[index].observation.value.proof)),
        );
      assert.equal(
        fx.status.ramBytes,
        options.metadata.reduce((bytes, row) => bytes + row.bytes.length, 0),
      );
      assert.ok(
        fx.status.metadataBytes >=
          Buffer.byteLength(JSON.stringify(proofRows)) - proofRows.length - 1,
      );
      assert.equal(
        rowsOf(fx, "git-inputs-retained").length,
        0,
        "these finite layers do not complete Inputs/Objects",
      );
      const header = fx.file.bytes
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((row) => row.kind === "header");
      assert.equal(header.taskId, fx.artifact.identity.taskId);
      assert.equal(header.agentId, fx.artifact.identity.agentId);
      assert.equal(header.generation, fx.artifact.identity.generation);
      assert.equal(
        fx.fs.calls.filter((call) => call.kind === "mkdir" && call.path.endsWith("/baseline"))
          .length,
        1,
      );
      const opens = native.calls.filter((call) => call.kind === "source-open");
      assert.equal(opens.length, options.metadata.length);
      assert.ok(
        opens.every(
          (call) =>
            call.requestedFlags ===
            (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)),
        ),
      );
      assert.ok(
        native.calls.some(
          (call) => call.kind === "payload-write" && call.result.bytesWritten === 7,
        ),
      );
      assert.ok(
        native.calls.some((call) => call.kind === "source-read" && call.result.bytesRead === 13),
      );
    });
  }
});

// 224–226 remain the exact malformed byte cases already FIRST verified by Runtime NEW J:
// wiki052-index-retention-FIRST. They are not re-executed by this finite unit slice.
// B proves the original physical Held/accepted Promise/first-close contract, not TaskRecord/done/lease.
test("DDD29 C1b1 UNIT B: original accepted metadata IO and failed first dispatch keep their real ownership facts", async () => {
  const main = rawIndex(2, "sha1", [indexEntry(2, "sha1", "project/file.txt")]);
  for (const [number, heldKind] of [
    [221, "source-read"],
    [222, "source-open"],
  ]) {
    await withMetadata(inputOptions({ number, main, autoClose: false }), async (fx) => {
      const native = fx.state,
        headPath = "/owned/.git/HEAD";
      native.hold.add(heldKind + ":" + headPath);
      const original = fx.capture(fx.context.descriptors[0]),
        capture = observe(original);
      await until(
        () => native.accepted.some((call) => call.kind === heldKind),
        "accepted original metadata IO",
      );
      const accepted = native.accepted.find((call) => call.kind === heldKind),
        acceptedObservation = observe(accepted.promise),
        source = native.handles.find((entry) => entry.path === headPath),
        opening = native.calls.find(
          (call) => call.kind === "source-open" && call.path === headPath,
        ),
        held = [...fx.handles].find((entry) => entry.opening === opening.promise),
        boundary = native.calls.length;
      assert.ok(held);
      assert.equal(accepted.promise, accepted.original.promise);
      assert.equal(opening.promise, opening.original.promise);
      assert.equal(opening.result, source.handle);
      assert.equal(capture.phase, "pending");
      assert.equal(acceptedObservation.phase, "pending");
      assert.equal(fx.operations.has(accepted.promise), true);
      assert.equal(held.closeAttempted, false);
      assert.equal(held.firstClose, undefined);
      if (heldKind === "source-open") assert.equal(held.handle, undefined);
      else assert.equal(held.handle, source.handle);
      const cause = new Error("original metadata capture cancelled");
      fx.controller.abort(cause);
      assert.equal(fx.controller.signal.reason, cause);
      await until(
        () => fx.file.closes === 1,
        "actual interrupted Artifact requests original close",
      );
      if (heldKind === "source-open") {
        assert.equal(source.closes, 0, "late opening remains the same original acquisition");
        assert.equal(held.handle, undefined);
        assert.equal(held.closeAttempted, false);
        fx.confirm();
        await flush();
        assert.equal(capture.phase, "pending");
        assert.throws(() => fx.assertSettled());
        assert.equal(fx.handles.has(held), true);
        assert.equal(held.opening, opening.promise);
        accepted.succeed();
        await until(() => source.closes === 1, "late same FD receives its one original close");
      } else {
        await until(
          () => source.closes === 1,
          "first close dispatch does not wait accepted source read",
        );
        assert.equal(held.handle, source.handle);
        assert.equal(held.closeAttempted, true);
        assert.equal(held.firstClose, source.close.promise);
        fx.confirm();
        await flush();
        assert.equal(source.closed, true);
        assert.equal(
          capture.phase,
          "pending",
          "confirmed first close cannot replace accepted read",
        );
        assert.equal(acceptedObservation.phase, "pending");
        assert.equal(fx.operations.has(accepted.promise), true);
        assert.throws(() => fx.assertSettled());
        accepted.succeed();
      }
      assert.equal(held.opening, opening.promise);
      assert.equal(held.handle, source.handle);
      assert.equal(held.closeAttempted, true);
      assert.equal(held.firstClose, source.close.promise);
      fx.confirm();
      await until(
        () => capture.phase === "rejected" && fx.status.retaining === 0 && fx.operations.size === 0,
        "same capture returns only after accepted IO and original close",
      );
      assert.equal(capture.error, cause);
      assert.equal(acceptedObservation.phase, "resolved");
      assert.equal(source.closes, 1);
      assert.equal(source.closed, true);
      assert.equal(source.handle.fd, -1);
      assert.equal(held.firstClose, source.close.promise);
      assert.equal(fx.handles.has(held), false);
      assert.equal(fx.file.closes, 1);
      assert.equal(fx.file.closed, true);
      assert.equal(fx.status.failure, undefined, "signal revocation is not an invented IO failure");
      assert.equal(fx.status.failedIO, undefined);
      assert.deepEqual(fx.status.closeFailures, []);
      assert.equal(
        native.calls
          .slice(boundary)
          .filter((call) =>
            [
              "fd-stat",
              "source-read",
              "payload-write",
              "payload-read",
              "payload-sync",
              "source-open",
              "payload-open",
            ].includes(call.kind),
          ).length,
        0,
      );
      assert.equal(native.handles.length, 1);
      assert.equal(fx.status.captures.length, 1);
      assert.equal(fx.status.captures[0].original, original);
      assert.equal(fx.status.mappings.length, 0);
      assert.equal(rowsOf(fx, "git-metadata-input").length, 0);
      assert.equal(rowsOf(fx, "git-inputs-retained").length, 0);
      fx.assertSettled();
    });
  }
  const failure = new Error("original metadata first close threw");
  await withMetadata(inputOptions({ number: 223, main, closeFailure: failure }), async (fx) => {
    const original = fx.capture(fx.context.descriptors[0]),
      capture = observe(original);
    await until(
      () => capture.phase === "rejected",
      "actual first-close failure rejects same metadata capture",
    );
    const native = fx.state,
      source = native.handles.find((entry) => entry.path === "/owned/.git/HEAD"),
      opening = native.calls.find((call) => call.kind === "source-open"),
      held = [...fx.handles][0];
    assert.equal(fx.handles.size, 1);
    assert.equal(held.opening, opening.promise);
    assert.equal(held.handle, source.handle);
    assert.equal(held.closeAttempted, true);
    assert.equal(
      held.firstClose,
      undefined,
      "synchronous native throw returned no first-close Promise",
    );
    assert.equal(source.closes, 1);
    assert.equal(source.closed, false);
    assert.equal(source.handle.fd, source.fd);
    assert.equal(
      observe(source.close.promise).phase,
      "pending",
      "unused native deferred is never confirmed",
    );
    assert.equal(containsCause(capture.error, failure), true);
    assert.equal(onlyOriginalCauses(capture.error, new Set([failure])), true);
    assert.equal(fx.status.failure, failure);
    assert.equal(fx.status.failedIO, undefined);
    assert.deepEqual(fx.status.closeFailures, [failure]);
    assert.equal(fx.status.retaining, 0);
    assert.equal(fx.operations.size, 0);
    assert.throws(
      () => fx.assertSettled(),
      (error) => containsCause(error, failure),
    );
    await flush();
    assert.equal(source.closes, 1, "unknown first dispatch is never retried");
    assert.equal(native.calls.filter((call) => call.kind === "source-first-close").length, 1);
    assert.equal(native.handles.length, 1);
    assert.equal(fx.status.captures[0].original, original);
    assert.equal(fx.status.mappings.length, 0);
    assert.equal(rowsOf(fx, "git-metadata-input").length, 0);
    assert.equal(rowsOf(fx, "git-inputs-retained").length, 0);
  });
});
