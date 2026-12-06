import assert from "node:assert/strict";
import { readFileSync, constants } from "node:fs";
import { createHash } from "node:crypto";
import { win32 as path } from "node:path";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const script = readFileSync(new URL("../package-windows-release.mjs", import.meta.url), "utf8");
const repo = "D:\\release-fixture\\repo";
const input = "D:\\release-fixture\\bundle";
const parent = "D:\\release-fixture\\out";
const output = path.join(parent, "Codant-Windows-x64-owned");
const sibling = path.join(parent, "Codant-Windows-x64-old");
const executable = path.join(input, "codant.exe");
const copied = path.join(output, "payload", "codant.exe");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const full = (inputPath) => Buffer.from(inputPath);

async function exercise(failure = "none") {
  const outOfSpace = Object.assign(new Error("copy failed"), { code: "ENOSPC" });
  const cleanupDenied = Object.assign(new Error("permission denied"), { code: "EPERM" });
  const dirs = new Map(
    ["D:\\", "D:\\release-fixture", repo, input, parent, sibling].map((name, i) => [
      name,
      BigInt(i + 1),
    ]),
  );
  const files = new Map();
  const removeCalls = [];
  const dynamicImports = [];
  const stdout = [];
  const childOf = (name, root) => name.startsWith(root + path.sep);
  const manifestMembers = [
    "native/windows-x64/manifest.json",
    "checker-runtime/manifest.json",
    "checker-runtime/package.json",
    "checker-runtime/runtime/node_modules/npm/package.json",
    "build-provenance.json",
    "codant.exe",
    "THIRD_PARTY_JS_NOTICES.txt",
  ];
  for (const name of manifestMembers) {
    const source = path.join(input, name);
    files.set(source, name.endsWith("package.json") ? Buffer.from("{}") : full(source));
    for (let dir = path.dirname(source); !dirs.has(dir); dir = path.dirname(dir))
      dirs.set(dir, BigInt(dirs.size + 1));
  }
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"])
    files.set(path.join(repo, name), full(name));
  for (const name of [
    "Start-Codant.cmd",
    "Codant.cmd",
    "start-codant.cjs",
    "README.txt",
    "msi-launcher.cjs",
  ])
    files.set(path.join(repo, "scripts/windows-distribution", name), full(name));
  const marker = path.join(sibling, "existing.txt");
  files.set(marker, Buffer.from("original"));

  const fs = {
    async lstat(name) {
      const ino = dirs.get(name);
      const file = files.get(name);
      assert.ok(ino !== undefined || file !== undefined, name);
      return {
        isDirectory: () => ino !== undefined,
        isSymbolicLink: () => false,
        isFile: () => file !== undefined,
        ino,
        dev: 1n,
        size: file?.length ?? 0,
        nlink: 1,
        mode: 0o100666,
      };
    },
    async realpath(name) {
      return name;
    },
    async mkdtemp(prefix) {
      assert.notEqual(failure, "before stage");
      assert.equal(prefix, path.join(parent, "Codant-Windows-x64-"));
      assert.ok(!dirs.has(output));
      dirs.set(output, 100n);
      return output;
    },
    async mkdir(name) {
      assert.ok(name === output || childOf(name, output));
      if (!dirs.has(name)) dirs.set(name, BigInt(dirs.size + 200));
    },
    async readdir(name) {
      return [...dirs.keys(), ...files.keys()]
        .filter((member) => member !== name && path.dirname(member) === name)
        .map((member) => path.basename(member));
    },
    async copyFile(from, to, flag) {
      assert.equal(flag, constants.COPYFILE_EXCL);
      assert.ok(childOf(to, output) && !files.has(to));
      if (
        to === path.join(output, "payload/native/windows-x64/manifest.json") &&
        ["copy", "stage changed", "parent changed", "DACL", "missing DACL", "rm fails"].includes(
          failure,
        )
      ) {
        assert.ok(files.has(copied), "The simulated failure occurs after staging bytes");
        if (failure === "stage changed") dirs.set(output, 900n);
        if (failure === "parent changed") dirs.set(parent, 901n);
        throw outOfSpace;
      }
      files.set(to, Buffer.from(files.get(from)));
    },
    async readFile(name) {
      return files.get(name);
    },
    async writeFile(name, contents, options) {
      assert.equal(options.flag, "wx");
      assert.ok(childOf(name, output) && !files.has(name));
      if (failure === "manifest" && path.basename(name) === "distribution.json") {
        throw outOfSpace;
      }
      files.set(name, Buffer.from(contents));
    },
    async rm(name, options) {
      assert.equal(name, output);
      assert.equal(options.recursive, true);
      assert.equal(options.force, undefined);
      removeCalls.push(name);
      if (failure === "rm fails") throw cleanupDenied;
      for (const member of dirs.keys())
        if (childOf(member, name) || member === name) dirs.delete(member);
      for (const member of files.keys()) if (childOf(member, name)) files.delete(member);
    },
  };
  const fromInput = (name) => digest(files.get(path.join(input, name)));
  const ports = {
    "node:assert/strict": { default: assert },
    "node:fs": { constants },
    "node:fs/promises": fs,
    "node:path": path,
    "node:url": { fileURLToPath: () => repo },
    "node:module": {
      createRequire: () => () => ({
        fileDigest: async (name) => digest(files.get(name)),
        validateManifest: (value) => value,
      }),
    },
    "../packages/core/dist/runtime-privacy-win32.js":
      failure === "missing DACL"
        ? {}
        : {
            assertWindowsInstallationIntegrity(name, directory, ancestor) {
              assert.ok(directory && ancestor === (name !== output));
              if (failure === "DACL" && name === parent) throw cleanupDenied;
            },
          },
    "./bun-release-reference.mjs": {
      BUN_REFERENCE_DIRECTORY: "references",
      BUN_REFERENCE_FILES: [],
      inspectBunReleaseReference: async () => ({
        reference: [],
        codantSHA256: fromInput("codant.exe"),
        checkerManifestSHA256: fromInput("checker-runtime/manifest.json"),
        provenanceSHA256: fromInput("build-provenance.json"),
      }),
    },
    "./windows-cargo-reference.mjs": {
      windowsCargoReference: { directory: "cargo", files: [] },
      async inspectWindowsCargoReference() {
        if (failure === "before stage") dirs.set(parent, 902n);
        return { manifest: fromInput("native/windows-x64/manifest.json") };
      },
    },
    "./windows-package-identity.mjs": {
      windowsPackageIdentity: async () => "npm-package-identity",
    },
    "./windows-checker-inventory.mjs": {
      assertWindowsCheckerInventory() {},
      assertWindowsCheckerPackages() {},
      readWindowsCheckerManifest: async () => ({}),
      readWindowsCheckerSourceInventory: async () => [],
    },
  };
  const context = createContext({
    AggregateError,
    Buffer,
    URL,
    process: {
      platform: "win32",
      argv: ["node", "package-windows-release.mjs", input, parent, "--npm"],
      stdout: {
        write(text) {
          if (failure === "stdout") throw cleanupDenied;
          stdout.push(JSON.parse(text));
        },
      },
    },
  });
  const module = new SourceTextModule(script, {
    context,
    identifier: "file:///D:/release-fixture/repo/scripts/package-windows-release.mjs",
    initializeImportMeta(meta, owner) {
      meta.url = owner.identifier;
    },
    async importModuleDynamically(name) {
      dynamicImports.push(name);
      const dependency = stub(name);
      await dependency.link(stub);
      await dependency.evaluate();
      return dependency;
    },
  });
  function stub(name) {
    const port = ports[name];
    assert.ok(port, name);
    return new SyntheticModule(
      Object.keys(port),
      function () {
        for (const [key, value] of Object.entries(port)) this.setExport(key, value);
      },
      { context },
    );
  }
  await module.link(stub);
  let error;
  try {
    await module.evaluate();
  } catch (cause) {
    error = cause;
  }
  assert.equal(files.get(marker).toString(), "original");
  assert.deepEqual(files.get(executable), full(executable));
  return { error, outOfSpace, cleanupDenied, removeCalls, dynamicImports, stdout, dirs, files };
}

