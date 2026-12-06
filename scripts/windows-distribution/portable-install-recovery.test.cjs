"use strict";

// These tests create small, inert packages in a caller-provided fixture. They do not
// run the fixture executables, launch the portable main function, or remove any files.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { before, test } = require("node:test");
const { install } = require("./start-codant.cjs");

const windowsOnly = { skip: process.platform !== "win32" };
const requiredFiles = [
  "start-codant.cjs",
  "Start-Codant.cmd",
  "Codant.cmd",
  "payload/codant.exe",
  "payload/checker-runtime/runtime/node.exe",
  "payload/checker-runtime/manifest.json",
  "payload/native/windows-x64/manifest.json",
  "payload/native/windows-x64/codant-windows-sandbox.exe",
  "payload/native/windows-x64/codant-windows-sandbox-setup.exe",
  "payload/native/windows-x64/codant-command-runner.exe",
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
let testRoot;

before(async () => {
  if (process.platform !== "win32") return;
  assert.ok(process.env.TEMP && process.env.TMP, "Set TEMP and TMP to a new fixture");
  assert.ok(path.isAbsolute(process.env.TEMP) && path.isAbsolute(process.env.TMP));
  assert.ok(samePath(process.env.TEMP, process.env.TMP), "TEMP and TMP must be the same fixture");
  testRoot = path.resolve(process.env.TEMP);
  const providedParent = process.env.CODANT_TEST_FIXTURE_ROOT;
  assert.ok(providedParent && path.isAbsolute(providedParent), "Set CODANT_TEST_FIXTURE_ROOT");
  const allowedParent = path.resolve(providedParent);
  assert.notEqual(allowedParent, path.parse(allowedParent).root, "Use a dedicated fixture parent");
  assert.ok(
    samePath(path.dirname(testRoot), allowedParent),
    "Fixture must be a direct child of the dedicated fixture root",
  );
  assert.match(path.basename(testRoot), /^portable-recovery-test-[a-z0-9-]+$/u);
  const root = path.parse(testRoot).root;
  const rootInfo = await fs.lstat(root);
  assert.ok(
    rootInfo.isDirectory() && !rootInfo.isSymbolicLink(),
    "Drive root must be a real directory",
  );
  let current = root;
  for (const part of testRoot.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await fs.lstat(current);
    assert.ok(
      info.isDirectory() && !info.isSymbolicLink(),
      "Fixture ancestors must be real directories",
    );
  }
  assert.ok(samePath(await fs.realpath(testRoot), testRoot), "Fixture must be canonical");
  assert.deepEqual(await fs.readdir(testRoot), [], "The caller-provided fixture must start empty");
});

async function makeFixture(t) {
  const root = await fs.mkdtemp(path.join(testRoot, "case-中文 空格-"));
  assert.ok(samePath(path.dirname(root), testRoot));
  t.diagnostic(`Retained fixture: ${root}`);
  const source = path.join(root, "source");
  const parent = path.join(root, "install-parent");
  await fs.mkdir(source);
  await fs.mkdir(parent);
  const files = [];
  for (const name of requiredFiles) {
    const bytes = Buffer.from(`inert fixture: ${name}\n`);
    const file = path.join(source, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes, { flag: "wx" });
    files.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const manifest = Buffer.from(
    JSON.stringify({ schema: 1, platform: "win32", arch: "x64", files }) + "\n",
  );
  await fs.writeFile(path.join(source, "distribution.json"), manifest, { flag: "wx" });
  const identity = sha256(manifest);
  const base = `windows-x64-${identity.slice(0, 16)}`;
  return { root, source, parent, files, manifest, identity, base };
}

async function seedIncomplete(fixture) {
  const target = path.join(fixture.parent, fixture.base);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "keep.txt"), "preserve interrupted install", { flag: "wx" });
  return target;
}

async function seedComplete(fixture, target, linkedFile) {
  await fs.mkdir(target);
  for (const file of fixture.files) {
    const source = path.join(fixture.source, file.path);
    const destination = path.join(target, file.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    if (file.path === linkedFile) {
      const sentinel = path.join(fixture.root, "link-sentinel.txt");
      await fs.copyFile(source, sentinel, constants.COPYFILE_EXCL);
      try {
        await fs.symlink(sentinel, destination, "file");
      } catch (error) {
        error.fixtureSymlinkFailure = true;
        throw error;
      }
    } else {
      await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
    }
  }
  await fs.writeFile(path.join(target, "distribution.json"), fixture.manifest, { flag: "wx" });
  await fs.writeFile(
    path.join(target, "installed.json"),
    JSON.stringify({ manifest: fixture.identity }),
    { flag: "wx" },
  );
}

async function assertComplete(fixture, target) {
  assert.equal(sha256(await fs.readFile(path.join(target, "distribution.json"))), fixture.identity);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(target, "installed.json"), "utf8")).manifest,
    fixture.identity,
  );
  for (const file of fixture.files)
    assert.equal(sha256(await fs.readFile(path.join(target, file.path))), file.sha256, file.path);
}

