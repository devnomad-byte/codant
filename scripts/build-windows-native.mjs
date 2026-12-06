/** Build only on a Windows packaging worker. Never performs setup or runs a sandbox. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectWindowsNativeArtifact,
  WINDOWS_NATIVE_BINARIES,
  WINDOWS_NATIVE_TARGETS,
  WINDOWS_NATIVE_VERSION,
} from "../packages/core/dist/sandbox/windows-native-artifact.js";
import {
  PINNED_WINDOWS_NATIVE_SOURCES,
  WINDOWS_NATIVE_SOURCE_SHA256,
} from "../packages/core/dist/sandbox/windows-native-source.js";
import { assertWindowsInstallationIntegrity } from "../packages/core/dist/runtime-privacy-win32.js";
import { vacantWindowsNativeOutput } from "./check-windows-native-output.mjs";

if (process.platform !== "win32")
  throw new Error("Windows native packaging requires a Windows builder; cargo was not started");
const arch = process.argv[2] ?? process.arch;
if (process.argv.length > 3 || (arch !== "x64" && arch !== "arm64"))
  throw new Error("Usage: build-windows-native.mjs [x64|arm64]");
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const { destination, occupied } = await vacantWindowsNativeOutput(root, arch);
const crate = join(root, "packages/core/native/windows-sandbox");
for (const row of PINNED_WINDOWS_NATIVE_SOURCES) {
  const path = join(crate, row.name),
    info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024 * 1024)
    throw new Error("Invalid native source: " + row.name);
  if (
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex") !== row.sha256
  )
    throw new Error("Native source differs from reviewed source: " + row.name);
}
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
const output = await mkdtemp(join(dist, "codant-windows-native-"));
// Staging inherits the builder's actual DACL. Never mutate it or mistake a SHA for trust.
// Fail before cargo if this is a shared writable build tree; use a private packaging worker.
try {
  for (let path = output; ; path = dirname(path)) {
    assertWindowsInstallationIntegrity(path, true, path !== output);
    if (dirname(path) === path) break;
  }
} catch (cause) {
  throw new Error(
    "Windows native packaging requires a trusted private build directory; no DACL was changed",
    { cause },
  );
}
const target = WINDOWS_NATIVE_TARGETS[arch];
const built = spawnSync(
  "cargo",
  [
    "+1.95.0",
    "build",
    "--manifest-path",
    join(crate, "Cargo.toml"),
    "--locked",
    "--release",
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
    env: {
      ...process.env,
      RUSTUP_AUTO_INSTALL: "0",
      // Release helpers must run without a separately installed VC runtime.
      // --target keeps this setting away from host build scripts and proc macros.
      CARGO_ENCODED_RUSTFLAGS: "-C\u001ftarget-feature=+crt-static",
    },
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  },
);
if (built.error || built.status !== 0)
  throw new Error("Locked Windows native compilation failed; outputs retained at " + output, {
    cause: built.error ?? built.stderr,
  });
const staging = join(output, "sidecar");
await mkdir(staging);
const binaries = {};
for (const name of WINDOWS_NATIVE_BINARIES) {
  const path = join(output, "cargo-target", target, "release", name),
    info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 64 || info.size > 128 * 1024 * 1024)
    throw new Error("Invalid PE output: " + name);
  const bytes = await readFile(path);
  binaries[name] = {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  await writeFile(join(staging, name), bytes, { flag: "wx" });
}
await writeFile(
  join(staging, "manifest.json"),
  JSON.stringify({
    schemaVersion: 1,
    version: WINDOWS_NATIVE_VERSION,
    arch,
    target,
    sourceSha256: WINDOWS_NATIVE_SOURCE_SHA256,
    binaries,
  }) + "\n",
  { flag: "wx" },
);
for (const name of ["LICENSE", "NOTICE", "source-provenance.json"])
  await writeFile(join(staging, name), await readFile(join(crate, name)), { flag: "wx" });
const checked = inspectWindowsNativeArtifact(staging, undefined, arch);
checked.close();
// A packaging run uses a fresh output tree. Never silently replace an existing sidecar.
await mkdir(dirname(destination), { recursive: true });
try {
  await mkdir(destination);
} catch (error) {
  if (error.code === "EEXIST") throw new Error(occupied, { cause: error });
  throw error;
}
for (const name of [
  ...WINDOWS_NATIVE_BINARIES,
  "manifest.json",
  "LICENSE",
  "NOTICE",
  "source-provenance.json",
])
  await writeFile(join(destination, name), await readFile(join(staging, name)), { flag: "wx" });
const installed = inspectWindowsNativeArtifact(destination, undefined, arch);
installed.close();
process.stdout.write(
  `Windows native sidecars staged at ${destination}; native execution remains unverified.\n`,
);
