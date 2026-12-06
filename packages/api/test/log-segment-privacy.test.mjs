// DDD39: real RuntimeLogs source with RAM-only filesystem and privacy ports.
// No daemon, model, network, subprocess, native fixture, or cleanup command is used.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { corePorts, createSourceLoader, deferred, deny, sourceUrl } from "./fixtures/source-vm.mjs";
import { ramAppendFiles } from "./fixtures/ram-append-files.mjs";

const runtimeId = "00000000-0000-4000-8000-000000000039";
const dayMs = 24 * 60 * 60 * 1000;

async function fixture(t, name, createNative) {
  // This is a virtual path only; ramAppendFiles pre-creates the root in memory.
  const root = path.resolve("RAM-DDD39-log-privacy", name);
  const volumeRoot = path.parse(root).root;
  const ram = ramAppendFiles(root);
  // Ancestors are fictional directory metadata, never reads of these host paths.
  const ancestors = new Map();
  for (let current = path.dirname(root); ; current = path.dirname(current)) {
    ancestors.set(current, { ino: 10000 + ancestors.size });
    if (path.dirname(current) === current) break;
  }
  const privacyChecks = [];
  const ancestorChecks = [];
  const promiseRealpaths = [];
  const nativeRealpaths = [];
  const opened = [];
  const closed = [];
  const events = [];
  const stderr = [];
  let rejectPrivacy = () => false;
  let rejectAncestor = () => false;
  let brokenPromiseVolumeRoot = false;
  let readerClosed = false;
  let now = Date.UTC(2026, 9, 30, 12);

  class ClockDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }

  const ancestorFacts = (name, options) => {
    const ancestor = ancestors.get(path.resolve(String(name)));
    if (ancestor === undefined) return undefined;
    const number = (value) => (options?.bigint ? BigInt(value) : value);
    return {
      dev: number(1),
      ino: number(ancestor.ino),
      mode: number(0o40755),
      uid: number(0),
      gid: number(0),
      nlink: number(1),
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    };
  };
  const canonicalRealpath = async (name) => {
    const target = path.resolve(String(name));
    return ancestors.has(target) ? target : ram.fs.realpath(name);
  };
  const fs = {
    ...ram.fs,
    lstat: async (name, options) => ancestorFacts(name, options) ?? ram.fs.lstat(name, options),
    stat: async (name, options) => ancestorFacts(name, options) ?? ram.fs.stat(name, options),
    realpath: async (name) => {
      const target = path.resolve(String(name));
      promiseRealpaths.push(target);
      if (brokenPromiseVolumeRoot && target === volumeRoot) return target.slice(0, -1);
      return canonicalRealpath(name);
    },
    open: async (...args) => {
      const handle = await ram.fs.open(...args);
      const close = handle.close.bind(handle);
      for (const method of ["write", "writeFile", "appendFile"]) {
        const originalWrite = handle[method].bind(handle);
        handle[method] = async (...writeArgs) => {
          events.push({ kind: "write", fd: handle.fd });
          return originalWrite(...writeArgs);
        };
      }
      handle.close = async () => {
        closed.push(handle);
        await close();
      };
      opened.push({ path: path.resolve(String(args[0])), handle });
      return handle;
    },
  };
  const ports = corePorts(fs);
  const fsNode = ports.get("node:fs");
  const nativeRealpath = (name, optionsOrCallback, maybeCallback) => {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    assert.equal(typeof callback, "function", "native realpath requires its original callback");
    nativeRealpaths.push(path.resolve(String(name)));
    void canonicalRealpath(name).then(
      (value) => callback(null, value),
      (error) => callback(error),
    );
  };
  ports.set("node:fs", {
    ...fsNode,
    realpath: Object.assign(() => deny("unexpected non-native callback realpath"), {
      native: nativeRealpath,
    }),
  });
  ports.set("node:util", { promisify });
  ports.set("@codant/core/platform", {
    usesNativeWindowsPrivateStorage: () => createNative !== undefined,
    createWindowsRuntimeLogObject:
      createNative ?? (() => deny("unexpected native storage creation")),
    WindowsPrivateStoragePins: class {
      pin() {
        deny("unexpected native storage pin");
      }
      close() {}
    },
    filesystemPathKey: (name) => {
      const normalized = String(name).replaceAll(path.sep, "/");
      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    },
    assertPrivateRuntimePath: async (name, facts, fd) => {
      const target = path.resolve(String(name));
      assert.ok(target === root || target.startsWith(root + path.sep), "bounded privacy path");
      assert.equal(facts.isSymbolicLink(), false);
      privacyChecks.push({ path: target, directory: facts.isDirectory(), fd });
      events.push({ kind: "privacy", path: target, fd });
      if (rejectPrivacy(target, facts, fd)) throw new Error("RAM privacy rejected");
    },
  });
  ports.set("@codant/core/runtime-ancestor-integrity", {
    assertRuntimeAncestorIntegrity: async (name, facts) => {
      const target = path.resolve(String(name));
      assert.ok(ancestors.has(target), "only declared fictional ancestors are checked");
      assert.equal(facts.isDirectory(), true);
      assert.equal(facts.isSymbolicLink(), false);
      ancestorChecks.push(target);
      events.push({ kind: "ancestor", path: target });
      if (rejectAncestor(target, facts)) throw new Error("RAM ancestor integrity rejected");
    },
  });
  ports.set(sourceUrl("api/log-reader"), {
    LogReader: class {
      constructor(actualRoot) {
        assert.equal(actualRoot, root);
      }
      list() {
        return deny("unexpected log reader list");
      }
      read() {
        return deny("unexpected log reader read");
      }
      async close() {
        readerClosed = true;
      }
    },
  });
  const { sourceGraph } = createSourceLoader();
  const { RuntimeLogs } = await sourceGraph([["RuntimeLogs", "api/runtime-logs"]], ports, {
    Date: ClockDate,
    Error,
    AggregateError,
    process: { stderr: { write: (value) => (stderr.push(String(value)), true) } },
  });
  const logs = new RuntimeLogs(root, runtimeId);
  t.after(async () => {
    if (!logs.physicallyClosed) await logs.close();
    assert.equal(logs.physicallyClosed, true, "original logger is physically closed");
    assert.equal(ram.active.size, 0, "all RAM handles have physically closed");
    assert.equal(readerClosed, true, "the original reader closed");
  });
  return {
    root,
    volumeRoot,
    ram,
    logs,
    privacyChecks,
    ancestorChecks,
    promiseRealpaths,
    nativeRealpaths,
    opened,
    closed,
    events,
    stderr,
    reject: (predicate) => {
      rejectPrivacy = predicate;
    },
    rejectAncestor: (predicate) => {
      rejectAncestor = predicate;
    },
    emulateBunPromiseRoot: () => {
      brokenPromiseVolumeRoot = true;
    },
    promiseRealpath: (name) => fs.realpath(name),
    nextDay: () => {
      now += dayMs;
    },
    writes: () => ram.calls.filter((call) => call.kind === "RAM-write"),
  };
}

