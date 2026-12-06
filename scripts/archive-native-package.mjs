/** Package build evidence, never run compiled executables, setup, tests or cleanup. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  appendFile,
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectReleasePayload,
  requirePayloadFile,
  verifyLinuxCargoArchive,
} from "./release-payload.mjs";
import { inspectBunReleaseReference, verifyBunReleaseArchive } from "./bun-release-reference.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const dist = join(root, "dist");
const facts = JSON.parse(await readFile(join(dist, "package-input.json"), "utf8"));
assert.equal(facts.version, 1);
assert.equal(facts.commit, process.env.GITHUB_SHA);
assert.equal(facts.platform, process.platform);
assert.equal(facts.arch, process.arch);
assert.equal(facts.node, process.versions.node);
assert.equal(await realpath(facts.nodePackages), facts.nodePackages);
assert.equal(relative(dist, facts.nodePackages).split(sep).length, 1);
assert.ok(relative(dist, facts.nodePackages).startsWith("node-packages-"));
const tarEnvironment = {
  ...Object.fromEntries(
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
  ),
  COPYFILE_DISABLE: "1",
};
const run = (file, args) =>
  execFileSync(file, args, {
    cwd: root,
    env: file === "tar" ? tarEnvironment : process.env,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 300000,
    maxBuffer: 16 * 1024 * 1024,
  });
const bun = JSON.parse(
  run("bun", [
    "-e",
    "process.stdout.write(JSON.stringify({version:Bun.version,platform:process.platform,arch:process.arch}))",
  ]),
);
assert.deepEqual(bun, { version: facts.bun, platform: facts.platform, arch: facts.arch });
let rust = null;
if (process.platform !== "darwin") {
  rust = run("rustc", ["+1.95.0", "-Vv"]).trim();
  assert.match(rust, /^rustc 1\.95\.0 /);
  assert.ok(rust.split(/\r?\n/).includes(`host: ${facts.rustTarget}`));
}
const binaries = (await readdir(dist)).filter((name) => name.startsWith("codant-binary-"));
assert.equal(binaries.length, 1, "Expected exactly one fresh Bun build");
const binaryDirectory = join(dist, binaries[0]);
assert.equal(await realpath(binaryDirectory), binaryDirectory);
assert.ok((await lstat(binaryDirectory)).isDirectory());
const output = await mkdtemp(join(dist, "package-artifacts-"));
async function digest(path) {
  const info = await lstat(path);
  assert.ok(info.isFile() && !info.isSymbolicLink());
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { bytes: info.size, sha256: hash.digest("hex"), mode: info.mode & 0o777 };
}
const executable = process.platform === "win32" ? "codant.exe" : "codant";
const payloadTarget = { platform: facts.platform, arch: facts.arch };
const payload = await collectReleasePayload(binaryDirectory, root, executable, payloadTarget);
const inventory = payload.inventory;
const bunReference = await inspectBunReleaseReference({
  bundle: binaryDirectory,
  repository: root,
  executable,
  platform: facts.platform,
  arch: facts.arch,
});
assert.equal(
  bunReference.bunVersion,
  facts.bun,
  "Bun build record differs from runner's reported version",
);
for (const [path, sha256] of [
  ["build-provenance.json", bunReference.provenanceSHA256],
  [executable, bunReference.codantSHA256],
  ["checker-runtime/manifest.json", bunReference.checkerManifestSHA256],
  ...bunReference.reference.map((entry) => [entry.path, entry.sha256]),
])
  assert.equal(
    requirePayloadFile(inventory, path).sha256,
    sha256,
    "Payload differs from Bun reference check: " + path,
  );
const names = new Set(inventory.map((entry) => entry.path));
assert.ok(names.has(process.platform === "win32" ? "codant.exe" : "codant"));
const native = process.platform === "win32" ? `windows-${process.arch}` : `linux-${process.arch}`;
const helpers =
  process.platform === "win32"
    ? [
        "codant-windows-sandbox.exe",
        "codant-windows-sandbox-setup.exe",
        "codant-command-runner.exe",
      ]
    : process.platform === "linux"
      ? ["codant-linux-network"]
      : [];
for (const name of helpers)
  requirePayloadFile(inventory, `native/${native}/${name}`, {
    executable: process.platform === "linux",
    privateFile: process.platform === "linux",
  });
if (helpers.length)
  requirePayloadFile(inventory, `native/${native}/manifest.json`, {
    privateFile: process.platform === "linux",
  });
if (process.platform === "linux")
  for (const name of ["source-provenance.json", "LICENSE", "NOTICE"])
    requirePayloadFile(inventory, `native/${native}/${name}`, { privateFile: true });
if (process.platform === "linux") {
  const { inspectLinuxNativeArtifact } =
    await import("../packages/core/dist/sandbox/linux-network-artifact.js");
  const artifact = inspectLinuxNativeArtifact(
    join(binaryDirectory, "native", native),
    process.arch,
  );
  artifact.close();
}
const nativeMetadata = helpers.length
  ? JSON.parse(await readFile(join(binaryDirectory, "native", native, "manifest.json"), "utf8"))
  : null;
if (nativeMetadata) assert.match(nativeMetadata.sourceSha256, /^[a-f0-9]{64}$/);
if (process.platform === "win32" || process.platform === "darwin") {
  requirePayloadFile(inventory, "native/koffi-manifest.json");
  requirePayloadFile(
    inventory,
    `native/node_modules/@koromix/koffi-${process.platform}-${process.arch}/${process.platform}_${process.arch}/koffi.node`,
  );
}
const archives = [];
const expectedPackages = [];
for (const name of ["core", "api", "cli", "ui", "sdk"]) {
  const metadata = JSON.parse(await readFile(join(root, "packages", name, "package.json"), "utf8"));
  const filename = `${metadata.name.replace("@", "").replace("/", "-")}-${metadata.version}.tgz`;
  expectedPackages.push(filename);
  const source = join(facts.nodePackages, filename);
  const listing = run("tar", ["-tzf", source]).split(/\r?\n/);
  assert.ok(
    listing.includes("package/package.json") &&
      listing.some((entry) => entry.startsWith("package/dist/") && entry.endsWith(".js")),
    `${name} tarball must contain emitted code`,
  );
  if (name === "core") {
    for (const helper of helpers)
      assert.ok(listing.includes(`package/dist/native/${native}/${helper}`));
    if (process.platform === "linux") {
      const executable = run("tar", [
        "-tvzf",
        source,
        `package/dist/native/${native}/codant-linux-network`,
      ]);
      assert.match(executable, /^-..x/, "Packed Linux helper must keep its owner execute bit");
    }
  }
  await copyFile(source, join(output, filename), constants.COPYFILE_EXCL);
  archives.push({ path: filename, ...(await digest(join(output, filename))) });
}
assert.deepEqual((await readdir(facts.nodePackages)).sort(), expectedPackages.sort());
const binaryArchive = `codant-${process.platform}-${process.arch}-bun.tar.gz`;
const binaryArchivePath = join(output, binaryArchive);
run("tar", ["-czf", binaryArchivePath, "--no-xattrs", "--no-acls", ...payload.tarArguments]);
const archivedEntries = run("tar", ["-tzf", binaryArchivePath])
  .split(/\r?\n/u)
  .filter(Boolean)
  .map((entry) => entry.replace(/\/$/u, ""));
assert.deepEqual(
  [...archivedEntries].sort(),
  [...payload.entries].sort(),
  "Archive entry set differs",
);
assert.deepEqual(
  await collectReleasePayload(binaryDirectory, root, executable, payloadTarget),
  payload,
  "Archive source changed while packaging",
);
await verifyBunReleaseArchive({
  archive: binaryArchivePath,
  archivedEntries,
  bundle: binaryDirectory,
  repository: root,
  reference: bunReference,
  tarEnvironment,
});
await verifyLinuxCargoArchive(
  binaryArchivePath,
  archivedEntries,
  root,
  tarEnvironment,
  payloadTarget.platform,
);
archives.push({ path: binaryArchive, ...(await digest(join(output, binaryArchive))) });
const evidence = {
  version: 1,
  commit: facts.commit,
  platform: facts.platform,
  arch: facts.arch,
  runner: facts.runner,
  runnerImage: facts.runnerImage,
  tools: { node: facts.node, pnpm: facts.pnpm, bun: facts.bun, rust },
  nativeTarget: helpers.length ? facts.rustTarget : null,
  nativeSourceSha256: nativeMetadata?.sourceSha256 ?? null,
  bunReference,
  nativeBuild: helpers.length ? "compiled-and-packaged" : "not-applicable-seatbelt",
  archives,
  binaryFiles: inventory,
  validation: {
    compilation: true,
    packaging: true,
    productExecuted: false,
    setupExecuted: false,
    isolationVerified: false,
    published: false,
  },
};
await writeFile(join(output, "build-evidence.json"), JSON.stringify(evidence, null, 2) + "\n", {
  flag: "wx",
  mode: 0o600,
});
await writeFile(
  join(output, "SHA256SUMS"),
  archives.map((entry) => `${entry.sha256}  ${entry.path}\n`).join(""),
  { flag: "wx", mode: 0o600 },
);
await appendFile(process.env.GITHUB_OUTPUT, `directory=${output}\n`);
process.stdout.write(`Packaged five Node tarballs and the complete Bun directory at ${output}\n`);
