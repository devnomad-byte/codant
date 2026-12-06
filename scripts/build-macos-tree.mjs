/** Optional Apple-authorized build. No helper, sandbox or target command is run. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MACOS_TREE_IDENTIFIER,
  MACOS_TREE_NAME,
  MACOS_TREE_APP,
  MACOS_TREE_BINARY,
  MACOS_TREE_PROFILE,
  MACOS_TREE_INFO,
  MACOS_TREE_RESOURCES,
  MACOS_TREE_ENTITLEMENT,
  MACOS_TREE_SOURCE_SHA256,
  inspectMacosTreeArtifact,
  inspectMacosTreeProfile,
  macosTreeTarget,
} from "../packages/core/dist/sandbox/macos-tree-artifact.js";
import { MACOS_TREE_SOURCES } from "../packages/core/dist/sandbox/macos-tree-source.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";
import { stageMacosTree } from "./package-macos-tree.mjs";

const [option, identity, profileOption, profilePath, ...extra] = process.argv.slice(2);
if (
  process.platform !== "darwin" ||
  option !== "--identity" ||
  !identity ||
  identity.startsWith("-") ||
  identity.length > 256 ||
  /[\0\r\n]/u.test(identity) ||
  profileOption !== "--profile" ||
  !profilePath ||
  /[\0\r\n]/u.test(profilePath) ||
  extra.length !== 0
)
  throw new Error(
    "Use on the target Mac: node scripts/build-macos-tree.mjs --identity <Apple-authorized signing identity> --profile <provisionprofile>; ad-hoc signing is not supported",
  );
const target = macosTreeTarget();
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const source = join(root, "packages/core/native/macos-tree");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const checkSources = async () => {
  for (const [name, expected] of MACOS_TREE_SOURCES)
    if (hash(await readPackagingFile(join(source, name), 1024 * 1024)) !== expected)
      throw new Error("macOS tree source changed; review source pins: " + name);
};
await checkSources();
const environment = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "C",
  LC_ALL: "C",
  ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}),
};
const command = (tool, args, phase) => {
  const result = spawnSync(tool, args, {
    cwd: source,
    shell: false,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
    env: environment,
  });
  if (result.error || result.signal !== null || result.status !== 0)
    throw new Error("macOS tree " + phase + " failed; build files retained", {
      cause: result.error,
    });
  return result.stdout.trim();
};
const sdkVersion = command(
  "/usr/bin/xcrun",
  ["--sdk", "macosx", "--show-sdk-version"],
  "SDK version",
);
if (!/^\d+(?:\.\d+){0,2}$/u.test(sdkVersion) || Number(sdkVersion.split(".")[0]) < 27)
  throw new Error("macOS tree needs SDK 27 or newer; no helper was built");
const sdk = command("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"], "SDK path");
if (!isAbsolute(sdk) || !(await lstat(await realpath(sdk))).isDirectory())
  throw new Error("macOS tree SDK path is invalid");
const outputRoot = join(root, "dist");
await mkdir(outputRoot, { recursive: true });
if ((await lstat(outputRoot)).isSymbolicLink() || (await realpath(outputRoot)) !== outputRoot)
  throw new Error("macOS tree output root is redirected");
const output = await mkdtemp(join(outputRoot, "codant-macos-tree-"));
const sidecar = join(output, "sidecar");
const bundle = join(sidecar, MACOS_TREE_APP);
await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true, mode: 0o700 });
await writeFile(
  join(sidecar, MACOS_TREE_INFO),
  await readPackagingFile(join(source, "Info.plist"), 32768),
  { flag: "wx", mode: 0o600 },
);
await writeFile(
  join(sidecar, MACOS_TREE_PROFILE),
  await readPackagingFile(profilePath, 256 * 1024),
  { flag: "wx", mode: 0o600 },
);
const profile = inspectMacosTreeProfile(join(sidecar, MACOS_TREE_PROFILE));
// The profile is public authorization metadata, never a signing key. Do not log it.
const entitlementFile = join(output, "signing-entitlements.plist");
await writeFile(
  entitlementFile,
  `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>${MACOS_TREE_ENTITLEMENT}</key><true/>
<key>com.apple.application-identifier</key><string>${profile.applicationIdentifier}</string>
<key>com.apple.developer.team-identifier</key><string>${profile.teamIdentifier}</string>
</dict></plist>\n`,
  { flag: "wx", mode: 0o600 },
);
const compiled = join(sidecar, MACOS_TREE_BINARY);
command(
  "/usr/bin/xcrun",
  [
    "--sdk",
    "macosx",
    "clang",
    "-std=c17",
    "-fblocks",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror=implicit-function-declaration",
    "-arch",
    process.arch === "arm64" ? "arm64" : "x86_64",
    "-mmacosx-version-min=27.0",
    "-isysroot",
    sdk,
    join(source, "main.c"),
    join(source, "tree.c"),
    "-lbsm",
    "-o",
    compiled,
  ],
  "C/Blocks compilation",
);
await chmod(compiled, 0o700);
await checkSources();
command(
  "/usr/bin/codesign",
  [
    "--force",
    "--sign",
    identity,
    "--identifier",
    MACOS_TREE_IDENTIFIER,
    "--options",
    "runtime",
    "--timestamp",
    "--entitlements",
    entitlementFile,
    bundle,
  ],
  "Apple signing",
);
await chmod(join(bundle, "Contents", "_CodeSignature"), 0o700);
await chmod(join(sidecar, MACOS_TREE_RESOURCES), 0o600);
await checkSources();
const binary = await readPackagingFile(compiled, 32 * 1024 * 1024);
await writeFile(
  join(sidecar, "manifest.json"),
  JSON.stringify({
    schemaVersion: 1,
    name: MACOS_TREE_NAME,
    version: "1.0.0",
    minimumMacos: 27,
    signingIdentifier: MACOS_TREE_IDENTIFIER,
    platform: "darwin",
    arch: process.arch,
    target,
    sourceSha256: MACOS_TREE_SOURCE_SHA256,
    sha256: hash(binary),
    profileSha256: hash(await readPackagingFile(join(sidecar, MACOS_TREE_PROFILE), 256 * 1024)),
    resourcesSha256: hash(await readPackagingFile(join(sidecar, MACOS_TREE_RESOURCES), 256 * 1024)),
    bytes: binary.length,
  }) + "\n",
  { flag: "wx", mode: 0o600 },
);
for (const name of ["LICENSE", "NOTICE", "source-provenance.json", "entitlements.plist"])
  await writeFile(join(sidecar, name), await readPackagingFile(join(source, name), 32768), {
    flag: "wx",
    mode: 0o600,
  });
const artifact = inspectMacosTreeArtifact(sidecar);
artifact.close();
const prepared = join(output, "node-sidecar");
await stageMacosTree(sidecar, prepared);
const nativeRoot = join(root, "packages/core/dist/native");
await mkdir(nativeRoot, { recursive: true });
const nativeInfo = await lstat(nativeRoot);
const resolvedNative = await realpath(nativeRoot);
if (
  !nativeInfo.isDirectory() ||
  nativeInfo.isSymbolicLink() ||
  relative(root, resolvedNative) !== join("packages", "core", "dist", "native") ||
  dirname(await realpath(output)) !== outputRoot
)
  throw new Error("macOS tree installation escaped the intended build directories");
const destination = join(resolvedNative, `macos-tree-darwin-${process.arch}`);
const backup = join(output, "previous-node-sidecar");
let previous = false;
try {
  const current = await lstat(destination);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    dirname(await realpath(destination)) !== resolvedNative
  )
    throw new Error("macOS tree previous installation is not an original directory");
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
        "Original macOS tree output retained: " + backup,
      );
    }
  }
  throw cause;
}
process.stdout.write(
  JSON.stringify({
    output,
    target,
    sdkVersion,
    bytes: binary.length,
    sha256: hash(binary),
    signature: "verified",
    runtimeAuthorization: "not-executed",
  }) + "\n",
);
