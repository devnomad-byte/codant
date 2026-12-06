/** Build the write-only host helper. No clipboard access, native probe or cleanup. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clipboardTarget,
  inspectClipboardArtifact,
} from "../packages/core/dist/clipboard-artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { stageClipboard } from "./package-clipboard.mjs";

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== process.arch))
  throw new Error("Build the clipboard helper on its target host: build-clipboard.mjs [host arch]");
const target = clipboardTarget();
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const crate = join(root, "packages/core/native/clipboard");
const digest = (data) => createHash("sha256").update(data).digest("hex");
const sources = [];
for (const name of [
  "Cargo.toml",
  "Cargo.lock",
  "src/main.rs",
  "LICENSE",
  "NOTICE",
  "licenses/sources.json",
])
  sources.push([name, digest(await readPackagingFile(join(crate, name), 1024 * 1024))]);
await mkdir(join(root, "dist"), { recursive: true });
const output = await mkdtemp(join(root, "dist/codant-clipboard-"));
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
      timeout: args[0] === "build" ? 30 * 60 * 1000 : 300000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      env,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Clipboard build failed; retained output: " + output, {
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
// Exact expressions in the reviewed lock; retain all supplied texts, including Unicode terms.
// BSL-1.0 is the Boost license (clipboard-win/error-code), listed by ASF as Category A.
const reviewedLicenses = new Set([
  "MIT",
  "Apache-2.0",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
  "MIT/Apache-2.0",
  "BSL-1.0",
  "Zlib",
  "Zlib OR Apache-2.0 OR MIT",
  "Unlicense OR MIT",
  "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
  "(MIT OR Apache-2.0) AND Unicode-3.0",
]);
for (const pkg of metadata.packages.filter((pkg) => pkg.name !== "codant-clipboard")) {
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
  const names = (await readdir(directory)).filter((name) =>
    /^(LICEN[CS]E|COPYING|NOTICE)([._-].*)?$/i.test(name),
  );
  if (names.length === 0) {
    const entries = supplements.filter(
      (item) => item.package === pkg.name && item.version === pkg.version,
    );
    if (!entries.length) throw new Error("Dependency license text missing: " + pkg.name);
    for (const item of entries) {
      if (typeof item.file !== "string" || !/^[a-zA-Z0-9._-]+$/.test(item.file))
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
cargo(["build", "--release", "--target", target, "--target-dir", join(output, "cargo-target")]);
const name = process.platform === "win32" ? "codant-clipboard.exe" : "codant-clipboard";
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
inspectClipboardArtifact(sidecar);
// Prepare a complete replacement before touching the installed build artifact. Keep its old
// directory in this unique build output; repeated development builds must remain possible.
const prepared = join(output, "node-sidecar");
await stageClipboard(sidecar, prepared);
const nativeRoot = join(root, "packages/core/dist/native");
await mkdir(nativeRoot, { recursive: true });
const nativeInfo = await lstat(nativeRoot);
if (!nativeInfo.isDirectory() || nativeInfo.isSymbolicLink())
  throw new Error("Clipboard build destination is not an original directory");
const resolvedNative = await realpath(nativeRoot);
const resolvedOutput = await realpath(output);
if (
  relative(root, resolvedNative) !== join("packages", "core", "dist", "native") ||
  dirname(resolvedOutput) !== join(root, "dist")
)
  throw new Error("Clipboard installation paths escaped the intended build directories");
const destination = join(resolvedNative, `clipboard-${process.platform}-${process.arch}`);
const backup = join(resolvedOutput, "previous-node-sidecar");
let previous = false;
try {
  const current = await lstat(destination);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    dirname(await realpath(destination)) !== resolvedNative
  )
    throw new Error("Clipboard build destination must stay in the original native output tree");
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
        "Install failed; original clipboard output retained at " + backup,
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
