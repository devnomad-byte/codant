// RAM-only execution of the actual build and publication scripts. No native code or child process.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const buildSource = readFileSync(new URL("../build-linux-native.mjs", import.meta.url), "utf8");
const publishSource = readFileSync(
  new URL("../linux-sidecar-publish.mjs", import.meta.url),
  "utf8",
);
const p = path.posix;
const native = "/repo/packages/core/dist/native";
const installed = native + "/linux-x64";
const output = "/repo/dist/codant-native-test";
const staged = output + "/sidecar";
const binary = "codant-linux-network";

function fixture(options = {}) {
  const nodes = new Map(),
    handles = new Map(),
    events = [];
  let ino = 10n,
    nextFd = 20,
    lockFd,
    closeCount = 0,
    targetReads = 0;
  const newNode = (type, mode = 0o755, uid = 1000n, bytes = Buffer.alloc(0)) => ({
    type,
    dev: 1n,
    ino: ino++,
    uid,
    mode: BigInt(mode),
    nlink: 1n,
    bytes,
    size: BigInt(bytes.length),
    mtimeNs: 1n,
    ctimeNs: 1n,
    isDirectory() {
      return this.type === "directory";
    },
    isFile() {
      return this.type === "file";
    },
    isSymbolicLink() {
      return this.type === "symlink";
    },
  });
  const add = (name, type, mode, uid, bytes) => nodes.set(name, newNode(type, mode, uid, bytes));
  for (const dir of [
    "/",
    "/repo",
    "/repo/dist",
    "/repo/packages",
    "/repo/packages/core",
    "/repo/packages/core/dist",
    native,
    "/usr",
    "/usr/lib",
  ])
    add(dir, "directory", 0o755, dir === "/" || dir.startsWith("/usr") ? 0n : 1000n);
  add("/usr/lib/libc.so.6", "file", 0o755, 0n, Buffer.from("libc"));
  if (options.existing) {
    add(installed, "directory", 0o700);
    add(installed + "/old.marker", "file", 0o600, 1000n, Buffer.from("OLD"));
  }
  const errno = (code) => Object.assign(new Error(code), { code });
  const get = (name) => {
    const node = nodes.get(name);
    if (!node) throw errno("ENOENT");
    return node;
  };
  const realpathSync = (name) => {
    if (name === "/lib/libc.so.6" || name === "/lib64/libc.so.6") return "/usr/lib/libc.so.6";
    get(name);
    return name;
  };
  realpathSync.native = realpathSync;
  const fs = {
    constants: {
      O_RDONLY: 0,
      O_RDWR: 2,
      O_CREAT: 64,
      O_DIRECTORY: 65536,
      O_NOFOLLOW: 131072,
      O_NONBLOCK: 2048,
    },
    realpathSync,
    lstatSync(name) {
      if (options.identityChange && name === installed && ++targetReads === 3)
        nodes.set(installed, newNode("directory", 0o700));
      return get(name);
    },
    openSync(name, flags) {
      if (!nodes.has(name) && flags & 64) add(name, "file", 0o600);
      const node = get(name),
        fd = nextFd++;
      handles.set(fd, { name, node });
      if (name.endsWith(".build.lock")) lockFd = fd;
      return fd;
    },
    fstatSync(fd) {
      if (fd === 777) return { size: 3 };
      return handles.get(fd).node;
    },
    readSync(fd, buffer, offset, length, position) {
      assert.equal(fd, 777);
      return Buffer.from("NEW").copy(buffer, offset, position, position + length);
    },
    closeSync(fd) {
      events.push("close:" + fd);
      if (options.closeLock && fd === lockFd) throw new Error("lock close failed");
      handles.delete(fd);
    },
  };
  function swapTrees(a, b) {
    const snapshot = [...nodes.entries()];
    for (const [key] of snapshot)
      if (key === a || key.startsWith(a + "/") || key === b || key.startsWith(b + "/"))
        nodes.delete(key);
    for (const [key, value] of snapshot) {
      if (key === a || key.startsWith(a + "/")) nodes.set(b + key.slice(a.length), value);
      else if (key === b || key.startsWith(b + "/")) nodes.set(a + key.slice(b.length), value);
    }
  }
  const koffi = {
    errno() {
      return options.firstConflict ? 17 : (options.exchangeErrno ?? 11);
    },
    load(name) {
      events.push("load:" + name);
      return {
        func(signature) {
          if (signature.includes("flock("))
            return () => {
              events.push("flock");
              if (options.lockFailure) return -1;
              return 0;
            };
          if (signature.includes("renameat2("))
            return (a, aName, b, bName, flags) => {
              events.push("publish:" + flags);
              assert.ok(flags === 1 || flags === 2);
              assert.equal(events.includes("artifact-close"), true);
              if (options.exchangeErrno) return -1;
              const source = p.join(handles.get(a).name, aName);
              const destination = p.join(handles.get(b).name, bName);
              if (options.firstConflict && flags === 1) {
                add(destination, "directory", 0o700);
                add(destination + "/old.marker", "file", 0o600, 1000n, Buffer.from("OTHER"));
                return -1;
              }
              if (flags === 1) assert.equal(nodes.has(destination), false);
              swapTrees(source, destination);
              return 0;
            };
          throw new Error("unexpected native binding");
        },
      };
    },
  };
  const fsPromises = {
    async mkdir(name, settings = {}) {
      if (nodes.has(name)) throw errno("EEXIST");
      add(name, "directory", settings.mode ?? 0o755);
    },
    async mkdtemp() {
      add(output, "directory", 0o700);
      return output;
    },
    async realpath(name) {
      const resolved = p.resolve(name);
      get(resolved);
      return resolved;
    },
    async chmod() {},
    async writeFile(name, data, settings = {}) {
      if (settings.flag === "wx" && nodes.has(name)) throw errno("EEXIST");
      add(name, "file", settings.mode ?? 0o600, 1000n, Buffer.from(data));
    },
  };
  const processMock = {
    platform: "linux",
    arch: "x64",
    argv: ["node", "build-linux-native.mjs"],
    env: {},
    getuid: () => 1000,
    stdout: {
      write(text) {
        events.push("output:" + text);
      },
    },
    report: {
      excludeEnv: false,
      getReport() {
        assert.equal(this.excludeEnv, true);
        return { sharedObjects: ["/lib/libc.so.6", "/lib64/libc.so.6"] };
      },
    },
  };
  const artifact = {
    LINUX_NETWORK_NAME: binary,
    LINUX_NETWORK_VERSION: "2.0.0",
    LINUX_NETWORK_SOURCE_SHA256: "source",
    LINUX_NETWORK_TARGETS: { x64: "x86_64-linux" },
    requireLinuxNetworkArch: (value) => value,
    requireNativeDirectory: (value) => value,
    readNativeMetadata(name) {
      return nodes.get(name)?.bytes ?? Buffer.from(name.includes("release") ? "NEW" : "metadata");
    },
    inspectLinuxNativeArtifact(name) {
      if (name !== staged)
        return {
          close() {
            events.push("installed-close");
          },
        };
      return {
        fd: 777,
        close() {
          events.push("artifact-close");
          closeCount++;
          if (options.artifactClose) throw new Error("artifact close failed");
        },
      };
    },
  };
  const context = createContext({ Buffer, URL, Error, AggregateError, process: processMock });
  const synthetic = (exports) =>
    new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context },
    );
  const build = new SourceTextModule(buildSource, {
    context,
    identifier: "file:///repo/scripts/build-linux-native.mjs",
    initializeImportMeta(meta) {
      meta.url = "file:///repo/scripts/build-linux-native.mjs";
    },
  });
  const publish = new SourceTextModule(publishSource, {
    context,
    identifier: "file:///repo/scripts/linux-sidecar-publish.mjs",
    initializeImportMeta(meta) {
      meta.url = "file:///repo/scripts/linux-sidecar-publish.mjs";
    },
  });
  const ports = {
    "node:fs": fs,
    "node:fs/promises": fsPromises,
    "node:path": p,
    "node:crypto": { createHash },
    "node:child_process": {
      spawnSync() {
        events.push("cargo-stub");
        return { status: 0 };
      },
    },
    "node:url": { fileURLToPath: (url) => url.pathname },
    "node:module": { createRequire: () => () => koffi },
    "../packages/core/dist/sandbox/linux-network-artifact.js": artifact,
    "../packages/core/dist/sandbox/linux-network-source.js": { PINNED_NATIVE_SOURCES: [] },
  };
  return {
    nodes,
    events,
    processMock,
    get closeCount() {
      return closeCount;
    },
    async run() {
      await build.link((name) =>
        name === "./linux-sidecar-publish.mjs" ? publish : synthetic(ports[name]),
      );
      await build.evaluate();
    },
  };
}

