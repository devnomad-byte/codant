/** Build the pinned Windows host. Never execute the host, guest, Git or source recipes. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectWindowsGitArtifact,
  windowsGitTarget,
  WINDOWS_GIT_NAME,
} from "../packages/core/dist/sandbox/windows-git-artifact.js";
import {
  requireWindowsGitSourcePin,
  WINDOWS_GIT_ARCHIVES,
  WINDOWS_GIT_WASM_BYTES,
  WINDOWS_GIT_WASM_SHA256,
} from "../packages/core/dist/sandbox/windows-git-source.js";
import { assertWindowsInstallationIntegrity } from "../packages/core/dist/runtime-privacy-win32.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { stageWindowsGit } from "./package-windows-git.mjs";
import {
  assertWindowsGitSourceSnapshot,
  captureWindowsGitSources,
  windowsGitSourcePath,
} from "./windows-git-source-inventory.mjs";

if (
  process.platform !== "win32" ||
  process.argv.length > 3 ||
  (process.argv[2] && process.argv[2] !== process.arch)
)
  throw new Error("Build Windows Git on its target host: build-windows-git.mjs [host arch]");
const target = windowsGitTarget(),
  sourcePin = requireWindowsGitSourcePin();
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const crate = join(root, "packages/core/native/windows-git-wasi");
const inputs = resolve(process.env.CODANT_WINDOWS_GIT_INPUTS ?? join(crate, "inputs"));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const archives = new Map(WINDOWS_GIT_ARCHIVES);
const firstSnapshot = await captureWindowsGitSources(crate);
assertWindowsGitSourceSnapshot(firstSnapshot, sourcePin);
const { sources } = firstSnapshot;
const guestSources = JSON.parse(
  utf8(await readPackagingFile(join(crate, "guest/sources.json"), 65536)),
);
if (
  guestSources.sources?.length !== archives.size ||
  guestSources.sources.some((source) => archives.get(source.archive) !== source.sha256) ||
  new Set(guestSources.sources.map((source) => source.archive)).size !== archives.size
)
  throw new Error("Windows Git original source archive inventory changed");
async function readInput(name, maximum) {
  try {
    return await readPackagingFile(join(inputs, name), maximum);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    const release = JSON.parse(
      await readFile(new URL("./windows-git-release-inputs.json", import.meta.url), "utf8"),
    );
    throw new Error(
      "Windows Git build input is missing: " +
        name +
        ". Copy the four pinned inputs from the installed Windows x64 MSI into one directory and set CODANT_WINDOWS_GIT_INPUTS to it.\n" +
        "Installed Windows Git inputs: " +
        release.installedInputDirectory +
        "\nSee scripts/windows-git-release-inputs.json for the file paths, checksums, and upstream archives.\n" +
        release.downloadUrl +
        "\nMSI SHA-256: " +
        release.sha256,
      { cause: error },
    );
  }
}
const wasm = await readInput("git.wasm", WINDOWS_GIT_WASM_BYTES);
if (wasm.length !== WINDOWS_GIT_WASM_BYTES || digest(wasm) !== WINDOWS_GIT_WASM_SHA256)
  throw new Error("Windows Git WASM input differs from the qualified fixed module");
for (const [name, sha] of archives)
  if (digest(await readInput(name, 64 * 1024 * 1024)) !== sha)
    throw new Error("Windows Git original source archive checksum changed: " + name);

await mkdir(join(root, "dist"), { recursive: true });
let output;
if (process.env.CODANT_WINDOWS_GIT_RESUME) {
  const requested = resolve(process.env.CODANT_WINDOWS_GIT_RESUME);
  output = await realpath(requested);
  const facts = await lstat(requested);
  if (
    !facts.isDirectory() ||
    facts.isSymbolicLink() ||
    output !== requested ||
    dirname(output) !== join(root, "dist") ||
    !/^codant-windows-git-[A-Za-z0-9_-]+$/.test(basename(output))
  )
    throw new Error("Windows Git resumed build is outside its original private output root");
  try {
    await lstat(join(output, "sidecar"));
    throw new Error("Windows Git package already exists; retain it and use a new build directory");
  } catch (cause) {
    if (cause?.code !== "ENOENT") throw cause;
  }
} else output = await mkdtemp(join(root, "dist/codant-windows-git-"));
// A writable build source/output is not repaired by silently changing host ACLs.
for (const directory of [crate, output]) {
  let path = directory;
  for (;;) {
    assertWindowsInstallationIntegrity(path, true, path !== directory);
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
}
const env = {
  ...process.env,
  RUSTUP_AUTO_INSTALL: "0",
  CODANT_WINDOWS_GIT_WASM: join(inputs, "git.wasm"),
  CARGO_ENCODED_RUSTFLAGS: "-C\u001ftarget-feature=+crt-static",
};
function cargo(args) {
  const result = spawnSync(
    "cargo",
    ["+1.95.0", ...args, "--manifest-path", join(crate, "Cargo.toml"), "--locked", "--offline"],
    {
      cwd: crate,
      shell: false,
      windowsHide: true,
      timeout: 600000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
      env,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Windows Git build failed; original output retained: " + output, {
      cause: result.error ?? result.stderr,
    });
  return result.stdout;
}
const metadata = JSON.parse(
  cargo(["metadata", "--format-version", "1", "--filter-platform", target]),
);
const inventory = [],
  notices = [];
const supplements = JSON.parse(
  utf8(await readPackagingFile(join(crate, "licenses/sources.json"), 256 * 1024)),
);
const licensePins = JSON.parse(
  utf8(await readPackagingFile(join(crate, "licenses/host-inventory.json"), 256 * 1024)),
);
const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
const reachable = new Set(),
  pending = [metadata.resolve.root];
while (pending.length) {
  const id = pending.pop();
  if (reachable.has(id)) continue;
  const node = nodes.get(id);
  if (!node) throw new Error("Windows Git dependency graph is incomplete");
  reachable.add(id);
  pending.push(...node.dependencies);
}
// Same explicit compatible license family as the existing native packaging. Full texts ship.
const reviewed = new Set([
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
  "MIT OR Apache-2.0 OR LGPL-2.1-or-later",
  "(MIT OR Apache-2.0) AND Unicode-3.0",
  "Unicode-3.0",
  "(Apache-2.0 OR MIT) AND BSD-3-Clause",
  "Apache-2.0 / MIT",
]);
for (const pkg of metadata.packages.filter(
  (pkg) => reachable.has(pkg.id) && pkg.name !== "codant-windows-git-wasi",
)) {
  if (!reviewed.has(pkg.license))
    throw new Error("Review dependency license: " + pkg.name + " " + pkg.license);
  const licensePin = licensePins.find(
    (item) => item.package === pkg.name && item.version === pkg.version,
  );
  if (!licensePin || licensePin.license !== pkg.license)
    throw new Error("Dependency license inventory changed: " + pkg.name);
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
  const texts = [];
  if (JSON.stringify(names) !== JSON.stringify(licensePin.files.map((entry) => entry.file)))
    throw new Error("Dependency license file inventory changed: " + pkg.name);
  for (const name of names) {
    const bytes = await readPackagingFile(join(directory, name), 1024 * 1024);
    if (digest(bytes) !== licensePin.files.find((entry) => entry.file === name).sha256)
      throw new Error("Dependency license text changed: " + pkg.name);
    texts.push(`\n--- ${pkg.name} ${pkg.version} / ${name} ---\n` + utf8(bytes));
  }
  if (!names.length) {
    const extra = supplements.filter(
      (item) => item.package === pkg.name && item.version === pkg.version,
    );
    if (!extra.length) throw new Error("Dependency license text missing: " + pkg.name);
    for (const item of extra) {
      if (
        !/^[a-zA-Z0-9_+.-]+$/.test(item.file) ||
        item.file === "." ||
        item.file === ".." ||
        typeof item.source !== "string"
      )
        throw new Error("Invalid bundled license provenance");
      const bytes = await readPackagingFile(join(crate, "licenses", item.file), 1024 * 1024);
      if (digest(bytes) !== item.sha256) throw new Error("Bundled license checksum changed");
      texts.push(`\n--- ${pkg.name} ${pkg.version} / ${item.source} ---\n` + utf8(bytes));
    }
  }
  if (pkg.license.includes("LLVM-exception") && !texts.some((text) => /LLVM Exception/i.test(text)))
    throw new Error("LLVM exception text missing: " + pkg.name);
  notices.push(...texts);
}
for (const name of (await readdir(join(crate, "guest/licenses"))).sort())
  notices.push(
    `\n--- Git guest / ${name} ---\n` +
      utf8(await readPackagingFile(join(crate, "guest/licenses", name), 1024 * 1024)),
  );
for (const item of supplements.filter((item) => item.kind === "guest-runtime")) {
  const bytes = await readPackagingFile(join(crate, "licenses", item.file), 1024 * 1024);
  if (digest(bytes) !== item.sha256) throw new Error("Guest runtime license checksum changed");
  notices.push(`\n--- Git guest runtime / ${item.package} / ${item.source} ---\n` + utf8(bytes));
}
const noticeBytes = Buffer.from(notices.join(""), "utf8");
if (noticeBytes.length > 8 * 1024 * 1024)
  throw new Error("Windows Git license inventory exceeds budget");
cargo([
  "build",
  "--bin",
  "codant-windows-git-wasi",
  "--release",
  "--target",
  target,
  "--target-dir",
  join(output, "cargo-target"),
]);
const finalSnapshot = await captureWindowsGitSources(crate);
assertWindowsGitSourceSnapshot(finalSnapshot, sourcePin);
if (JSON.stringify(sources) !== JSON.stringify(finalSnapshot.sources))
  throw new Error("Windows Git source changed during build; original output retained: " + output);
const binary = await readPackagingFile(
  join(output, "cargo-target", target, "release", WINDOWS_GIT_NAME),
  128 * 1024 * 1024,
);
const sidecar = join(output, "sidecar"),
  files = [];
await mkdir(sidecar, { mode: 0o700 });
async function put(name, bytes) {
  await mkdir(dirname(join(sidecar, name)), { recursive: true, mode: 0o700 });
  await writeFile(join(sidecar, name), bytes, { flag: "wx", mode: 0o600 });
  files.push({ path: name, bytes: bytes.length, sha256: digest(bytes) });
}
await put(WINDOWS_GIT_NAME, binary);
await put("git.wasm", wasm);
await put("source-files.json", Buffer.from(JSON.stringify(sources) + "\n"));
await put("dependency-licenses.json", Buffer.from(JSON.stringify(inventory, null, 2) + "\n"));
await put("THIRD_PARTY_LICENSES.txt", noticeBytes);
for (const [name, sha] of sources) {
  const bytes = await readPackagingFile(windowsGitSourcePath(crate, name), 16 * 1024 * 1024);
  if (digest(bytes) !== sha) throw new Error("Windows Git source changed while packaging: " + name);
  // Ship the actual host/vendored patches and guest recipes as well as original Git sources.
  await put("sources/port/" + name, bytes);
  const metadataName = name.startsWith("windows-git-wasi/")
    ? name.slice("windows-git-wasi/".length)
    : "";
  if (["LICENSE", "NOTICE", "source-provenance.json"].includes(metadataName))
    await put(metadataName, bytes);
}
for (const [name, sha] of archives) {
  const bytes = await readPackagingFile(join(inputs, name), 64 * 1024 * 1024);
  if (digest(bytes) !== sha) throw new Error("Windows Git source archive changed during build");
  await put("sources/archives/" + name, bytes);
}
await writeFile(
  join(sidecar, "manifest.json"),
  JSON.stringify({
    schemaVersion: 1,
    name: WINDOWS_GIT_NAME,
    version: "1.0.0",
    platform: "win32",
    arch: process.arch,
    target,
    sourceSha256: sourcePin,
    files,
  }) + "\n",
  { flag: "wx", mode: 0o600 },
);
const built = inspectWindowsGitArtifact(sidecar);
built.close();
const prepared = join(output, "node-sidecar");
await stageWindowsGit(sidecar, prepared);
const nativeRoot = join(root, "packages/core/dist/native");
await mkdir(nativeRoot, { recursive: true });
const info = await lstat(nativeRoot),
  resolvedNative = await realpath(nativeRoot),
  resolvedOutput = await realpath(output);
if (
  !info.isDirectory() ||
  info.isSymbolicLink() ||
  relative(root, resolvedNative) !== join("packages", "core", "dist", "native") ||
  dirname(resolvedOutput) !== join(root, "dist")
)
  throw new Error("Windows Git install escaped the original build directories");
const destination = join(resolvedNative, `windows-git-win32-${process.arch}`);
const backup = join(resolvedOutput, "previous-node-sidecar");
let previous = false;
try {
  const current = await lstat(destination);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    dirname(await realpath(destination)) !== resolvedNative
  )
    throw new Error("Windows Git existing installation is not original");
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
        "Windows Git original output retained: " + backup,
      );
    }
  }
  throw cause;
}
process.stdout.write(
  JSON.stringify({
    output,
    target,
    sha256: digest(binary),
    bytes: binary.length,
    wasmSha256: WINDOWS_GIT_WASM_SHA256,
    dependencies: inventory.length,
  }) + "\n",
);
