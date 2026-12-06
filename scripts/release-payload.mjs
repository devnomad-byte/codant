/** Inventory the distributable tree without copying build scratch or following outside links. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { BUN_REFERENCE_DIRECTORY, BUN_REFERENCE_FILES } from "./bun-release-reference.mjs";
import { LINUX_BWRAP_PINS } from "../packages/core/dist/sandbox/linux-bwrap-artifact.js";

const BWRAP_REFERENCE_DIRECTORY = "third-party-licenses/bubblewrap";
const BWRAP_REFERENCE_FILES = {
  "bubblewrap-APKBUILD.txt": "b26e570bb71dd61b4ed6743a1e50182f4424af2d3516a05800e172c63ea83d3f",
  "bubblewrap-tag.tar.gz": "b5cdc362b4bbe8906318ec68418de1fb050a8c6701534a81c0e94088ad74c22e",
  "busybox.patch": "192b17592ceb649456e2c2d07a5769993dd67e504d30186e403f11309d758bac",
  "COPYING-LGPL-2.1.txt": "dc626520dcd53a22f727af3ee42c770e56c97a64fe3adb063799d8ab032fe551",
  "libcap-2.78.tar.xz": "0d621e562fd932ccf67b9660fb018e468a683d7b827541df27813228c996bb11",
  "libcap-APKBUILD.txt": "a4a34441520d279139e6331724c0618753e578db8d58fb009ccb8d1d4509ca9d",
  "LIBCAP-LICENSE.txt": "68467e731f4744bd6e0bb69e8df9c3a994e09cd6b203d0c41327ac6d079c581d",
  "musl-1.2.6.tar.gz": "d585fd3b613c66151fc3249e8ed44f77020cb5e6c1e635a616d3f9f82460512a",
  "musl-APKBUILD.txt": "2ebafc4b0fa6173634042b32acbd6ca66e641d7e805baa5b755f3a8e0433a51f",
  "MUSL-COPYRIGHT.txt": "b870108ec5e7790e9f9919064f1b9421d62d5f9b0e6c230c6adf7ea2da62e97b",
  "python-for-tests.patch": "d7ea3eb6454a6140cf650855dd46274b65bcc50dd123a03e52d885dcdc6a3b6c",
  "SOURCE.md": "47cb2e2b2114df8b8c5a6d883647c0d4edb6105903f1bf11464f760c251109c9",
};

const LINUX_REFERENCE_DIRECTORY = "third-party-licenses/linux-network";
const LINUX_LOCK_SHA256 = "e7ae07748bfa829c1ec11a4320fe7dee161ec60668d83bdc63a6cfbb51230e57";
const LINUX_SOURCE_SHA256 = "cf29ea02d22f4d9064e3527810f8618af9fd8a9334183addf4a3bd9d690c4cf8";
const LINUX_REFERENCE_FILES = [
  {
    name: "SOURCE.json",
    sha256: "ea866fff820dc96e951c1238896127a5fee0aec07ce31b789741d73afb46d6e9",
  },
  {
    name: "CARGO-LICENSES.txt",
    sha256: "a0bdc27ed5eb86a345a693b1e55b8bbb7209f84028e1833b4f9fef60000b0452",
  },
];

const portable = (path) => path.split(sep).join("/");
const sameFile = (a, b) =>
  a.isFile() &&
  b.isFile() &&
  ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);
const sameDirectory = (a, b) =>
  a.isDirectory() &&
  b.isDirectory() &&
  ["dev", "ino", "mode", "nlink", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);

async function digest(path, { allowHardlinks = false } = {}) {
  const before = await lstat(path, { bigint: true });
  assert.ok(
    before.isFile() &&
      !before.isSymbolicLink() &&
      before.nlink >= 1n &&
      (allowHardlinks || before.nlink === 1n),
    "Payload entry must be an unshared regular file",
  );
  assert.equal(before.mode & 0o7000n, 0n, "Payload file has special permissions");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    assert.ok(sameFile(before, opened), "Payload file changed while opening");
    const hash = createHash("sha256");
    let count = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      count += chunk.length;
    }
    const after = await file.stat({ bigint: true });
    const pathAfter = await lstat(path, { bigint: true });
    assert.ok(sameFile(before, after) && sameFile(before, pathAfter), "Payload file changed");
    const bytes = Number(before.size);
    assert.ok(Number.isSafeInteger(bytes) && count === bytes, "Payload file read is incomplete");
    return { bytes, sha256: hash.digest("hex"), mode: Number(before.mode & 0o777n) };
  } finally {
    await file.close();
  }
}

/** Resolve every symlink and parent component in the tree that will actually be archived. */
async function checkLink(root, path, allowed) {
  const split = (value) => (sep === "\\" ? value.split(/[\\/]/u) : value.split("/"));
  let pending = split(relative(root, path));
  let current = root;
  let hops = 0;
  while (pending.length) {
    const part = pending.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      assert.notEqual(current, root, "Payload link leaves the archive");
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const inside = relative(root, next);
    const first = split(inside)[0];
    assert.ok(
      inside && inside !== ".." && !inside.startsWith(".." + sep) && allowed.has(first),
      "Payload link traverses an excluded path",
    );
    const info = await lstat(next);
    if (info.isSymbolicLink()) {
      assert.ok(++hops <= 40, "Payload link loop or excessive indirection");
      const target = await readlink(next);
      assert.ok(
        !isAbsolute(target) &&
          !/[\r\n]/u.test(target) &&
          !(sep === "\\" && /^[a-z]:/iu.test(target)),
        "Payload link target must be relative and portable",
      );
      pending = [...split(target), ...pending];
    } else {
      assert.ok(info.isFile() || info.isDirectory(), "Payload link targets a special file");
      if (pending.length) assert.ok(info.isDirectory(), "Payload link traverses a file");
      current = next;
    }
  }
  assert.notEqual(current, root, "Payload link must target a packaged entry");
}

