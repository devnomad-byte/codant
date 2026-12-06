/** Archive an existing local build; do not execute it, publish it, or alter its source. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectReleasePayload,
  requirePayloadFile,
  verifyLinuxCargoArchive,
} from "./release-payload.mjs";
import {
  inspectBunReleaseReference,
  verifyBunReleaseArchive,
  BUN_REFERENCE_NOTICE,
} from "./bun-release-reference.mjs";

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const [bundleArg, outputArg, ...extra] = process.argv.slice(2);
assert.ok(
  bundleArg && outputArg && extra.length === 0,
  "Usage: node scripts/archive-local-binary.mjs <absolute-bundle-directory> <existing-absolute-output-root>",
);
assert.ok(["linux", "darwin"].includes(process.platform), "Requires Linux or macOS");
assert.ok(["x64", "arm64"].includes(process.arch), "Requires x64 or arm64");

async function canonicalDirectory(path, description) {
  assert.ok(
    isAbsolute(path) && resolve(path) === path,
    `${description} must be absolute and canonical`,
  );
  const info = await lstat(path);
  assert.ok(
    info.isDirectory() && !info.isSymbolicLink(),
    `${description} must be a direct directory`,
  );
  assert.equal(await realpath(path), path, `${description} must not contain links`);
  return path;
}
const bundle = await canonicalDirectory(bundleArg, "Bundle");
const outputRoot = await canonicalDirectory(outputArg, "Output root");
const inside = (parent, child) => {
  const part = relative(parent, child);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
};
assert.ok(
  !inside(bundle, outputRoot),
  "Output root must not be the bundle or a directory inside it",
);

// Use exactly the roots and file checks used by the hosted packaging workflow.
const payloadTarget = { platform: process.platform, arch: process.arch };
const payload = await collectReleasePayload(bundle, root, "codant", payloadTarget);
const inventory = payload.inventory;
const bunReference = await inspectBunReleaseReference({
  bundle,
  repository: root,
  executable: "codant",
  platform: process.platform,
  arch: process.arch,
});
for (const [path, sha256] of [
  ["build-provenance.json", bunReference.provenanceSHA256],
  ["codant", bunReference.codantSHA256],
  ["checker-runtime/manifest.json", bunReference.checkerManifestSHA256],
  ...bunReference.reference.map((entry) => [entry.path, entry.sha256]),
])
  assert.equal(
    requirePayloadFile(inventory, path).sha256,
    sha256,
    "Payload differs from Bun reference check: " + path,
  );
const byPath = new Map(inventory.map((entry) => [entry.path, entry]));
assert.equal(byPath.size, inventory.length, "Duplicate payload entry");
requirePayloadFile(inventory, "codant", { executable: true, privateFile: true });
requirePayloadFile(inventory, "checker-runtime/manifest.json");

// The checker manifest has no self-entry. Match its complete file/link set to the
// already-read payload inventory, including mode and content; it does not prove
// that the executable embeds this manifest's hash.
const { huntCheckerManifestSchema } =
  await import("../packages/core/dist/ant/hunt-checker-host.js");
const checkerEntry = byPath.get("checker-runtime/manifest.json");
assert.ok(checkerEntry.bytes <= 32 * 1024 * 1024, "Checker manifest exceeds read budget");
const checkerBytes = await readFile(join(bundle, "checker-runtime", "manifest.json"));
assert.equal(createHash("sha256").update(checkerBytes).digest("hex"), checkerEntry.sha256);
const checker = huntCheckerManifestSchema.parse(JSON.parse(checkerBytes.toString("utf8")));
assert.equal(checker.platform, process.platform, "Checker OS differs from the host");
assert.equal(checker.arch, process.arch, "Checker architecture differs from the host");
const checkerPaths = new Set();
for (const file of checker.files) {
  assert.ok(!checkerPaths.has(file.path), "Duplicate checker path");
  checkerPaths.add(file.path);
  const entry = byPath.get("checker-runtime/" + file.path);
  assert.ok(
    entry && entry.type !== "symlink",
    "Checker file is missing or not direct: " + file.path,
  );
  assert.equal(entry.bytes, file.bytes, "Checker file size differs: " + file.path);
  assert.equal(entry.sha256, file.sha256, "Checker file hash differs: " + file.path);
  assert.equal(file.mode & 0o170000, 0o100000, "Checker manifest file is not regular");
  assert.equal(entry.mode, file.mode & 0o777, "Checker file mode differs: " + file.path);
}
for (const link of checker.links) {
  assert.ok(!checkerPaths.has(link.path), "Duplicate checker path");
  checkerPaths.add(link.path);
  const entry = byPath.get("checker-runtime/" + link.path);
  assert.ok(entry && entry.type === "symlink", "Checker link is missing: " + link.path);
  assert.equal(entry.target, link.target, "Checker link target differs: " + link.path);
}
for (const entry of inventory) {
  if (entry.path.startsWith("checker-runtime/") && entry.path !== "checker-runtime/manifest.json")
    assert.ok(
      checkerPaths.has(entry.path.slice("checker-runtime/".length)),
      "Unlisted checker entry: " + entry.path,
    );
}
const checkerNode = requirePayloadFile(inventory, "checker-runtime/runtime/node", {
  executable: true,
});
const checkerLicense = requirePayloadFile(inventory, "checker-runtime/runtime/LICENSE");
const provenancePath = "checker-runtime/runtime/source-provenance.json";
const provenanceEntry = requirePayloadFile(inventory, provenancePath);
const provenanceInManifest = checker.files.find(
  (entry) => entry.path === "runtime/source-provenance.json",
);
assert.ok(provenanceInManifest, "Checker provenance is not covered by the checker manifest");
assert.equal(
  provenanceEntry.sha256,
  provenanceInManifest.sha256,
  "Checker provenance digest differs",
);
assert.ok(provenanceEntry.bytes <= 16 * 1024, "Checker provenance exceeds read budget");
const provenanceBytes = await readFile(join(bundle, provenancePath));
assert.equal(createHash("sha256").update(provenanceBytes).digest("hex"), provenanceEntry.sha256);
const provenance = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(provenanceBytes));
assert.ok(
  provenance && typeof provenance === "object" && !Array.isArray(provenance),
  "Invalid checker provenance",
);
if (provenance.schemaVersion === 1)
  throw new Error(
    "Checker provenance v1 may disclose build-host paths; rebuild with pnpm build:binary before archiving. The old build remains unchanged.",
  );
assert.equal(provenance.schemaVersion, 2, "Unsupported checker provenance; rebuild the binary");
assert.deepEqual(
  Object.keys(provenance).sort(),
  [
    "schemaVersion",
    "source",
    "nodeVersion",
    "nodeSHA256",
    "platform",
    "arch",
    "nodeLicenseSHA256",
    "npmVersion",
    "packageManager",
    "packageManagerSHA256",
    "lockfileSHA256",
  ].sort(),
  "Checker provenance fields differ from v2",
);
assert.equal(provenance.source, "original-node-build-host");
assert.equal(provenance.nodeVersion, checker.nodeVersion);
assert.equal(provenance.nodeSHA256, checkerNode.sha256);
assert.equal(provenance.nodeLicenseSHA256, checkerLicense.sha256);
assert.equal(provenance.platform, checker.platform);
assert.equal(provenance.arch, checker.arch);
assert.equal(provenance.npmVersion, checker.npmVersion);
assert.equal(provenance.packageManager, checker.packageManager);
assert.equal(provenance.lockfileSHA256, checker.lockfileSHA256);
// pnpm itself is not included in the runtime, so only its digest format can be checked here.
assert.match(provenance.packageManagerSHA256, /^[a-f0-9]{64}$/u);
const npmPath = "checker-runtime/runtime/node_modules/npm/package.json";
const npmEntry = requirePayloadFile(inventory, npmPath);
assert.ok(npmEntry.bytes <= 1024 * 1024, "Checker npm metadata exceeds read budget");
const npmBytes = await readFile(join(bundle, npmPath));
assert.equal(createHash("sha256").update(npmBytes).digest("hex"), npmEntry.sha256);
const npm = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(npmBytes));
assert.equal(npm.name, "npm");
assert.equal(npm.version, checker.npmVersion);

// Reject a mismatched native executable without starting it.
const file = await open(join(bundle, "codant"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
try {
  const header = Buffer.alloc(64);
  const { bytesRead } = await file.read(header, 0, header.length, 0);
  assert.equal(bytesRead, header.length, "Executable header is incomplete");
  if (process.platform === "linux") {
    assert.ok(
      header.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])),
      "Executable is not 64-bit little-endian ELF",
    );
    assert.ok([2, 3].includes(header.readUInt16LE(16)), "ELF is not executable");
    assert.equal(
      header.readUInt16LE(18),
      process.arch === "x64" ? 62 : 183,
      "ELF architecture differs from host",
    );
  } else {
    assert.equal(header.readUInt32LE(0), 0xfeedfacf, "Executable is not 64-bit Mach-O");
    assert.equal(
      header.readUInt32LE(4),
      process.arch === "x64" ? 0x01000007 : 0x0100000c,
      "Mach-O architecture differs from host",
    );
    assert.equal(header.readUInt32LE(12), 2, "Mach-O is not executable");
  }
} finally {
  await file.close();
}

const { inspectClipboardArtifact } = await import("../packages/core/dist/clipboard-artifact.js");
const { inspectDesktopArtifact } = await import("../packages/core/dist/desktop/artifact.js");
for (const [name, inspect] of [
  ["clipboard", inspectClipboardArtifact],
  ["desktop", inspectDesktopArtifact],
]) {
  const directory = `native/${name}-${process.platform}-${process.arch}`;
  requirePayloadFile(inventory, `${directory}/manifest.json`);
  requirePayloadFile(inventory, `${directory}/codant-${name}`, { executable: true });
  inspect(join(bundle, directory), process.platform, process.arch);
}
if (process.platform === "linux") {
  const { inspectLinuxNativeArtifact } =
    await import("../packages/core/dist/sandbox/linux-network-artifact.js");
  const native = inspectLinuxNativeArtifact(
    join(bundle, "native", `linux-${process.arch}`),
    process.arch,
  );
  native.close();
} else {
  const { inspectMacosGitArtifact } =
    await import("../packages/core/dist/sandbox/macos-git-artifact.js");
  const git = inspectMacosGitArtifact(
    join(bundle, "native", `macos-git-darwin-${process.arch}`),
    process.arch,
  );
  try {
    git.assertCurrent();
  } finally {
    git.close();
  }

  // This signed extension is optional; if present, verify it using the same
  // platform inspector as packaging and close the original artifact handles.
  const treeDirectory = join(bundle, "native", `macos-tree-darwin-${process.arch}`);
  let treePresent = true;
  try {
    await lstat(treeDirectory);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    treePresent = false;
  }
  if (treePresent) {
    const { inspectMacosTreeArtifact } =
      await import("../packages/core/dist/sandbox/macos-tree-artifact.js");
    const tree = inspectMacosTreeArtifact(treeDirectory, process.arch);
    try {
      tree.assertCurrent();
    } finally {
      tree.close();
    }
  }

  // Koffi is an external sidecar on macOS. Its own packaging manifest must
  // identify every loader file and the matching native module in this archive.
  const manifestPath = "native/koffi-manifest.json";
  const manifestEntry = requirePayloadFile(inventory, manifestPath);
  assert.ok(manifestEntry.bytes <= 1024 * 1024, "Koffi manifest exceeds read budget");
  const bytes = await readFile(join(bundle, manifestPath));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifestEntry.sha256);
  const koffi = JSON.parse(bytes.toString("utf8"));
  assert.equal(koffi.version, 1);
  assert.equal(koffi.source, "locked-installed-package");
  assert.equal(koffi.packageVersion, "3.3.1");
  assert.equal(koffi.platform, process.platform);
  assert.equal(koffi.arch, process.arch);
  assert.ok(Array.isArray(koffi.files), "Koffi file inventory is missing");
  const koffiPaths = new Set();
  for (const row of koffi.files) {
    assert.ok(
      typeof row.path === "string" && !koffiPaths.has(row.path),
      "Invalid or duplicate Koffi entry",
    );
    koffiPaths.add(row.path);
    const entry = requirePayloadFile(inventory, "native/" + row.path);
    assert.equal(entry.bytes, row.bytes, "Koffi size differs: " + row.path);
    assert.equal(entry.sha256, row.sha256, "Koffi hash differs: " + row.path);
  }
  for (const path of [
    "node_modules/koffi/package.json",
    "node_modules/koffi/LICENSE.txt",
    "node_modules/koffi/README.md",
    "node_modules/koffi/index.cjs",
    "node_modules/koffi/index.js",
    "node_modules/koffi/indirect.cjs",
    "node_modules/koffi/indirect.js",
    "node_modules/koffi/src/koffi/index.cjs",
    "node_modules/koffi/src/koffi/index.js",
    "node_modules/koffi/src/koffi/indirect.cjs",
    "node_modules/koffi/src/koffi/indirect.js",
    "node_modules/koffi/src/koffi/src/static.cjs",
    "node_modules/koffi/src/koffi/src/static.js",
    `node_modules/@koromix/koffi-darwin-${process.arch}/package.json`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/index.js`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/README.md`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/darwin_${process.arch}/koffi.node`,
  ])
    assert.ok(koffiPaths.has(path), "Required Koffi file missing: " + path);
}

// A unique private output directory and exclusive descriptor prevent overwriting
// previous candidates. A failure retains this directory for diagnosis.
const output = await mkdtemp(join(outputRoot, "codant-local-archive-"));
const outputInfo = await lstat(output);
assert.ok(
  outputInfo.isDirectory() && !outputInfo.isSymbolicLink() && (outputInfo.mode & 0o077) === 0,
  "Output directory is not private",
);
const actualOutput = await realpath(output);
const actualBundle = await realpath(bundle);
assert.equal(actualOutput, output, "Output directory changed");
assert.equal(actualBundle, bundle, "Bundle directory changed");
assert.ok(
  !inside(actualBundle, actualOutput) && !inside(actualOutput, actualBundle),
  "New output directory and bundle must not overlap",
);
const archiveName = `codant-local-${process.platform}-${process.arch}.tar.gz`;
const archivePath = join(output, archiveName);
const tarEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      ![
        "TAR_OPTIONS",
        "GZIP",
        "GZIP_OPT",
        "BZIP",
        "BZIP2",
        "XZ_OPT",
        "XZ_DEFAULTS",
        "POSIXLY_CORRECT",
      ].includes(name.toUpperCase()),
  ),
);
tarEnv.COPYFILE_DISABLE = "1";
const tar = (args, stdio) =>
  execFileSync("tar", args, {
    cwd: root,
    env: tarEnv,
    encoding: "utf8",
    shell: false,
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
    ...(stdio ? { stdio } : {}),
  });
const archive = await open(
  archivePath,
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
  0o600,
);
try {
  tar(
    ["-czf", "-", "--no-xattrs", "--no-acls", ...payload.tarArguments],
    ["ignore", archive.fd, "pipe"],
  );
} finally {
  await archive.close();
}
const archived = tar(["-tzf", archivePath])
  .split(/\r?\n/u)
  .filter(Boolean)
  .map((entry) => entry.replace(/\/$/u, ""));
assert.deepEqual(
  [...archived].sort(),
  [...payload.entries].sort(),
  "Archive entry set differs from payload",
);
assert.deepEqual(
  await collectReleasePayload(bundle, root, "codant", payloadTarget),
  payload,
  "Payload changed while archiving",
);
await verifyBunReleaseArchive({
  archive: archivePath,
  archivedEntries: archived,
  bundle,
  repository: root,
  reference: bunReference,
  tarEnvironment: tarEnv,
});
await verifyLinuxCargoArchive(archivePath, archived, root, tarEnv, payloadTarget.platform);
const archiveHash = createHash("sha256");
for await (const chunk of createReadStream(archivePath)) archiveHash.update(chunk);
await writeFile(join(output, "SHA256SUMS"), `${archiveHash.digest("hex")}  ${archiveName}\n`, {
  flag: "wx",
  mode: 0o600,
});
await writeFile(
  join(output, "README.txt"),
  "Local candidate only: not published, not a release, and not validated by installation or product execution.\n" +
    "Check SHA256SUMS, then extract the complete archive and run 'sh install.sh' from its directory.\n" +
    "The installer uses the bundled Node, installs for this user, and reports PATH instructions when needed.\n" +
    "Keep all archive contents together. Third-party distribution licenses still require review.\n" +
    BUN_REFERENCE_NOTICE +
    "\n" +
    "The source build directory was retained; no setup, product command, or cleanup was run.\n",
  { flag: "wx", mode: 0o600 },
);
process.stdout.write(`Local candidate archive: ${archivePath}\n`);
