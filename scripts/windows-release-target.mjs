import assert from "node:assert/strict";
import { lstat, open } from "node:fs/promises";

export function windowsReleaseArch(arch) {
  if (arch !== "x64" && arch !== "arm64")
    throw new Error("Windows release architecture must be x64 or arm64");
  return arch;
}

export function windowsMsiTarget(arch) {
  windowsReleaseArch(arch);
  const arm = arch === "arm64";
  return Object.freeze({
    arch,
    name: `Codant-Windows-${arch}.msi`,
    nativeDirectory: `windows-${arch}`,
    installationDirectory: arm ? "app-arm64" : "app",
    componentNamespace: arm ? "codant-msi-component-arm64-v1/" : "codant-msi-component-v1/",
    registryKey: arm
      ? "Software\\Codant\\Installer\\Arm64\\Files"
      : "Software\\Codant\\Installer\\Files",
    pathPart: arm ? "first" : "last",
    displayArch: arm ? "ARM64" : "x64",
  });
}

/** Check shared sidecars against the checker without duplicating its private dependencies. */
export function assertWindowsArm64StagedInventory(rows) {
  const indexed = new Map(rows.map((row) => [row.name, row]));
  for (const name of [
    "payload/codant.exe",
    "payload/checker-runtime/runtime/node.exe",
    "payload/native/windows-arm64/codant-windows-sandbox.exe",
    "payload/native/windows-arm64/codant-windows-sandbox-setup.exe",
    "payload/native/windows-arm64/codant-command-runner.exe",
    "payload/native/windows-git-win32-arm64/codant-windows-git-wasi.exe",
    "payload/native/clipboard-win32-arm64/codant-clipboard.exe",
    "payload/native/desktop-win32-arm64/codant-desktop.exe",
    "payload/native/koffi-manifest.json",
    "payload/native/node_modules/koffi/index.cjs",
    "payload/native/node_modules/@koromix/koffi-win32-arm64/win32_arm64/koffi.node",
    "payload/checker-runtime/node_modules/koffi/index.cjs",
    "payload/checker-runtime/node_modules/@koromix/koffi-win32-arm64/win32_arm64/koffi.node",
    "payload/checker-runtime/node_modules/@rolldown/binding-win32-arm64-msvc/rolldown-binding.win32-arm64-msvc.node",
    "payload/checker-runtime/node_modules/lightningcss-win32-arm64-msvc/lightningcss.win32-arm64-msvc.node",
  ])
    assert.ok(indexed.get(name)?.bindSource, "ARM64 MSI input is missing: " + name);
  for (const sidecar of [
    "windows-arm64",
    "windows-git-win32-arm64",
    "clipboard-win32-arm64",
    "desktop-win32-arm64",
  ]) {
    for (const row of rows.filter((entry) => entry.name.startsWith(`payload/native/${sidecar}/`))) {
      const paired = indexed.get(
        "payload/checker-runtime/dist/native/" + row.name.slice("payload/native/".length),
      );
      assert.ok(
        paired && row.stagedSHA256 === paired.stagedSHA256,
        "MSI native payload differs from checker: " + row.name,
      );
    }
  }
  for (const path of ["koffi/index.cjs", "@koromix/koffi-win32-arm64/win32_arm64/koffi.node"]) {
    assert.equal(
      indexed.get("payload/native/node_modules/" + path).stagedSHA256,
      indexed.get("payload/checker-runtime/node_modules/" + path).stagedSHA256,
      "MSI Koffi differs from checker: " + path,
    );
  }
}

const sameFile = (a, b) =>
  a.isFile() &&
  b.isFile() &&
  ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);

/** Check the architecture of the original staged PE file without executing it. */
export async function assertWindowsPeArchitecture(path, arch) {
  windowsReleaseArch(arch);
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 70n)
    throw new Error("Windows release binary is not an unshared PE file: " + path);
  const file = await open(path, "r");
  let failure;
  try {
    if (!sameFile(before, await file.stat({ bigint: true })))
      throw new Error("Windows release binary changed before checking: " + path);
    const dos = Buffer.alloc(64);
    if (
      (await file.read(dos, 0, dos.length, 0)).bytesRead !== dos.length ||
      dos.readUInt16LE(0) !== 0x5a4d
    )
      throw new Error("Windows release binary lacks an MZ header: " + path);
    const offset = dos.readUInt32LE(60);
    if (offset < dos.length || BigInt(offset) + 6n > before.size)
      throw new Error("Windows release binary has an invalid PE offset: " + path);
    const pe = Buffer.alloc(6);
    if (
      (await file.read(pe, 0, pe.length, offset)).bytesRead !== pe.length ||
      pe.readUInt32LE(0) !== 0x4550 ||
      pe.readUInt16LE(4) !== (arch === "x64" ? 0x8664 : 0xaa64)
    )
      throw new Error("Windows release binary architecture differs from " + arch + ": " + path);
    if (
      !sameFile(before, await file.stat({ bigint: true })) ||
      !sameFile(before, await lstat(path, { bigint: true }))
    )
      throw new Error("Windows release binary changed while checking: " + path);
  } catch (error) {
    failure = error;
  }
  try {
    await file.close();
  } catch (error) {
    throw new AggregateError(
      failure === undefined ? [error] : [failure, error],
      "PE check close failed",
    );
  }
  if (failure !== undefined) throw failure;
}