/** Required native trust anchors must remain direct files, even when other links are allowed. */
export function requirePayloadFile(
  inventory,
  path,
  { executable = false, privateFile = false } = {},
) {
  const entry = inventory.find((item) => item.path === path);
  assert.ok(
    entry && entry.type !== "symlink" && typeof entry.mode === "number" && entry.bytes > 0,
    "Required payload file is missing or not direct: " + path,
  );
  if (executable)
    assert.ok((entry.mode & 0o100) !== 0, "Payload executable is not owner-executable");
  if (privateFile) assert.equal(entry.mode & 0o022, 0, "Payload file is writable by other users");
  return entry;
}

/** The same selected roots drive the inventory and the tar arguments. */
export async function collectReleasePayload(binaryDirectory, repository, executable, target) {
  assert.ok(executable === "codant" || executable === "codant.exe", "Unexpected executable name");
  assert.ok(
    target &&
      ["win32", "linux", "darwin"].includes(target.platform) &&
      ["x64", "arm64"].includes(target.arch) &&
      (executable === "codant.exe") === (target.platform === "win32"),
    "Unexpected payload target",
  );
  const bundle = [
    executable,
    "native",
    "checker-runtime",
    "build-provenance.json",
    "THIRD_PARTY_JS_NOTICES.txt",
  ];
  const documents = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
  const unixInstaller =
    executable === "codant" ? ["install.sh", "install.mjs", "bootstrap.sh", "launcher.sh"] : [];
  const allowed = new Set(bundle);
  for (const name of bundle) {
    const info = await lstat(join(binaryDirectory, name));
    assert.ok(
      !info.isSymbolicLink() &&
        (name === executable ||
        name === "build-provenance.json" ||
        name === "THIRD_PARTY_JS_NOTICES.txt"
          ? info.isFile()
          : info.isDirectory()),
      "Payload root has the wrong type: " + name,
    );
  }
  const inventory = [];
  const entries = [];
  const directories = [];
  async function walk(path, entry) {
    assert.ok(!/[\u0000-\u001f\u007f\\]/u.test(entry), "Payload entry contains unsafe characters");
    entries.push(entry);
    const info = await lstat(path, { bigint: true });
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      await checkLink(binaryDirectory, path, allowed);
      assert.equal(await readlink(path), target, "Payload link changed");
      const bytes = Buffer.from(target);
      inventory.push({
        path: entry,
        type: "symlink",
        target,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    } else if (info.isDirectory()) {
      assert.equal(info.mode & 0o7000n, 0n, "Payload directory has special permissions");
      for (const name of (await readdir(path)).sort())
        await walk(join(path, name), entry + "/" + name);
      const after = await lstat(path, { bigint: true });
      assert.ok(sameDirectory(info, after), "Payload directory changed while reading");
      directories.push({
        path: entry,
        dev: info.dev.toString(),
        ino: info.ino.toString(),
        mode: Number(info.mode & 0o777n),
        nlink: info.nlink.toString(),
        mtimeNs: info.mtimeNs.toString(),
        ctimeNs: info.ctimeNs.toString(),
      });
    } else {
      inventory.push({ path: entry, ...(await digest(path)) });
    }
  }
  for (const name of bundle) await walk(join(binaryDirectory, name), portable(name));
  for (const name of documents) {
    assert.equal(basename(name), name);
    entries.push(name);
    inventory.push({ path: name, ...(await digest(join(repository, name))) });
  }
  const installerDirectory = join(repository, "scripts", "unix-distribution");
  if (unixInstaller.length) {
    const before = await lstat(installerDirectory, { bigint: true });
    assert.ok(
      before.isDirectory() && !before.isSymbolicLink(),
      "Unix installer must be a direct directory",
    );
    for (const name of unixInstaller) {
      entries.push(name);
      inventory.push({ path: name, ...(await digest(join(installerDirectory, name))) });
    }
    assert.ok(
      sameDirectory(before, await lstat(installerDirectory, { bigint: true })),
      "Unix installer changed while reading",
    );
    directories.push({
      path: "scripts/unix-distribution",
      dev: before.dev.toString(),
      ino: before.ino.toString(),
      mode: Number(before.mode & 0o777n),
      nlink: before.nlink.toString(),
      mtimeNs: before.mtimeNs.toString(),
      ctimeNs: before.ctimeNs.toString(),
    });
  }
  // Tar is given the versioned directory itself, so its directory entry (but
  // not its unselected parent) and exactly these files belong in the inventory.
  const referenceDirectory = join(repository, BUN_REFERENCE_DIRECTORY);
  const referenceParent = dirname(referenceDirectory);
  const parentBefore = await lstat(referenceParent, { bigint: true });
  const directoryBefore = await lstat(referenceDirectory, { bigint: true });
  assert.ok(
    parentBefore.isDirectory() &&
      !parentBefore.isSymbolicLink() &&
      directoryBefore.isDirectory() &&
      !directoryBefore.isSymbolicLink(),
    "Bun reference directories must be direct",
  );
  assert.equal(
    directoryBefore.mode & 0o7000n,
    0n,
    "Bun reference directory has special permissions",
  );
  const referenceNames = BUN_REFERENCE_FILES.map((entry) => entry.name).sort();
  assert.deepEqual(
    (await readdir(referenceDirectory)).sort(),
    referenceNames,
    "Unexpected Bun reference entry",
  );
  entries.push(BUN_REFERENCE_DIRECTORY);
  for (const name of referenceNames) {
    assert.equal(basename(name), name);
    const entry = BUN_REFERENCE_DIRECTORY + "/" + name;
    entries.push(entry);
    inventory.push({ path: entry, ...(await digest(join(referenceDirectory, name))) });
  }
  if (target.platform === "linux") {
    const bwrapPin = LINUX_BWRAP_PINS[target.arch];
    for (const prefix of ["native", "checker-runtime/dist/native"]) {
      const bwrap = requirePayloadFile(
        inventory,
        `${prefix}/bubblewrap-linux-${target.arch}/bwrap`,
        { executable: true, privateFile: true },
      );
      assert.equal(bwrap.bytes, bwrapPin.bytes, "Bundled bubblewrap size differs");
      assert.equal(bwrap.sha256, bwrapPin.sha256, "Bundled bubblewrap digest differs");
    }
    const bwrapDirectory = join(repository, BWRAP_REFERENCE_DIRECTORY);
    const bwrapBefore = await lstat(bwrapDirectory, { bigint: true });
    assert.ok(bwrapBefore.isDirectory() && !bwrapBefore.isSymbolicLink());
    const bwrapNames = Object.keys(BWRAP_REFERENCE_FILES).sort();
    assert.deepEqual((await readdir(bwrapDirectory)).sort(), bwrapNames);
    entries.push(BWRAP_REFERENCE_DIRECTORY);
    for (const name of bwrapNames) {
      const path = `${BWRAP_REFERENCE_DIRECTORY}/${name}`;
      const observed = await digest(join(bwrapDirectory, name));
      assert.equal(
        observed.sha256,
        BWRAP_REFERENCE_FILES[name],
        "Bubblewrap reference changed: " + name,
      );
      entries.push(path);
      inventory.push({ path, ...observed });
    }
    assert.ok(sameDirectory(bwrapBefore, await lstat(bwrapDirectory, { bigint: true })));
    directories.push({
      path: BWRAP_REFERENCE_DIRECTORY,
      dev: bwrapBefore.dev.toString(),
      ino: bwrapBefore.ino.toString(),
      mode: Number(bwrapBefore.mode & 0o777n),
      nlink: bwrapBefore.nlink.toString(),
      mtimeNs: bwrapBefore.mtimeNs.toString(),
      ctimeNs: bwrapBefore.ctimeNs.toString(),
    });
    const lock = await digest(join(repository, "packages/core/native/linux-network/Cargo.lock"), {
      allowHardlinks: true,
    });
    assert.equal(lock.sha256, LINUX_LOCK_SHA256, "Linux Cargo lock differs from license materials");
    const nativeDirectory = `native/linux-${target.arch}`;
    const manifestPath = `${nativeDirectory}/manifest.json`;
    const manifestEntry = requirePayloadFile(inventory, manifestPath);
    assert.ok(manifestEntry.bytes <= 16 * 1024, "Linux helper manifest is too large");
    const manifestBytes = await readFile(join(binaryDirectory, manifestPath));
    assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), manifestEntry.sha256);
    const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
    const helper = requirePayloadFile(inventory, `${nativeDirectory}/codant-linux-network`);
    assert.equal(manifest.schemaVersion, 1, "Linux helper schema differs");
    assert.equal(manifest.name, "codant-linux-network", "Linux helper name differs");
    assert.equal(manifest.arch, target.arch, "Linux helper architecture differs");
    assert.equal(
      manifest.target,
      target.arch === "x64" ? "x86_64-unknown-linux-gnu" : "aarch64-unknown-linux-gnu",
      "Linux helper target differs",
    );
    assert.equal(
      manifest.sourceSha256,
      LINUX_SOURCE_SHA256,
      "Linux helper source differs from license materials",
    );
    assert.equal(
      manifest.binarySha256,
      helper.sha256,
      "Linux helper binary differs from its manifest",
    );
    assert.equal(manifest.bytes, helper.bytes, "Linux helper size differs from its manifest");

    const directory = join(repository, LINUX_REFERENCE_DIRECTORY);
    const before = await lstat(directory, { bigint: true });
    assert.ok(
      before.isDirectory() && !before.isSymbolicLink(),
      "Linux reference directory must be direct",
    );
    assert.equal(before.mode & 0o7000n, 0n, "Linux reference directory has special permissions");
    const names = LINUX_REFERENCE_FILES.map((entry) => entry.name).sort();
    assert.deepEqual((await readdir(directory)).sort(), names, "Unexpected Linux reference entry");
    entries.push(LINUX_REFERENCE_DIRECTORY);
    for (const item of LINUX_REFERENCE_FILES) {
      const path = LINUX_REFERENCE_DIRECTORY + "/" + item.name;
      const observed = await digest(join(directory, item.name));
      assert.equal(observed.sha256, item.sha256, "Linux license reference changed: " + item.name);
      entries.push(path);
      inventory.push({ path, ...observed });
    }
    const sourceBytes = await readFile(join(directory, "SOURCE.json"));
    assert.equal(
      createHash("sha256").update(sourceBytes).digest("hex"),
      LINUX_REFERENCE_FILES[0].sha256,
    );
    const source = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes));
    assert.equal(
      source.cargoLockSha256,
      LINUX_LOCK_SHA256,
      "Linux reference lock metadata differs",
    );
    assert.equal(
      source.nativeSourceSha256,
      LINUX_SOURCE_SHA256,
      "Linux reference source metadata differs",
    );
    assert.equal(
      source.noticeSha256,
      LINUX_REFERENCE_FILES[1].sha256,
      "Linux reference notice metadata differs",
    );
    assert.ok(
      sameDirectory(before, await lstat(directory, { bigint: true })),
      "Linux reference directory changed while reading",
    );
    directories.push({
      path: LINUX_REFERENCE_DIRECTORY,
      dev: before.dev.toString(),
      ino: before.ino.toString(),
      mode: Number(before.mode & 0o777n),
      nlink: before.nlink.toString(),
      mtimeNs: before.mtimeNs.toString(),
      ctimeNs: before.ctimeNs.toString(),
    });
  }
  assert.ok(
    sameDirectory(parentBefore, await lstat(referenceParent, { bigint: true })) &&
      sameDirectory(directoryBefore, await lstat(referenceDirectory, { bigint: true })),
    "Bun reference directory changed while reading",
  );
  for (const [path, info] of [
    ["third-party-licenses", parentBefore],
    [BUN_REFERENCE_DIRECTORY, directoryBefore],
  ])
    directories.push({
      path,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      mode: Number(info.mode & 0o777n),
      nlink: info.nlink.toString(),
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
    });
  return {
    inventory,
    entries,
    directories,
    tarArguments: [
      "-C",
      binaryDirectory,
      ...bundle,
      "-C",
      repository,
      ...documents,
      BUN_REFERENCE_DIRECTORY,
      ...(target.platform === "linux"
        ? [LINUX_REFERENCE_DIRECTORY, BWRAP_REFERENCE_DIRECTORY]
        : []),
      ...(unixInstaller.length ? ["-C", installerDirectory, ...unixInstaller] : []),
    ],
  };
}

