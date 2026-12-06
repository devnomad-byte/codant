/** Package an already built, complete Windows standalone tree; never include user data. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectBunReleaseReference,
  BUN_REFERENCE_DIRECTORY,
  BUN_REFERENCE_FILES,
} from "./bun-release-reference.mjs";
import { inspectWindowsCargoReference, windowsCargoReference } from "./windows-cargo-reference.mjs";
import { windowsPackageIdentity } from "./windows-package-identity.mjs";
import {
  assertWindowsCheckerInventory,
  assertWindowsCheckerPackages,
  readWindowsCheckerManifest,
  readWindowsCheckerSourceInventory,
} from "./windows-checker-inventory.mjs";

const require = createRequire(import.meta.url);
const { fileDigest, validateManifest } = require("./windows-distribution/start-codant.cjs");
const [input, outputRoot, option, ...extra] = process.argv.slice(2);
if (
  (option !== undefined && option !== "--npm") ||
  extra.length !== 0 ||
  !input ||
  !outputRoot ||
  !isAbsolute(input) ||
  !isAbsolute(outputRoot)
)
  throw new Error(
    "Usage: node scripts/package-windows-release.mjs ABSOLUTE_BUNDLE EXISTING_OUTPUT_DIRECTORY [--npm]",
  );
const { canonical: inputDirectory } = await canonicalDirectory(input);
const { canonical: outputParent, facts: parentIdentity } = await canonicalDirectory(outputRoot);
const relativeOutput = relative(inputDirectory, outputParent);
if (
  relativeOutput === "" ||
  (relativeOutput !== ".." && !relativeOutput.startsWith(".." + sep) && !isAbsolute(relativeOutput))
)
  throw new Error("Packaging output root must be outside the input bundle");
const repository = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const bunReference = await inspectBunReleaseReference({
  bundle: input,
  repository,
  executable: "codant.exe",
  platform: "win32",
  arch: "x64",
});
const checker = await readWindowsCheckerManifest(input, bunReference.checkerManifestSHA256);
assertWindowsCheckerInventory(checker, await readWindowsCheckerSourceInventory(input), false);
const cargoReference = await inspectWindowsCargoReference({ repository, bundle: input });
const currentParent = await canonicalDirectory(outputParent);
assert.ok(
  currentParent.canonical === outputParent &&
    currentParent.facts.dev === parentIdentity.dev &&
    currentParent.facts.ino === parentIdentity.ino,
  "Windows distribution output directory identity changed before staging",
);
const output = await mkdtemp(join(outputParent, "Codant-Windows-x64-"));
let stageIdentity;
let receipt;
try {
  const currentStage = await canonicalDirectory(output);
  assert.equal(currentStage.canonical, output);
  stageIdentity = currentStage.facts;
  receipt = await writeDistribution(output);
} catch (error) {
  try {
    assert.ok(stageIdentity && dirname(output) === outputParent, "Unconfirmed staging directory");
    // Only reclaim a stage in a trusted tree. Keep the primary error if a root,
    // ancestor, or stage no longer has the ownership needed for removal.
    const windowsIntegrity =
      process.platform === "win32"
        ? (await import("../packages/core/dist/runtime-privacy-win32.js"))
            .assertWindowsInstallationIntegrity
        : undefined;
    if (process.platform === "win32")
      assert.equal(
        typeof windowsIntegrity,
        "function",
        "Windows staging ACL verification unavailable",
      );
    for (let current = output; ; current = dirname(current)) {
      const { canonical, facts: info } = await canonicalDirectory(current);
      assert.equal(canonical, current, "Windows distribution staging path changed");
      if (current === output || current === outputParent) {
        const initial = current === output ? stageIdentity : parentIdentity;
        assert.ok(
          initial.ino !== 0n && info.dev === initial.dev && info.ino === initial.ino,
          "Windows distribution staging directory identity changed",
        );
      }
      if (process.platform === "win32") {
        windowsIntegrity(current, true, current !== output);
      } else {
        assert.ok(
          (info.uid === 0n || info.uid === BigInt(process.getuid())) && (info.mode & 0o022n) === 0n,
          "Windows distribution staging directory is writable by another user",
        );
      }
      if (dirname(current) === current) break;
    }
    await rm(output, { recursive: true });
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      "Windows distribution failed; staging cleanup unconfirmed at " + output,
      { cause: error },
    );
  }
  throw error;
}
process.stdout.write(JSON.stringify(receipt) + "\n");

async function canonicalDirectory(path) {
  const facts = await lstat(path, { bigint: true });
  const canonical = await realpath(path);
  assert.ok(
    facts.isDirectory() &&
      !facts.isSymbolicLink() &&
      canonical.toLowerCase() === resolve(path).toLowerCase(),
    "Packaging root must be a canonical directory",
  );
  return { canonical, facts };
}

async function writeDistribution(output) {
  const files = [];
  const checkerModes = new Map();
  async function copy(from, to) {
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error("Distribution cannot contain links: " + from);
    if (info.isDirectory()) {
      await mkdir(to, { recursive: true });
      for (const name of (await readdir(from)).sort()) await copy(join(from, name), join(to, name));
    } else if (info.isFile()) {
      const checkerPath = relative(join(input, "checker-runtime"), from);
      if (
        checkerPath !== "" &&
        checkerPath !== ".." &&
        !checkerPath.startsWith(".." + sep) &&
        !isAbsolute(checkerPath) &&
        info.nlink !== 1
      )
        throw new Error("Distribution checker input must not have hard links: " + from);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to, constants.COPYFILE_EXCL);
      const sha256 = await fileDigest(from);
      if ((await fileDigest(to)) !== sha256) throw new Error("Distribution copy differs: " + from);
      const path = relative(output, to).split(sep).join("/");
      if (path.startsWith("payload/checker-runtime/"))
        checkerModes.set(path, (await lstat(to)).mode);
      files.push({ path, bytes: info.size, sha256 });
    } else throw new Error("Distribution contains a non-file entry: " + from);
  }
  // The build scratch directory is intentionally outside this allowlist.
  for (const name of ["codant.exe", "native", "checker-runtime", "build-provenance.json"])
    await copy(join(input, name), join(output, "payload", name));
  const launchFiles = ["Start-Codant.cmd", "Codant.cmd", "start-codant.cjs", "README.txt"];
  if (option === "--npm") launchFiles.push("msi-launcher.cjs");
  for (const name of launchFiles)
    await copy(join(repository, "scripts/windows-distribution", name), join(output, name));
  await copy(join(repository, "LICENSE"), join(output, "LICENSE"));
  await copy(join(repository, "THIRD_PARTY_NOTICES.md"), join(output, "THIRD_PARTY_NOTICES.md"));
  await copy(join(input, "THIRD_PARTY_JS_NOTICES.txt"), join(output, "THIRD_PARTY_JS_NOTICES.txt"));
  for (const item of BUN_REFERENCE_FILES) {
    const name = BUN_REFERENCE_DIRECTORY + "/" + item.name;
    await copy(join(repository, name), join(output, name));
  }
  for (const item of windowsCargoReference.files) {
    const name = windowsCargoReference.directory + "/" + item.name;
    await copy(join(repository, name), join(output, name));
  }
  const selected = new Map(files.map((file) => [file.path, file.sha256]));
  const checkerPrefix = "payload/checker-runtime/";
  assertWindowsCheckerInventory(
    checker,
    files
      .filter(
        (file) =>
          file.path.startsWith(checkerPrefix) && file.path !== checkerPrefix + "manifest.json",
      )
      .map((file) => ({
        ...file,
        path: file.path.slice(checkerPrefix.length),
        type: "file",
        mode: checkerModes.get(file.path),
      })),
  );
  const copiedCheckerPackage = async (path) =>
    JSON.parse(await readFile(join(output, "payload", "checker-runtime", path), "utf8"));
  assertWindowsCheckerPackages(
    checker,
    await copiedCheckerPackage("package.json"),
    await copiedCheckerPackage("runtime/node_modules/npm/package.json"),
  );
  for (const [path, sha256] of [
    ["payload/build-provenance.json", bunReference.provenanceSHA256],
    ["payload/codant.exe", bunReference.codantSHA256],
    ["payload/checker-runtime/manifest.json", bunReference.checkerManifestSHA256],
    ["payload/native/windows-x64/manifest.json", cargoReference.manifest],
    ...bunReference.reference.map((entry) => [entry.path, entry.sha256]),
    ...windowsCargoReference.files.map((entry) => [
      windowsCargoReference.directory + "/" + entry.name,
      entry.sha256,
    ]),
  ])
    assert.equal(selected.get(path), sha256, "Copied release reference input differs: " + path);
  assert.deepEqual(
    await inspectBunReleaseReference({
      bundle: input,
      repository,
      executable: "codant.exe",
      platform: "win32",
      arch: "x64",
    }),
    bunReference,
    "Bun reference inputs changed while packaging",
  );
  assert.deepEqual(
    await inspectWindowsCargoReference({ repository, bundle: input }),
    cargoReference,
    "Windows Cargo inputs changed while packaging",
  );
  if (option === "--npm") {
    const identity = await windowsPackageIdentity("windows-x64", (name) => selected.get(name));
    const path = "package-id.txt";
    const destination = join(output, path);
    const contents = identity + "\n";
    await writeFile(destination, contents, { flag: "wx" });
    files.push({ path, bytes: Buffer.byteLength(contents), sha256: await fileDigest(destination) });
  }
  const manifest = validateManifest({
    schema: 1,
    platform: "win32",
    arch: "x64",
    files,
    bunReference,
  });
  await writeFile(join(output, "distribution.json"), JSON.stringify(manifest, null, 2) + "\n", {
    flag: "wx",
  });
  return {
    directory: output,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
  };
}
