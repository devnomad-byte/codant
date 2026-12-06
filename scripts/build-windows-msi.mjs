/** WiX authors the installer transaction. No custom action runs code or mutates sandbox state. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
  inspectBunReleaseReference,
  BUN_REFERENCE_DIRECTORY,
  BUN_REFERENCE_FILES,
} from "./bun-release-reference.mjs";
import { inspectWindowsCargoReference, windowsCargoReference } from "./windows-cargo-reference.mjs";
import {
  assertWindowsCheckerInventory,
  assertWindowsCheckerPackages,
  readWindowsCheckerManifest,
  readWindowsCheckerSourceInventory,
} from "./windows-checker-inventory.mjs";
import {
  assertWindowsArm64StagedInventory,
  assertWindowsPeArchitecture,
  windowsMsiTarget,
} from "./windows-release-target.mjs";
import { windowsPackageIdentity } from "./windows-package-identity.mjs";

const [bundle, tools, destination, requestedArch] = process.argv.slice(2);
if (
  ![5, 6].includes(process.argv.length) ||
  ![bundle, tools, destination].every((value) => value && isAbsolute(value))
)
  throw new Error(
    "Usage: node scripts/build-windows-msi.mjs ABSOLUTE_BUNDLE ABSOLUTE_WIX_TOOLS EXISTING_OUTPUT_DIRECTORY [x64|arm64]",
  );
const target = windowsMsiTarget(requestedArch ?? "x64");
for (const root of [bundle, tools, destination]) {
  const stat = await lstat(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await realpath(root)).toLowerCase() !== resolve(root).toLowerCase()
  )
    throw new Error("MSI build roots must be canonical directories");
}
const relativeDestination = relative(bundle, destination);
if (
  relativeDestination === "" ||
  (relativeDestination !== ".." &&
    !relativeDestination.startsWith(".." + sep) &&
    !isAbsolute(relativeDestination))
)
  throw new Error("MSI output directory must be outside the input bundle");
const repository = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const bunReference = await inspectBunReleaseReference({
  bundle,
  repository,
  executable: "codant.exe",
  platform: "win32",
  arch: target.arch,
});
const checker = await readWindowsCheckerManifest(
  bundle,
  bunReference.checkerManifestSHA256,
  target.arch,
);
assertWindowsCheckerInventory(checker, await readWindowsCheckerSourceInventory(bundle), false);
const releaseVersion = JSON.parse(
  await readFile(join(repository, "packages/cli/package.json"), "utf8"),
).version;
if (!/^\d+\.\d+\.\d+$/u.test(releaseVersion))
  throw new Error("MSI requires a numeric three-part CLI version");
const output = await mkdtemp(join(destination, "msi-"));
const generated = join(output, "generated");
const shortSources = join(generated, "sources");
// WiX and Windows Installer can still encounter MAX_PATH even when Node can read the file.
const sourceLimit = 240;
if (
  [join(output, "Package.wxs"), join(output, target.name), join(output, "temp")].some(
    (path) => path.length >= sourceLimit,
  )
)
  throw new Error("MSI output path is too long; choose a shorter output directory: " + output);
await mkdir(generated);
const rows = [];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const id = (prefix, name) => prefix + hash(name).slice(0, 30);
const xml = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const sameFile = (left, right) =>
  left.isFile() &&
  right.isFile() &&
  ["dev", "ino", "mode", "nlink", "uid", "gid", "size", "mtimeNs", "ctimeNs"].every(
    (key) => left[key] === right[key],
  );
const cargoReference = await inspectWindowsCargoReference({
  repository,
  bundle,
  arch: target.arch,
});

/** Copy a long source through its original handle and verify its identity and copied bytes. */
async function stageLongSource(row) {
  const target = join(shortSources, id("S", row.name) + extname(row.name));
  if (target.length >= sourceLimit)
    throw new Error("MSI staged source path is too long; choose a shorter output directory");
  const original = await open(row.source, "r");
  let copied;
  let failure;
  try {
    const before = await original.stat({ bigint: true });
    const pathBefore = await lstat(row.source, { bigint: true });
    if (
      pathBefore.isSymbolicLink() ||
      row.identity === undefined ||
      !sameFile(before, row.identity) ||
      !sameFile(before, pathBefore) ||
      before.size !== BigInt(row.bytes)
    )
      throw new Error("MSI source identity changed before staging: " + row.name);
    copied = await open(target, "wx+", 0o600);
    const originalHash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let count = 0;
    while (true) {
      const { bytesRead } = await original.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      count += bytesRead;
      if (count > row.bytes) throw new Error("MSI source grew during staging: " + row.name);
      originalHash.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await copied.write(buffer, offset, bytesRead - offset, null);
        if (bytesWritten === 0) throw new Error("MSI staged source write did not progress");
        offset += bytesWritten;
      }
    }
    const after = await original.stat({ bigint: true });
    const pathAfter = await lstat(row.source, { bigint: true });
    const staged = await copied.stat({ bigint: true });
    if (
      count !== row.bytes ||
      pathAfter.isSymbolicLink() ||
      !sameFile(before, after) ||
      !sameFile(before, pathAfter) ||
      staged.size !== before.size
    )
      throw new Error("MSI source changed during staging: " + row.name);
    await copied.utimes(before.atime, before.mtime);
    const stagedIdentity = await copied.stat({ bigint: true });
    const stagedPath = await lstat(target, { bigint: true });
    if (
      stagedPath.isSymbolicLink() ||
      stagedIdentity.nlink !== 1n ||
      !sameFile(stagedIdentity, stagedPath)
    )
      throw new Error("MSI staged source identity changed: " + row.name);
    const copiedHash = createHash("sha256");
    let position = 0;
    while (position < count) {
      const { bytesRead } = await copied.read(
        buffer,
        0,
        Math.min(buffer.length, count - position),
        position,
      );
      if (bytesRead === 0) throw new Error("MSI staged source is incomplete: " + row.name);
      copiedHash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const stagedSHA256 = originalHash.digest("hex");
    if (stagedSHA256 !== copiedHash.digest("hex"))
      throw new Error("MSI staged source digest mismatch: " + row.name);
    const stagedAfter = await copied.stat({ bigint: true });
    const stagedPathAfter = await lstat(target, { bigint: true });
    if (
      stagedPathAfter.isSymbolicLink() ||
      !sameFile(stagedIdentity, stagedAfter) ||
      !sameFile(stagedIdentity, stagedPathAfter)
    )
      throw new Error("MSI staged source identity changed: " + row.name);
    row.bindIdentity = stagedAfter;
    row.stagedSHA256 = stagedSHA256;
  } catch (error) {
    failure = error;
  }
  const closures = await Promise.allSettled([
    original.close(),
    ...(copied ? [copied.close()] : []),
  ]);
  const closeFailures = closures
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (closeFailures.length)
    throw new AggregateError(
      failure === undefined ? closeFailures : [failure, ...closeFailures],
      "MSI staging close failed",
    );
  if (failure !== undefined) throw failure;
  return target;
}
async function add(source, name, pin = false) {
  const stat = await lstat(source, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("MSI payload must not contain links: " + name);
  if (stat.isDirectory()) {
    for (const child of (await readdir(source)).sort())
      await add(join(source, child), name + "/" + child, pin);
  } else if (stat.isFile()) {
    if (name.startsWith("payload/checker-runtime/") && stat.nlink !== 1n)
      throw new Error("MSI checker input must not have hard links: " + name);
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("MSI payload file is too large: " + name);
    rows.push({
      source,
      name,
      bytes: Number(stat.size),
      ...(source.length >= sourceLimit || pin ? { identity: stat } : {}),
      ...(pin ? { pin: true } : {}),
    });
  } else throw new Error("MSI payload must contain only regular files");
}
if (target.arch === "arm64") {
  const { inspectWindowsNativeArtifact } =
    await import("../packages/core/dist/sandbox/windows-native-artifact.js");
  const { inspectWindowsGitArtifact } =
    await import("../packages/core/dist/sandbox/windows-git-artifact.js");
  const { inspectClipboardArtifact } = await import("../packages/core/dist/clipboard-artifact.js");
  const { inspectDesktopArtifact } = await import("../packages/core/dist/desktop/artifact.js");
  const native = join(bundle, "native");
  inspectWindowsNativeArtifact(
    join(native, target.nativeDirectory),
    undefined,
    target.arch,
  ).close();
  inspectWindowsGitArtifact(join(native, "windows-git-win32-arm64"), target.arch).close();
  inspectClipboardArtifact(join(native, "clipboard-win32-arm64"), "win32", target.arch);
  inspectDesktopArtifact(join(native, "desktop-win32-arm64"), "win32", target.arch);
}
for (const name of ["codant.exe", "native", "checker-runtime"])
  await add(
    join(bundle, name),
    "payload/" + name,
    name === "checker-runtime" || target.arch === "arm64",
  );
await add(join(bundle, "build-provenance.json"), "payload/build-provenance.json", true);
for (const name of ["msi-launcher.cjs", "start-codant.cjs"])
  await add(join(repository, "scripts/windows-distribution", name), name, true);
await add(join(repository, "scripts/windows-distribution/msi-codant.cmd"), "bin/codant.cmd", true);
const readme = join(repository, "scripts/windows-distribution/README-MSI.txt");
if (target.arch === "arm64") {
  let content = await readFile(readme, "utf8");
  for (const [before, after] of [
    ["Codant-Windows-x64.msi", target.name],
    ["%USERPROFILE%\\.codant-programs\\app", "%USERPROFILE%\\.codant-programs\\app-arm64"],
    ["命令入口在 app\\bin", "命令入口在 app-arm64\\bin"],
    [
      "Windows 10 x64（1809 或更新版本）和 Windows 11 x64",
      "Windows 10 ARM64（1809 或更新版本）和 Windows 11 ARM64",
    ],
  ]) {
    if (content.split(before).length !== 2)
      throw new Error("MSI installation guide changed: " + before);
    content = content.replace(before, after);
  }
  content +=
    "\r\n从 x64 安装升级前，请等待任务完成，并在原终端运行 codant stop。\r\n" +
    "安装后重开 CMD；如命令仍指向其他版本，可运行 where codant 检查 PATH。\r\n";
  // Keep the guide next to the MSI as well as inside it, so upgrade advice is
  // available before the user starts the installer.
  const generatedReadme = join(output, "README-ARM64.txt");
  await writeFile(generatedReadme, content, { flag: "wx" });
  await add(generatedReadme, "README.txt", true);
} else await add(readme, "README.txt");
await add(join(repository, "LICENSE"), "LICENSE");
await add(join(repository, "THIRD_PARTY_NOTICES.md"), "THIRD_PARTY_NOTICES.md", true);
await add(join(bundle, "THIRD_PARTY_JS_NOTICES.txt"), "THIRD_PARTY_JS_NOTICES.txt", true);
for (const item of BUN_REFERENCE_FILES) {
  const name = BUN_REFERENCE_DIRECTORY + "/" + item.name;
  await add(join(repository, name), name, true);
}
for (const item of windowsCargoReference.files) {
  const name = windowsCargoReference.directory + "/" + item.name;
  await add(join(repository, name), name, true);
}
// Include executable/native/checker manifest and launchers, so each changed build prepares once.
const identityDigests = new Map();
const identity = await windowsPackageIdentity(target.nativeDirectory, async (name) => {
  const row = rows.find((item) => item.name === name);
  if (row === undefined) throw new Error("MSI is missing a package identity input: " + name);
  const digest = hash(await readFile(row.source));
  identityDigests.set(name, digest);
  return digest;
});
await writeFile(join(generated, "package-id.txt"), identity + "\n", { flag: "wx" });
await add(join(generated, "package-id.txt"), "package-id.txt");
const names = new Set();
for (const row of rows) {
  if (
    names.has(row.name.toLowerCase()) ||
    row.name.split("/").some((part) => !part || part === ".." || /[\\:\x00-\x1f<>"|?*]/u.test(part))
  )
    throw new Error("Duplicate or unsafe MSI destination");
  names.add(row.name.toLowerCase());
}
const checkerPrefix = "payload/checker-runtime/";
const checkerRows = rows.filter(
  (row) => row.name.startsWith(checkerPrefix) && row.name !== checkerPrefix + "manifest.json",
);
const checkerInventory = () =>
  checkerRows.map((row) => ({
    path: row.name.slice(checkerPrefix.length),
    type: "file",
    bytes: row.bytes,
    mode: Number((row.bindIdentity ?? row.identity)?.mode),
    sha256: row.stagedSHA256,
  }));
const checkerManifestRow = rows.find((row) => row.name === checkerPrefix + "manifest.json");
assert.ok(checkerManifestRow?.pin, "MSI checker manifest is missing or not pinned");
assertWindowsCheckerInventory(checker, checkerInventory(), false);
const longRows = rows.filter((row) => row.source.length >= sourceLimit || row.pin);
if (longRows.length) {
  await mkdir(shortSources, { mode: 0o700 });
  for (const row of longRows) row.bindSource = await stageLongSource(row);
}
assert.equal(checkerManifestRow.stagedSHA256, bunReference.checkerManifestSHA256);
assertWindowsCheckerInventory(checker, checkerInventory());
if (target.arch === "arm64") {
  assertWindowsArm64StagedInventory(rows);
  for (const row of rows.filter(
    (entry) => entry.name.startsWith("payload/") && /\.(?:exe|node)$/iu.test(entry.name),
  )) {
    assert.ok(row.bindSource, "ARM64 MSI binary is not staged: " + row.name);
    await assertWindowsPeArchitecture(row.bindSource, target.arch);
  }
}
const stagedCheckerPackage = async (path) => {
  const row = checkerRows.find((candidate) => candidate.name === checkerPrefix + path);
  assert.ok(row?.bindSource, "MSI checker metadata is not staged: " + path);
  return JSON.parse(await readFile(row.bindSource, "utf8"));
};
assertWindowsCheckerPackages(
  checker,
  await stagedCheckerPackage("package.json"),
  await stagedCheckerPackage("runtime/node_modules/npm/package.json"),
);
for (const name of ["msi-launcher.cjs", "start-codant.cjs"])
  assert.equal(rows.find((row) => row.name === name)?.stagedSHA256, identityDigests.get(name));
for (const [name, sha256] of [
  ["payload/build-provenance.json", bunReference.provenanceSHA256],
  ["payload/codant.exe", bunReference.codantSHA256],
  ["payload/checker-runtime/manifest.json", bunReference.checkerManifestSHA256],
  ...bunReference.reference.map((entry) => [entry.path, entry.sha256]),
  ...windowsCargoReference.files.map((entry) => [
    windowsCargoReference.directory + "/" + entry.name,
    entry.sha256,
  ]),
]) {
  const row = rows.find((item) => item.name === name);
  assert.ok(row, "MSI input is missing: " + name);
  if (row.bindSource)
    assert.equal(row.stagedSHA256, sha256, "MSI staged reference input differs: " + name);
  else
    assert.ok(
      name === "payload/codant.exe" || name === "payload/checker-runtime/manifest.json",
      "MSI reference input was not staged",
    );
}
const directories = new Map([["", { children: new Set(), files: [] }]]);
for (const row of rows) {
  const parts = row.name.split("/");
  parts.pop();
  let parent = "";
  for (const part of parts) {
    const name = parent ? parent + "/" + part : part;
    if (!directories.has(name)) directories.set(name, { children: new Set(), files: [] });
    directories.get(parent).children.add(name);
    parent = name;
  }
  directories.get(parent).files.push(row);
}
const componentIds = [];
function directoryXml(name) {
  const group = directories.get(name);
  const directoryId = name ? id("D", name) : "INSTALLFOLDER";
  const contents = group.files
    .map((row) => {
      const componentId = id("C", row.name);
      componentIds.push(componentId);
      // HKCU key paths make per-user repair correct. GUID derives from stable logical file name.
      const bits = hash(target.componentNamespace + row.name)
        .slice(0, 32)
        .split("");
      bits[12] = "5";
      bits[16] = "8";
      const guid = bits
        .join("")
        .replace(/^(........)(....)(....)(....)(............)$/u, "$1-$2-$3-$4-$5");
      const environment =
        row.name === "bin/codant.cmd"
          ? `<Environment Id="CodantUserPath" Name="PATH" Value="[${directoryId}]" Action="set" Part="${target.pathPart}" System="no" Permanent="no" />`
          : "";
      return `<Component Id="${componentId}" Guid="${guid}" Bitness="always64">
      <RegistryValue Root="HKCU" Key="${target.registryKey}" Name="${componentId}" Type="integer" Value="1" KeyPath="yes" />
      <File Id="${id("F", row.name)}" Source="${xml(row.bindSource ?? row.source)}" Name="${xml(row.name.split("/").at(-1))}" />${environment}
    </Component>`;
    })
    .join("\n");
  return `<Directory Id="${directoryId}" Name="${xml(name ? name.split("/").at(-1) : target.installationDirectory)}">${contents}${[...group.children].sort().map(directoryXml).join("\n")}</Directory>`;
}
const tree = directoryXml("");
const license = (await readFile(join(repository, "LICENSE"), "utf8"))
  .replaceAll("\\", "\\\\")
  .replaceAll("{", "\\{")
  .replaceAll("}", "\\}")
  .replace(/\r?\n/gu, "\\par\n");
await writeFile(
  join(generated, "license.rtf"),
  "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\fs18 " + license + "}",
  { flag: "wx" },
);
const productCode = randomUUID();
const source = `<?xml version="1.0" encoding="utf-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs" xmlns:ui="http://wixtoolset.org/schemas/v4/wxs/ui">
 <Package Name="Codant 码蚁" Manufacturer="Codant Contributors" Version="${releaseVersion}" Language="2052" Codepage="936"
   ProductCode="${productCode}" UpgradeCode="9b4559dc-46e8-482c-84df-9c248ba14910" Scope="perUser" InstallerVersion="500">
  <SummaryInformation Description="Codant Windows ${target.displayArch} 安装程序" Manufacturer="Codant Contributors" Codepage="936" />
  <MajorUpgrade AllowSameVersionUpgrades="yes" DowngradeErrorMessage="已安装较新的 Codant。" Schedule="afterInstallInitialize" />
  <MediaTemplate EmbedCab="yes" CompressionLevel="high" />
  <Property Id="CODANTWINDOWSBUILD"><RegistrySearch Id="WindowsBuild" Root="HKLM" Key="SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" Name="CurrentBuildNumber" Type="raw" Bitness="always64" /></Property>
  <Launch Condition="VersionNT64 AND CODANTWINDOWSBUILD &gt;= 17763" Message="此安装包需要 Windows 10 1809 或更新版本，或 Windows 11 ${target.displayArch}。" />
  <Property Id="MSIRESTARTMANAGERCONTROL" Value="DisableShutdown" />
  <Property Id="PROMPTROLLBACKCOST" Value="F" />
  <Property Id="MsiLogging" Value="iweam" />
  <Property Id="WIXUI_EXITDIALOGOPTIONALTEXT" Value="在项目目录运行，将直接使用该项目。默认 CMD 目录启动时，使用 CodantWorkspace。首次沙箱初始化可能需要 Windows 授权；配置与历史始终保存在 .codant。" />
  <Icon Id="CodantIcon.ico" SourceFile="${xml(join(repository, "scripts/windows-distribution/branding/codant.ico"))}" />
  <Property Id="ARPPRODUCTICON" Value="CodantIcon.ico" />
  <ui:WixUI Id="WixUI_Minimal" />
  <UIRef Id="WixUI_ErrorProgressText" />
  <WixVariable Id="WixUILicenseRtf" Value="${xml(join(generated, "license.rtf"))}" />
  <WixVariable Id="WixUIDialogBmp" Value="${xml(join(repository, "scripts/windows-distribution/branding/dialog.bmp"))}" />
  <WixVariable Id="WixUIBannerBmp" Value="${xml(join(repository, "scripts/windows-distribution/branding/banner.bmp"))}" />
  <SetProperty Id="INSTALLFOLDER" Value="[%USERPROFILE]\\.codant-programs\\${target.installationDirectory}" Before="CostInitialize" Sequence="both" />
  <StandardDirectory Id="TARGETDIR">${tree}</StandardDirectory>
  <Feature Id="Complete" Title="Codant" Level="1">${componentIds.map((value) => `<ComponentRef Id="${value}" />`).join("")}</Feature>
 </Package>
</Wix>`;
await writeFile(join(output, "Package.wxs"), source, { flag: "wx" });
await writeFile(
  join(output, "BUILD-INPUT.json"),
  JSON.stringify(
    {
      productCode,
      identity,
      arch: target.arch,
      files: rows.length,
      bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
      bundle,
      bunReference,
    },
    null,
    2,
  ),
  { flag: "wx" },
);
const exe = join(tools, "dotnet/dotnet.exe");
// Keep this filename through delivery and installation: MSI registers it as its repair source.
// Release versions belong in destination directories, not a post-install file rename.
const msi = join(output, target.name);
const temp = join(output, "temp");
await mkdir(temp);
for (const row of longRows) {
  const current = await lstat(row.bindSource, { bigint: true });
  if (
    current.isSymbolicLink() ||
    row.bindIdentity === undefined ||
    !sameFile(row.bindIdentity, current)
  )
    throw new Error("MSI staged source changed before WiX: " + row.name);
}
assert.deepEqual(
  await inspectBunReleaseReference({
    bundle,
    repository,
    executable: "codant.exe",
    platform: "win32",
    arch: target.arch,
  }),
  bunReference,
  "Bun inputs changed before WiX",
);
assert.deepEqual(
  await inspectWindowsCargoReference({ repository, bundle, arch: target.arch }),
  cargoReference,
  "Windows Cargo inputs changed before WiX",
);
const result = await new Promise((resolveBuild, reject) => {
  const child = spawn(
    exe,
    [
      join(tools, "wix/tools/net6.0/any/wix.dll"),
      "build",
      join(output, "Package.wxs"),
      join(repository, "scripts/windows-distribution/branding/progress.wxs"),
      "-arch",
      target.arch,
      "-ext",
      join(tools, "ui/wixext5/WixToolset.UI.wixext.dll"),
      "-culture",
      "zh-CN",
      "-loc",
      join(repository, "scripts/windows-distribution/branding/zh-CN.wxl"),
      "-pdbtype",
      "none",
      "-out",
      msi,
    ],
    {
      cwd: output,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        TEMP: temp,
        TMP: temp,
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
      },
    },
  );
  child.once("error", reject);
  child.once("close", (code, signal) => resolveBuild({ code, signal }));
});
if (result.code !== 0 || result.signal)
  throw new Error("MSI build failed; output retained at " + output);
for (const row of longRows.filter((item) => item.pin)) {
  const current = await lstat(row.bindSource, { bigint: true });
  if (
    current.isSymbolicLink() ||
    !sameFile(row.bindIdentity, current) ||
    hash(await readFile(row.bindSource)) !== row.stagedSHA256
  )
    throw new Error("MSI staged reference changed during WiX: " + row.name);
}
assert.deepEqual(
  await inspectBunReleaseReference({
    bundle,
    repository,
    executable: "codant.exe",
    platform: "win32",
    arch: target.arch,
  }),
  bunReference,
  "Bun inputs changed during WiX",
);
assert.deepEqual(
  await inspectWindowsCargoReference({ repository, bundle, arch: target.arch }),
  cargoReference,
  "Windows Cargo inputs changed during WiX",
);
process.stdout.write(JSON.stringify({ msi, identity, files: rows.length, productCode }) + "\n");