test("first install publishes a complete checked sidecar under the lock without replacement", async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.nodes.get(installed + "/" + binary).bytes.toString(), "NEW");
  assert.ok(f.events.includes("installed-close"));
  assert.ok(f.events.includes("flock"));
  assert.ok(f.events.includes("publish:1"));
  assert.equal(f.nodes.has(staged), false);
  assert.equal(f.closeCount, 2);
});

test("existing sidecar is exchanged and the old directory is retained", async () => {
  const f = fixture({ existing: true });
  await f.run();
  assert.equal(f.nodes.get(installed + "/" + binary).bytes.toString(), "NEW");
  assert.equal(f.nodes.get(staged + "/old.marker").bytes.toString(), "OLD");
  assert.equal(f.events.filter((event) => event === "publish:2").length, 1);
  assert.equal(f.closeCount, 2);
  assert.equal(f.processMock.report.excludeEnv, false);
});

for (const [name, options] of [
  ["lock conflict", { lockFailure: true }],
  ["changed destination identity", { identityChange: true }],
  ["failed exchange", { exchangeErrno: 18 }],
  ["artifact close failure", { artifactClose: true }],
]) {
  test(name + " leaves the prepared and original paths intact", async () => {
    const f = fixture({ existing: true, ...options });
    await assert.rejects(f.run(), /Native build failed; inspect retained output/);
    if (!options.identityChange)
      assert.equal(f.nodes.get(installed + "/old.marker").bytes.toString(), "OLD");
    assert.equal(f.nodes.get(staged + "/" + binary).bytes.toString(), "NEW");
    if (!options.exchangeErrno) assert.equal(f.events.includes("publish:2"), false);
    if (options.artifactClose) assert.equal(f.closeCount, 1);
  });
}

test("a conflicting first install is not overwritten", async () => {
  const f = fixture({ firstConflict: true });
  await assert.rejects(f.run(), /Native build failed; inspect retained output/);
  assert.equal(f.nodes.get(installed + "/old.marker").bytes.toString(), "OTHER");
  assert.equal(f.nodes.get(staged + "/" + binary).bytes.toString(), "NEW");
});

test("lock close failure reports failure while preserving the exchanged old directory", async () => {
  const f = fixture({ existing: true, closeLock: true });
  await assert.rejects(f.run(), /Native build failed; inspect retained output/);
  assert.equal(f.nodes.get(installed + "/" + binary).bytes.toString(), "NEW");
  assert.equal(f.nodes.get(staged + "/old.marker").bytes.toString(), "OLD");
});