test("DDD39 private segments: closing preserves a pending original native creator", async (t) => {
  const started = deferred();
  const ready = deferred();
  const unknown = new Error("RAM original native close is unconfirmed");
  let confirmed = false;
  let createCalls = 0;
  let drains = 0;
  const fx = await fixture(t, "native-close-unknown", (_path, _parent, assertCurrent) => {
    createCalls++;
    started.resolve(assertCurrent);
    return {
      ready: ready.promise,
      hasClosedNameCollision: () => false,
      assertSettled() {
        if (!confirmed) throw unknown;
      },
      async drain() {
        drains++;
        if (!confirmed) throw unknown;
      },
    };
  });
  fx.logs.daemon("starting");
  const assertCurrent = await started.promise;
  const closing = fx.logs.close();
  const rejected = assert.rejects(closing, /日志原文件关闭尚未确认/);
  assert.doesNotThrow(assertCurrent, "closing must drain the original accepted record");
  ready.reject(unknown);
  await rejected;
  assert.equal(fx.logs.physicallyClosed, false);
  assert.equal(fx.logs.status().confirmed, 0);
  assert.equal(fx.logs.status().unconfirmed, 1);
  assert.equal(fx.opened.length, 0);
  confirmed = true;
  await fx.logs.close();
  assert.equal(createCalls, 1);
  assert.equal(drains, 2);
});

