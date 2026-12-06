/** Build only on macOS. Never launch the resulting bootstrap or a target command. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectMacosGitArtifact,
  macosGitTarget,
  MACOS_GIT_NAME,
  MACOS_GIT_SOURCE_SHA256,
} from "../packages/core/dist/sandbox/macos-git-artifact.js";
import { MACOS_GIT_SOURCES } from "../packages/core/dist/sandbox/macos-git-source.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { stageMacosGit } from "./package-macos-git.mjs";

if (
  process.platform !== "darwin" ||
  process.argv.length > 3 ||
  (process.argv[2] && process.argv[2] !== process.arch)
)
  throw new Error("Build macOS Git helper on its target host: build-macos-git.mjs [host arch]");
const target = macosGitTarget();
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const crate = join(root, "packages/core/native/macos-git-read");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
for (const [name, sha256] of MACOS_GIT_SOURCES)
  if (digest(await readPackagingFile(join(crate, name), 1024 * 1024)) !== sha256)
    throw new Error("macOS Git source changed; review and rebuild source pins: " + name);
await mkdir(join(root, "dist"), { recursive: true });
const output = await mkdtemp(join(root, "dist/codant-macos-git-"));
const result = spawnSync(
  "cargo",
  [
    "+1.95.0",
    "build",
    "--release",
    "--locked",
    "--offline",
    "--manifest-path",
    join(crate, "Cargo.toml"),
    "--target",
    target,
    "--target-dir",
    join(output, "cargo-target"),
  ],
  {
    cwd: crate,
    shell: false,
    windowsHide: true,
    timeout: 300000,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
    env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
  },
);
if (result.error || result.status !== 0)
  throw new Error("macOS Git build failed; original output retained: " + output, {
    cause: result.error ?? result.stderr,
  });
// Capture build inputs again: a concurrent edit cannot be labelled with the earlier pins.
for (const [name, sha256] of MACOS_GIT_SOURCES)
  if (digest(await readPackagingFile(join(crate, name), 1024 * 1024)) !== sha256)
    throw new Error("macOS Git source changed during build: " + name);
const binary = await readPackagingFile(
  join(output, "cargo-target", target, "release", MACOS_GIT_NAME),
  32 * 1024 * 1024,
);
const sidecar = join(output, "sidecar");
await mkdir(sidecar, { mode: 0o700 });
await writeFile(join(sidecar, MACOS_GIT_NAME), binary, { flag: "wx", mode: 0o700 });
await writeFile(
  join(sidecar, "manifest.json"),
  JSON.stringify({
    schemaVersion: 1,
    name: MACOS_GIT_NAME,
    version: "1.0.0",
    platform: "darwin",
    arch: process.arch,
    target,
    sourceSha256: MACOS_GIT_SOURCE_SHA256,
    sha256: digest(binary),
    bytes: binary.length,
  }) + "\n",
  { flag: "wx", mode: 0o600 },
);
for (const name of ["LICENSE", "NOTICE", "source-provenance.json"])
  await writeFile(join(sidecar, name), await readPackagingFile(join(crate, name), 32768), {
    flag: "wx",
    mode: 0o600,
  });
const built = inspectMacosGitArtifact(sidecar);
built.close();
const prepared = join(output, "node-sidecar");
await stageMacosGit(sidecar, prepared);
const nativeRoot = join(root, "packages/core/dist/native");
await mkdir(nativeRoot, { recursive: true });
const nativeInfo = await lstat(nativeRoot);
if (!nativeInfo.isDirectory() || nativeInfo.isSymbolicLink())
  throw new Error("macOS Git install directory is not original");
const resolvedNative = await realpath(nativeRoot);
const resolvedOutput = await realpath(output);
if (
  relative(root, resolvedNative) !== join("packages", "core", "dist", "native") ||
  dirname(resolvedOutput) !== join(root, "dist")
)
  throw new Error("macOS Git install escaped the intended build directories");
const destination = join(resolvedNative, `macos-git-darwin-${process.arch}`);
const backup = join(resolvedOutput, "previous-node-sidecar");
let previous = false;
try {
  const current = await lstat(destination);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    dirname(await realpath(destination)) !== resolvedNative
  )
    throw new Error("macOS Git existing installation is not an original directory");
  previous = true;
} catch (cause) {
  if (cause?.code !== "ENOENT") throw cause;
}
if (previous) await rename(destination, backup);
try {
  await rename(prepared, destination);
} catch (cause) {
  if (previous) {
    try {
      await rename(backup, destination);
    } catch (restoreFailure) {
      throw new AggregateError(
        [cause, restoreFailure],
        "Original macOS Git output retained: " + backup,
      );
    }
  }
  throw cause;
}
process.stdout.write(
  JSON.stringify({
    output,
    target,
    bytes: binary.length,
    sha256: digest(binary),
    dependencies: 0,
  }) + "\n",
);