test(
  "incomplete fixed install is retained and the recovered install is reused",
  windowsOnly,
  async (t) => {
    const fixture = await makeFixture(t);
    const old = await seedIncomplete(fixture);
    const first = await install(fixture.source, fixture.parent);
    assert.equal(first.target, path.join(fixture.parent, `${fixture.base}-recovery-1`));
    assert.equal(first.identity, fixture.identity);
    assert.equal(
      await fs.readFile(path.join(old, "keep.txt"), "utf8"),
      "preserve interrupted install",
    );
    await assertComplete(fixture, first.target);
    const before = (await fs.readdir(fixture.parent)).sort();
    const second = await install(fixture.source, fixture.parent);
    assert.equal(second.target, first.target);
    assert.equal(second.identity, first.identity);
    assert.deepEqual((await fs.readdir(fixture.parent)).sort(), before);
  },
);

test("concurrent recovery does not overwrite either installation", windowsOnly, async (t) => {
  const fixture = await makeFixture(t);
  const old = await seedIncomplete(fixture);
  const results = await Promise.all([
    install(fixture.source, fixture.parent),
    install(fixture.source, fixture.parent),
  ]);
  for (const result of results) {
    assert.equal(result.identity, fixture.identity);
    assert.notEqual(result.target, old);
    await assertComplete(fixture, result.target);
  }
  assert.equal(
    await fs.readFile(path.join(old, "keep.txt"), "utf8"),
    "preserve interrupted install",
  );
  const before = (await fs.readdir(fixture.parent)).sort();
  assert.ok(before.length <= 3);
  const reused = await install(fixture.source, fixture.parent);
  assert.ok(results.some((result) => result.target === reused.target));
  assert.deepEqual((await fs.readdir(fixture.parent)).sort(), before);
});