test("DDD39 private segments: validate owners and retain the old day on rotation", async (t) => {
  const fx = await fixture(t, "rotation");
  fx.logs.daemon("starting");
  await fx.logs.drain();
  assert.equal(fx.logs.status().confirmed, 1);
  assert.equal(fx.opened.length, 1);
  const first = fx.opened[0];
  const original = Buffer.from(fx.ram.get(first.path).bytes);
  assert.ok(fx.privacyChecks.some((check) => check.path === fx.root && check.directory));
  assert.ok(
    fx.privacyChecks.some((check) => check.path === path.join(fx.root, "logs") && check.directory),
  );
  assert.ok(
    fx.privacyChecks.some((check) => check.path === path.dirname(first.path) && check.directory),
  );
  assert.ok(
    fx.privacyChecks.some((check) => check.path === first.path && check.fd === first.handle.fd),
    "the segment privacy check passes the original fd",
  );
  const fileCheck = fx.events.findIndex(
    (event) =>
      event.kind === "privacy" && event.path === first.path && event.fd === first.handle.fd,
  );
  const firstWrite = fx.events.findIndex(
    (event) => event.kind === "write" && event.fd === first.handle.fd,
  );
  assert.ok(fileCheck >= 0 && firstWrite > fileCheck, "privacy check precedes the first write");

  fx.nextDay();
  fx.logs.daemon("ready");
  await fx.logs.drain();
  assert.equal(fx.logs.status().state, "ready");
  assert.equal(fx.logs.status().confirmed, 2);
  assert.equal(fx.opened.length, 2);
  assert.notEqual(fx.opened[1].path, first.path);
  assert.notEqual(path.dirname(fx.opened[1].path), path.dirname(first.path));
  assert.deepEqual(fx.ram.get(first.path).bytes, original, "rotation preserves old segment bytes");
  assert.ok(fx.closed.includes(first.handle), "rotation closes the original segment");
  assert.equal(JSON.parse(original.toString("utf8")).code, "starting");
  assert.equal(JSON.parse(fx.ram.get(fx.opened[1].path).bytes.toString("utf8")).code, "ready");
});

test(
  "DDD39 private segments: native callback retains a Windows volume root when promise realpath drops it",
  { skip: process.platform !== "win32" },
  async (t) => {
    const fx = await fixture(t, "bun-volume-root");
    assert.match(fx.volumeRoot, /^[A-Za-z]:\\$/u);
    fx.emulateBunPromiseRoot();
    assert.equal(await fx.promiseRealpath(fx.volumeRoot), fx.volumeRoot.slice(0, -1));
    fx.logs.daemon("starting");
    await fx.logs.drain();
    assert.ok(fx.nativeRealpaths.includes(fx.volumeRoot), "the volume root uses native callback");
    assert.equal(
      fx.promiseRealpaths.filter((value) => value === fx.volumeRoot).length,
      1,
      "only the explicit broken-promise probe uses the promise at the volume root",
    );
    assert.equal(fx.logs.status().state, "ready");
    assert.equal(fx.logs.status().confirmed, 1);
    assert.equal(fx.writes().length, 1);
    assert.equal(fx.opened.length, 1);
    const original = fx.opened[0].handle;
    await fx.logs.close();
    assert.ok(fx.closed.includes(original));
    assert.equal(fx.ram.active.size, 0);
  },
);

test("DDD39 private segments: rejected ancestor integrity prevents every write", async (t) => {
  const fx = await fixture(t, "ancestor-refused");
  const target = path.dirname(fx.root);
  fx.rejectAncestor((name) => name === target);
  fx.logs.daemon("starting");
  await fx.logs.drain();
  assert.ok(fx.ancestorChecks.includes(target));
  assert.equal(fx.writes().length, 0);
  assert.equal(fx.opened.length, 0);
  assert.equal(fx.logs.status().state, "failed");
  assert.equal(fx.logs.status().confirmed, 0);
});