/** Compare the actual archived Linux reference bytes with the fixed repository materials. */
export async function verifyLinuxCargoArchive(
  archive,
  archivedEntries,
  repository,
  tarEnvironment,
  platform,
) {
  if (platform !== "linux") return;
  const selected = [
    ...LINUX_REFERENCE_FILES.map((entry) => ({
      path: LINUX_REFERENCE_DIRECTORY + "/" + entry.name,
      sha256: entry.sha256,
    })),
    ...Object.entries(BWRAP_REFERENCE_FILES).map(([name, sha256]) => ({
      path: BWRAP_REFERENCE_DIRECTORY + "/" + name,
      sha256,
    })),
  ];
  for (const { path, sha256 } of selected) {
    assert.equal(
      archivedEntries.filter((entry) => entry === path).length,
      1,
      "Archive lacks Linux license material",
    );
    const observed = await digest(join(repository, path));
    assert.equal(
      observed.sha256,
      sha256,
      "Linux license reference changed before archive verification",
    );
    const bytes = await readFile(join(repository, path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), observed.sha256);
    const archived = execFileSync("tar", ["-xOzf", archive, path], {
      cwd: repository,
      env: tarEnvironment,
      shell: false,
      timeout: 300000,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.ok(archived.equals(bytes), "Archived Linux license material differs: " + path);
  }
}
