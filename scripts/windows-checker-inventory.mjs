/** Compare Windows release files with the original, build-bound checker manifest. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { huntCheckerManifestSchema } from "../packages/core/dist/ant/hunt-checker-host.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { windowsReleaseArch } from "./windows-release-target.mjs";

// Keep the release contract aligned with the fixed inputs in HuntCheckerHost.
const REQUIRED_CHECKER_FILES = [
  "package.json",
  "runtime/node.exe",
  "runtime/node_modules/npm/bin/npm-cli.js",
  "runtime/node_modules/npm/package.json",
  "dist/platform.js",
  ...[
    "hunt-check-bootstrap.js",
    "hunt-check-typescript.js",
    "hunt-check-eslint.js",
    "hunt-check-vitest.js",
    "hunt-check-artifact.js",
    "hunt-check-dependency-hook.js",
    "hunt-check-vitest-setup.js",
    "hunt-check-adapter-files.js",
  ].map((name) => "dist/ant/" + name),
];

function windowsKey(path) {
  assert.ok(typeof path === "string" && path.length > 0 && path.length <= 4096);
  for (const part of path.split("/")) {
    assert.ok(
      part &&
        part !== "." &&
        part !== ".." &&
        !/[\\:\x00-\x1f\x7f<>"|?*]/u.test(part) &&
        !/[. ]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(part),
      "Unsafe checker path: " + path,
    );
  }
  return path.toLowerCase();
}

function recordTargetPath(namespace, path, finalType = "file") {
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const name = parts.slice(0, index + 1).join("/");
    const key = windowsKey(name);
    const type = index === parts.length - 1 ? finalType : "directory";
    const previous = namespace.get(key);
    assert.ok(
      previous === undefined || (previous.name === name && previous.type === type),
      "Conflicting Windows checker target path: " + name,
    );
    namespace.set(key, { name, type });
  }
}

/** Do not import or execute a verifier from the release bundle itself. */
export async function readWindowsCheckerManifest(bundle, expectedHash, arch = "x64") {
  windowsReleaseArch(arch);
  const bytes = await readPackagingFile(
    join(bundle, "checker-runtime", "manifest.json"),
    32 * 1024 * 1024,
  );
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    expectedHash,
    "Checker manifest changed",
  );
  const manifest = huntCheckerManifestSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  assert.equal(manifest.platform, "win32", "Checker platform differs");
  assert.equal(manifest.arch, arch, "Checker architecture differs");
  return manifest;
}

/** Check source names and metadata before creating a distributable output. */
export async function readWindowsCheckerSourceInventory(bundle) {
  const root = join(bundle, "checker-runtime");
  const rootInfo = await lstat(root);
  assert.ok(rootInfo.isDirectory() && !rootInfo.isSymbolicLink(), "Checker root is not direct");
  const inventory = [];
  const targets = new Map();
  let foundManifest = false;
  const walk = async (directory, prefix = "") => {
    for (const name of (await readdir(directory)).sort()) {
      const relativePath = prefix ? prefix + "/" + name : name;
      windowsKey(relativePath);
      const path = join(directory, name);
      const info = await lstat(path);
      assert.ok(!info.isSymbolicLink(), "Checker source contains a link: " + relativePath);
      recordTargetPath(targets, relativePath, info.isDirectory() ? "directory" : "file");
      if (info.isDirectory()) await walk(path, relativePath);
      else {
        assert.ok(
          info.isFile() && info.nlink === 1,
          "Checker source is not an unshared file: " + relativePath,
        );
        if (relativePath === "manifest.json") foundManifest = true;
        else
          inventory.push({ path: relativePath, type: "file", bytes: info.size, mode: info.mode });
      }
    }
  };
  await walk(root);
  assert.ok(foundManifest, "Checker manifest is missing");
  return inventory;
}

/** The manifest does not list itself; its hash is checked separately. */
export function assertWindowsCheckerInventory(manifest, inventory, requireHashes = true) {
  const [major, minor, patch] = manifest.nodeVersion.slice(1).split(".").map(Number);
  assert.ok(
    major === 24 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 1))),
    "Unsupported checker Node version",
  );
  assert.equal(manifest.links.length, 0, "Windows checker links are not supported");
  const expected = new Map();
  const expectedTargets = new Map();
  for (const file of manifest.files) {
    const key = windowsKey(file.path);
    recordTargetPath(expectedTargets, file.path);
    assert.notEqual(key, "manifest.json", "Checker manifest must not list itself");
    assert.ok(!expected.has(key), "Duplicate checker path: " + file.path);
    assert.equal(file.mode, 0o100666, "Unsupported Windows checker file mode: " + file.path);
    expected.set(key, file);
  }
  for (const path of [
    ...REQUIRED_CHECKER_FILES,
    ...Object.values(manifest.libraries).flatMap((library) => [library.entry, library.package]),
  ])
    assert.ok(
      expected.get(windowsKey(path))?.path === path,
      "Checker manifest lacks required file: " + path,
    );
  for (const path of ["package.json", "runtime/node_modules/npm/package.json"])
    assert.ok(
      expected.get(windowsKey(path)).bytes <= 1024 * 1024,
      "Checker metadata exceeds budget: " + path,
    );

  const seen = new Set();
  const actualTargets = new Map();
  for (const entry of inventory) {
    const key = windowsKey(entry.path);
    recordTargetPath(actualTargets, entry.path);
    assert.ok(!seen.has(key), "Duplicate packaged checker path: " + entry.path);
    seen.add(key);
    const file = expected.get(key);
    assert.ok(file && file.path === entry.path, "Unexpected packaged checker file: " + entry.path);
    assert.equal(entry.type, "file", "Checker entry is not a regular file: " + entry.path);
    assert.equal(entry.bytes, file.bytes, "Checker file size differs: " + entry.path);
    assert.equal(entry.mode, file.mode, "Checker file mode differs: " + entry.path);
    if (requireHashes)
      assert.equal(entry.sha256, file.sha256, "Checker file digest differs: " + entry.path);
  }
  for (const [key, file] of expected)
    assert.ok(seen.has(key), "Checker file is missing: " + file.path);
}

export function assertWindowsCheckerPackages(manifest, corePackage, npmPackage) {
  assert.equal(corePackage?.name, "@codant/core", "Checker package name differs");
  assert.equal(corePackage?.version, manifest.packageVersion, "Checker package version differs");
  assert.equal(npmPackage?.name, "npm", "Checker npm package name differs");
  assert.equal(npmPackage?.version, manifest.npmVersion, "Checker npm version differs");
}