test(
  "failed copy drains its batch before returning without an installation receipt",
  windowsOnly,
  async (t) => {
    const fixture = await makeFixture(t);
    const [failedFile, heldFile] = fixture.files;
    const originalCopy = fs.copyFile;
    const peerStarted = Promise.withResolvers();
    const failureRaised = Promise.withResolvers();
    const releasePeer = Promise.withResolvers();
    const injectedError = new Error("fixture copy failure");
    const attempted = [];
    let settled = false;
    t.mock.method(fs, "copyFile", async (from, to, flags) => {
      const file = path.relative(fixture.source, from).split(path.sep).join("/");
      attempted.push(file);
      assert.equal(flags, constants.COPYFILE_EXCL);
      if (file === failedFile.path) {
        await peerStarted.promise;
        failureRaised.resolve();
        throw injectedError;
      }
      if (file === heldFile.path) {
        peerStarted.resolve();
        await releasePeer.promise;
      }
      return originalCopy(from, to, flags);
    });
    const result = install(fixture.source, fixture.parent).then(
      () => {
        settled = true;
        return undefined;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    try {
      await Promise.race([failureRaised.promise, result]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "the failed batch still owns a pending copy");
    } finally {
      releasePeer.resolve();
    }
    assert.equal(await result, injectedError);
    assert.deepEqual(
      attempted.sort(),
      fixture.files
        .slice(0, 4)
        .map((file) => file.path)
        .sort(),
    );
    const target = path.join(fixture.parent, fixture.base);
    assert.equal(sha256(await fs.readFile(path.join(target, heldFile.path))), heldFile.sha256);
    for (const name of ["distribution.json", "installed.json"])
      await assert.rejects(fs.lstat(path.join(target, name)), { code: "ENOENT" });
  },
);

test("completed recovery is reused across earlier empty slots", windowsOnly, async (t) => {
  for (const { fixedExists, recoveryNumber } of [
    { fixedExists: false, recoveryNumber: 1 },
    { fixedExists: true, recoveryNumber: 2 },
  ]) {
    const fixture = await makeFixture(t);
    if (fixedExists) await seedIncomplete(fixture);
    const target = path.join(fixture.parent, `${fixture.base}-recovery-${recoveryNumber}`);
    await seedComplete(fixture, target);
    const before = (await fs.readdir(fixture.parent)).sort();
    const result = await install(fixture.source, fixture.parent);
    assert.equal(result.target, target);
    assert.equal(result.identity, fixture.identity);
    assert.deepEqual((await fs.readdir(fixture.parent)).sort(), before);
    await assertComplete(fixture, target);
    if (fixedExists)
      assert.equal(
        await fs.readFile(path.join(fixture.parent, fixture.base, "keep.txt"), "utf8"),
        "preserve interrupted install",
      );
  }
});

test("same-length corruption in a recovery target is not reused", windowsOnly, async (t) => {
  const fixture = await makeFixture(t);
  const old = await seedIncomplete(fixture);
  const damaged = path.join(fixture.parent, `${fixture.base}-recovery-1`);
  await seedComplete(fixture, damaged);
  const damagedPath = path.join(damaged, "payload/codant.exe");
  const original = await fs.readFile(damagedPath);
  const changed = Buffer.alloc(original.length, 0x58);
  assert.notEqual(sha256(changed), sha256(original));
  await fs.writeFile(damagedPath, changed);
  const result = await install(fixture.source, fixture.parent);
  assert.equal(result.target, path.join(fixture.parent, `${fixture.base}-recovery-2`));
  assert.deepEqual(await fs.readFile(damagedPath), changed);
  assert.equal(
    await fs.readFile(path.join(old, "keep.txt"), "utf8"),
    "preserve interrupted install",
  );
  await assertComplete(fixture, result.target);
});

test("a linked critical recovery file fails closed", windowsOnly, async (t) => {
  const fixture = await makeFixture(t);
  await seedIncomplete(fixture);
  const linked = path.join(fixture.parent, `${fixture.base}-recovery-1`);
  try {
    await seedComplete(fixture, linked, "payload/codant.exe");
  } catch (error) {
    if (
      error.fixtureSymlinkFailure &&
      ["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)
    ) {
      t.skip(`File symlink unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const sentinel = path.join(fixture.root, "link-sentinel.txt");
  assert.ok((await fs.lstat(path.join(linked, "payload/codant.exe"))).isSymbolicLink());
  const beforeSentinel = await fs.readFile(sentinel);
  const beforeNames = (await fs.readdir(fixture.parent)).sort();
  await assert.rejects(install(fixture.source, fixture.parent), /无法信任|链接/u);
  assert.deepEqual(await fs.readFile(sentinel), beforeSentinel);
  assert.deepEqual((await fs.readdir(fixture.parent)).sort(), beforeNames);
});

test("a junction at the fixed candidate fails closed", windowsOnly, async (t) => {
  const fixture = await makeFixture(t);
  const sentinelDirectory = path.join(fixture.root, "junction-target");
  await fs.mkdir(sentinelDirectory);
  await fs.writeFile(path.join(sentinelDirectory, "keep.txt"), "do not traverse", { flag: "wx" });
  try {
    await fs.symlink(sentinelDirectory, path.join(fixture.parent, fixture.base), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) {
      t.skip(`Junction unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  assert.ok((await fs.lstat(path.join(fixture.parent, fixture.base))).isSymbolicLink());
  await assert.rejects(install(fixture.source, fixture.parent), /链接/u);
  assert.equal(
    await fs.readFile(path.join(sentinelDirectory, "keep.txt"), "utf8"),
    "do not traverse",
  );
  assert.deepEqual(await fs.readdir(fixture.parent), [fixture.base]);
});

test("unknown receipt access errors fail closed", windowsOnly, async (t) => {
  const fixture = await makeFixture(t);
  const old = await seedIncomplete(fixture);
  const blocked = path.join(old, "installed.json");
  const original = fs.lstat;
  let injected = 0;
  fs.lstat = async function (file, ...args) {
    if (typeof file === "string" && samePath(file, blocked)) {
      injected++;
      const error = new Error("injected receipt access failure");
      error.code = "EACCES";
      throw error;
    }
    return original.call(this, file, ...args);
  };
  try {
    await assert.rejects(install(fixture.source, fixture.parent), (error) => {
      assert.match(error.message, /访问被拒绝/u);
      assert.equal(error.cause?.code, "EACCES");
      return true;
    });
  } finally {
    fs.lstat = original;
  }
  assert.equal(injected, 1);
  assert.equal(
    await fs.readFile(path.join(old, "keep.txt"), "utf8"),
    "preserve interrupted install",
  );
  assert.deepEqual(await fs.readdir(fixture.parent), [fixture.base]);
});

test(
  "redirected non-TTY install reports completion without terminal controls",
  windowsOnly,
  async (t) => {
    const fixture = await makeFixture(t);
    for (const name of ["temp", "profile", "appdata", "localappdata", "data"])
      await fs.mkdir(path.join(fixture.root, name));
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
    assert.ok(systemRoot && path.isAbsolute(systemRoot), "SystemRoot is required for the child");
    const script = [
      "const { install } = require(process.argv[1]);",
      "install(process.argv[2], process.argv[3]).then((value) => {",
      '  process.stdout.write("TARGET=" + value.target + "\\n");',
      "}).catch((error) => { process.stderr.write(String(error.stack || error)); process.exitCode = 1; });",
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["-e", script, path.join(__dirname, "start-codant.cjs"), fixture.source, fixture.parent],
      {
        cwd: fixture.root,
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          PATH: `${path.join(systemRoot, "System32")};${systemRoot}`,
          TEMP: path.join(fixture.root, "temp"),
          TMP: path.join(fixture.root, "temp"),
          USERPROFILE: path.join(fixture.root, "profile"),
          APPDATA: path.join(fixture.root, "appdata"),
          LOCALAPPDATA: path.join(fixture.root, "localappdata"),
          CODANT_DATA_DIR: path.join(fixture.root, "data"),
          TERM: "xterm-256color",
        },
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /[\u001b\r]/u);
    assert.match(result.stdout, /安装文件已准备完成/u);
    assert.ok(result.stdout.includes(`TARGET=${path.join(fixture.parent, fixture.base)}`));
    await assertComplete(fixture, path.join(fixture.parent, fixture.base));
  },
);
