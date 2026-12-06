/** Build only. No screen/clipboard access, input injection, OS permission request or cleanup. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopTarget, inspectDesktopArtifact } from "../packages/core/dist/desktop/artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { stageDesktop } from "./package-desktop.mjs";

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== process.arch))
  throw new Error("Build the desktop helper on its target host: build-desktop.mjs [host arch]");
const target = desktopTarget();
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const crate = join(root, "packages/core/native/desktop");
const digest = (data) => createHash("sha256").update(data).digest("hex");
async function captureSources() {
  const names = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "LICENSE", "NOTICE"];
  async function collect(directory) {
    const info = await lstat(join(crate, directory));
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Desktop source directory must be original: " + directory);
    for (const entry of await readdir(join(crate, directory), { withFileTypes: true })) {
      const name = directory + "/" + entry.name;
      if (entry.isSymbolicLink()) throw new Error("Desktop source link rejected: " + name);
      if (entry.isDirectory()) await collect(name);
      else if (entry.isFile()) names.push(name);
      else throw new Error("Desktop source must be regular: " + name);
      if (names.length > 512) throw new Error("Desktop source inventory exceeds build budget");
    }
  }
  await collect("src");
  await collect("licenses");
  const sources = [];
  for (const name of names.sort())
    sources.push([name, digest(await readPackagingFile(join(crate, name), 1024 * 1024))]);
  return sources;
}
const sources = await captureSources();
await mkdir(join(root, "dist"), { recursive: true });
const output = await mkdtemp(join(root, "dist/codant-desktop-"));
const env = { ...process.env, RUSTUP_AUTO_INSTALL: "0" };
if (process.platform === "win32")
  env.CARGO_ENCODED_RUSTFLAGS = "-C\u001ftarget-feature=+crt-static";
function cargo(args) {
  const result = spawnSync(
    "cargo",
    ["+1.95.0", ...args, "--manifest-path", join(crate, "Cargo.toml"), "--locked"],
    {
      cwd: crate,
      shell: false,
      windowsHide: true,
      // GTK and PipeWire cold builds can exceed 30 minutes on unaccelerated hosts.
      timeout: args[0] === "build" ? 120 * 60 * 1000 : 300000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      env,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Desktop build failed; retained output: " + output, {
      cause: result.error ?? result.stderr,
    });
  return result.stdout;
}
const metadata = JSON.parse(cargo(["metadata", "--format-version", "1"]));
const inventory = [],
  notices = [];
const supplements = JSON.parse(
  (await readPackagingFile(join(crate, "licenses/sources.json"), 64 * 1024)).toString("utf8"),
);
// Explicit compatible expressions; an unreviewed dependency cannot silently enter the package.
// Preserve all supplied texts, including Unicode terms. The final locked inventory is emitted.
const reviewedLicenses = new Set([
  "MIT",
  "Apache-2.0",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
  "MIT/Apache-2.0",
  "Apache-2.0/MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-2-Clause OR Apache-2.0 OR MIT",
  "Zlib",
  "Zlib OR Apache-2.0 OR MIT",
  "MIT OR Zlib OR Apache-2.0",
  "0BSD OR MIT OR Apache-2.0",
  "Unlicense OR MIT",
  "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
  "Apache-2.0 WITH LLVM-exception",
  // r-efi offers MIT/Apache alternatives; this package does not select the LGPL option.
  "MIT OR Apache-2.0 OR LGPL-2.1-or-later",
  "(MIT OR Apache-2.0) AND Unicode-3.0",
  "Unicode-3.0",
]);
for (const pkg of metadata.packages.filter((pkg) => pkg.name !== "codant-desktop")) {
  // All target dependencies ship notices, even when only one target is compiled here.
  if (!reviewedLicenses.has(pkg.license))
    throw new Error("Review dependency license before packaging: " + pkg.name + " " + pkg.license);
  inventory.push({
    name: pkg.name,
    version: pkg.version,
    license: pkg.license,
    source: pkg.source,
  });
  const directory = dirname(pkg.manifest_path);
  const names = (await readdir(directory))
    .filter((name) => /^(LICEN[CS]E|COPYING|NOTICE)([._-].*)?$/i.test(name))
    .sort();
  if (names.length === 0) {
    const entries = supplements.filter(
      (item) => item.package === pkg.name && item.version === pkg.version,
    );
    if (!entries.length) throw new Error("Dependency license text missing: " + pkg.name);
    for (const item of entries) {
      if (typeof item.file !== "string" || !/^[a-zA-Z0-9._+-]+$/.test(item.file))
        throw new Error("Invalid bundled license path");
      const bytes = await readPackagingFile(join(crate, "licenses", item.file), 1024 * 1024);
      if (digest(bytes) !== item.sha256) throw new Error("Bundled license checksum changed");
      notices.push(
        `\n--- ${pkg.name} ${pkg.version} / ${item.source} ---\n` + bytes.toString("utf8"),
      );
    }
  }
  for (const name of names)
    notices.push(
      `\n--- ${pkg.name} ${pkg.version} / ${name} ---\n` +
        (await readPackagingFile(join(directory, name), 1024 * 1024)).toString("utf8"),
    );
}
cargo([
  "build",
  "--bin",
  "codant-desktop",
  "--release",
  "--target",
  target,
  "--target-dir",
  join(output, "cargo-target"),
]);
if (JSON.stringify(sources) !== JSON.stringify(await captureSources()))
  throw new Error("Desktop source changed during build; original output retained: " + output);
const name = process.platform === "win32" ? "codant-desktop.exe" : "codant-desktop";
const binary = await readPackagingFile(
  join(output, "cargo-target", target, "release", name),
  32 * 1024 * 1024,
);
const sidecar = join(output, "sidecar");
await mkdir(sidecar, { mode: 0o700 });
await writeFile(join(sidecar, name), binary, { flag: "wx", mode: 0o700 });
await writeFile(
  join(sidecar, "manifest.json"),
  JSON.stringify({
    schemaVersion: 1,
    version: "1.0.0",
    platform: process.platform,
    arch: process.arch,
    target,
    name,
    sourceSha256: digest(JSON.stringify(sources)),
    sha256: digest(binary),
    bytes: binary.length,
  }) + "\n",
  { flag: "wx" },
);
for (const file of ["LICENSE", "NOTICE"])
  await writeFile(join(sidecar, file), await readPackagingFile(join(crate, file), 1024 * 1024), {
    flag: "wx",
  });
await writeFile(
  join(sidecar, "dependency-licenses.json"),
  JSON.stringify(inventory, null, 2) + "\n",
  { flag: "wx" },
);
await writeFile(join(sidecar, "THIRD_PARTY_LICENSES.txt"), notices.join(""), { flag: "wx" });
await writeFile(join(sidecar, "source-files.json"), JSON.stringify(sources) + "\n", { flag: "wx" });
inspectDesktopArtifact(sidecar);
// Prepare a complete replacement before touching the installed build artifact. Keep its old
// directory in this unique build output; repeated development builds must remain possible.
const prepared = join(output, "node-sidecar");
await stageDesktop(sidecar, prepared);
const nativeRoot = join(root, "packages/core/dist/native");
await mkdir(nativeRoot, { recursive: true });
const nativeInfo = await lstat(nativeRoot);
if (!nativeInfo.isDirectory() || nativeInfo.isSymbolicLink())
  throw new Error("Desktop build destination is not an original directory");
const resolvedNative = await realpath(nativeRoot);
const resolvedOutput = await realpath(output);
if (
  relative(root, resolvedNative) !== join("packages", "core", "dist", "native") ||
  dirname(resolvedOutput) !== join(root, "dist")
)
  throw new Error("Desktop installation paths escaped the intended build directories");
const destination = join(resolvedNative, `desktop-${process.platform}-${process.arch}`);
const backup = join(resolvedOutput, "previous-node-sidecar");
let previous = false;
try {
  const current = await lstat(destination);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    dirname(await realpath(destination)) !== resolvedNative
  )
    throw new Error("Desktop build destination must stay in the original native output tree");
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
        "Install failed; original desktop output retained at " + backup,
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
    dependencies: inventory.length,
  }) + "\n",
);