test("a failed copy or manifest write reclaims only the new stage and preserves ENOSPC", async () => {
  for (const at of ["copy", "manifest"]) {
    const result = await exercise(at);
    assert.equal(result.error, result.outOfSpace);
    assert.deepEqual(result.removeCalls, [output]);
    assert.ok(!result.dirs.has(output) && !result.files.has(copied));
    assert.deepEqual(result.stdout, []);
  }
});

test("changed directory identities or an untrusted DACL retain the stage", async () => {
  for (const at of ["stage changed", "parent changed", "DACL", "missing DACL"]) {
    const result = await exercise(at);
    assert.equal(result.error.cause, result.outOfSpace);
    assert.equal(result.error.errors[0], result.outOfSpace);
    if (at === "missing DACL") {
      assert.match(result.error.errors[1].message, /ACL verification unavailable/u);
    }
    assert.match(result.error.message, /cleanup unconfirmed/u);
    assert.ok(result.error.message.includes(output));
    assert.ok(result.dirs.has(output) && result.files.has(copied));
    assert.deepEqual(result.removeCalls, []);
  }
});

test("a parent replaced during source validation is rejected before creating any stage", async () => {
  const result = await exercise("before stage");
  assert.match(result.error.message, /identity changed before staging/u);
  assert.ok(!result.dirs.has(output));
  assert.deepEqual(result.removeCalls, []);
  assert.deepEqual(result.dynamicImports, []);
});

test("cleanup failure reports both original and cleanup errors with the stage path", async () => {
  const result = await exercise("rm fails");
  assert.equal(result.error.cause, result.outOfSpace);
  assert.equal(result.error.errors[0], result.outOfSpace);
  assert.equal(result.error.errors[1], result.cleanupDenied);
  assert.match(result.error.message, /cleanup unconfirmed/u);
  assert.ok(result.error.message.includes(output));
  assert.ok(result.dirs.has(output));
  assert.deepEqual(result.removeCalls, [output]);
});

test("the completed npm payload stays available even if output reporting fails", async () => {
  for (const at of ["none", "stdout"]) {
    const result = await exercise(at);
    assert.ok(result.files.has(path.join(output, "distribution.json")));
    assert.equal(
      result.files.get(path.join(output, "package-id.txt")).toString(),
      "npm-package-identity\n",
    );
    assert.deepEqual(result.removeCalls, []);
    assert.deepEqual(result.dynamicImports, []);
    if (at === "stdout") assert.equal(result.error, result.cleanupDenied);
    else {
      assert.equal(result.error, undefined);
      assert.equal(result.stdout[0]?.directory, output);
    }
  }
});