for (const part of ["root", "logs", "day"]) {
  test(`DDD39 private segments: ${part} directory privacy rejection writes nothing`, async (t) => {
    const fx = await fixture(t, `directory-${part}`);
    const target =
      part === "root"
        ? fx.root
        : part === "logs"
          ? path.join(fx.root, "logs")
          : path.join(fx.root, "logs", "2026-10-30");
    fx.reject((name, facts) => name === target && facts.isDirectory());
    fx.logs.daemon("starting");
    await fx.logs.drain();
    assert.ok(fx.privacyChecks.some((check) => check.path === target));
    assert.equal(fx.writes().length, 0);
    assert.equal(fx.logs.status().state, "failed");
    assert.equal(fx.logs.status().confirmed, 0);
    const held = [...fx.ram.active];
    await fx.logs.close();
    assert.ok(
      held.every((handle) => fx.closed.includes(handle)),
      "any original FD is closed",
    );
  });
}

test("DDD39 private segments: refused new file closes its original FD", async (t) => {
  const fx = await fixture(t, "file-refused");
  fx.reject((_name, facts) => facts.isFile());
  fx.logs.daemon("starting");
  await fx.logs.drain();
  assert.equal(fx.opened.length, 1);
  const original = fx.opened[0].handle;
  assert.ok(fx.privacyChecks.some((check) => check.fd === original.fd));
  assert.equal(fx.writes().length, 0);
  assert.equal(fx.logs.status().state, "failed");
  assert.equal(fx.logs.status().confirmed, 0);
  await fx.logs.close();
  assert.ok(fx.closed.includes(original), "the exact original FD is closed");
  assert.equal(fx.ram.active.has(original), false);
});

test("DDD39 private segments: replacing the named open file stops subsequent writes", async (t) => {
  const fx = await fixture(t, "file-replaced");
  fx.logs.daemon("starting");
  await fx.logs.drain();
  const original = fx.opened[0];
  const originalObject = fx.ram.get(original.path);
  const before = Buffer.from(originalObject.bytes);
  const writes = fx.writes().length;
  fx.ram.put(original.path, "RAM replacement");
  fx.logs.daemon("ready");
  await fx.logs.drain();
  assert.equal(fx.logs.status().state, "failed");
  assert.equal(fx.writes().length, writes, "no bytes are written after identity changes");
  assert.deepEqual(originalObject.bytes, before, "the held original is unchanged");
  assert.equal(fx.ram.get(original.path).bytes.toString(), "RAM replacement");
  assert.equal(fx.opened.length, 1, "failure does not reopen a replacement");
  await fx.logs.close();
  assert.ok(fx.closed.includes(original.handle));
});

for (const part of ["root", "logs", "day"]) {
  test(`DDD39 private segments: replacing the ${part} directory stops subsequent writes`, async (t) => {
    const fx = await fixture(t, `directory-replaced-${part}`);
    fx.logs.daemon("starting");
    await fx.logs.drain();
    const original = fx.opened[0];
    const before = Buffer.from(fx.ram.get(original.path).bytes);
    const writes = fx.writes().length;
    const target =
      part === "root"
        ? fx.root
        : part === "logs"
          ? path.join(fx.root, "logs")
          : path.dirname(original.path);
    const directory = fx.ram.directories.get(target);
    assert.ok(directory);
    fx.ram.directories.set(target, { ino: directory.ino + 10000, stamp: directory.stamp + 1 });
    fx.logs.daemon("ready");
    await fx.logs.drain();
    assert.equal(fx.logs.status().state, "failed");
    assert.equal(fx.writes().length, writes, "no bytes are written after directory replacement");
    assert.deepEqual(fx.ram.get(original.path).bytes, before);
    assert.equal(fx.opened.length, 1, "failure does not reopen a replacement");
    await fx.logs.close();
    assert.ok(fx.closed.includes(original.handle));
  });
}
