import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readWindowsCheckerManifest } from "../windows-checker-inventory.mjs";
import {
  assertWindowsArm64StagedInventory,
  assertWindowsPeArchitecture,
  windowsMsiTarget,
} from "../windows-release-target.mjs";

test("Windows MSI selects distinct, stable x64 and ARM64 installations", () => {
  const x64 = windowsMsiTarget("x64");
  const arm64 = windowsMsiTarget("arm64");
  assert.equal(x64.installationDirectory, "app");
  assert.equal(x64.componentNamespace, "codant-msi-component-v1/");
  assert.equal(x64.pathPart, "last");
  assert.equal(arm64.installationDirectory, "app-arm64");
  assert.equal(arm64.pathPart, "first");
  assert.notEqual(x64.registryKey, arm64.registryKey);
  assert.notEqual(x64.componentNamespace, arm64.componentNamespace);
  assert.throws(() => windowsMsiTarget("ia32"), /architecture/u);
});

test("ARM64 packaging compares shared sidecars while accepting separate Koffi locations", () => {
  const sidecars = [
    "windows-arm64/codant-windows-sandbox.exe",
    "windows-arm64/codant-windows-sandbox-setup.exe",
    "windows-arm64/codant-command-runner.exe",
    "windows-git-win32-arm64/codant-windows-git-wasi.exe",
    "clipboard-win32-arm64/codant-clipboard.exe",
    "desktop-win32-arm64/codant-desktop.exe",
  ];
  const koffi = ["koffi/index.cjs", "@koromix/koffi-win32-arm64/win32_arm64/koffi.node"];
  const names = [
    "payload/codant.exe",
    "payload/checker-runtime/runtime/node.exe",
    "payload/native/koffi-manifest.json",
    ...sidecars.flatMap((path) => [
      "payload/native/" + path,
      "payload/checker-runtime/dist/native/" + path,
    ]),
    ...koffi.flatMap((path) => [
      "payload/native/node_modules/" + path,
      "payload/checker-runtime/node_modules/" + path,
    ]),
    "payload/checker-runtime/node_modules/@rolldown/binding-win32-arm64-msvc/rolldown-binding.win32-arm64-msvc.node",
    "payload/checker-runtime/node_modules/lightningcss-win32-arm64-msvc/lightningcss.win32-arm64-msvc.node",
  ];
  const rows = names.map((name) => ({ name, bindSource: "staged", stagedSHA256: "a".repeat(64) }));
  assert.doesNotThrow(() => assertWindowsArm64StagedInventory(rows));
  const altered = rows.map((row) =>
    row.name === "payload/checker-runtime/dist/native/desktop-win32-arm64/codant-desktop.exe"
      ? { ...row, stagedSHA256: "b".repeat(64) }
      : row,
  );
  assert.throws(() => assertWindowsArm64StagedInventory(altered), /native payload differs/u);
  const missingKoffi = rows.filter(
    (row) => row.name !== "payload/checker-runtime/node_modules/koffi/index.cjs",
  );
  assert.throws(() => assertWindowsArm64StagedInventory(missingKoffi), /input is missing/u);
});

test("Windows release rejects malformed and mixed-architecture payloads", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codant-windows-target-"));
  const binary = join(root, "sample.exe");
  t.after(async () => {
    await unlink(binary);
    await rmdir(root);
  });

  // Minimal synthetic headers exercise file inspection; this is not an executable.
  const pe = Buffer.alloc(70);
  pe.write("MZ", 0, "ascii");
  pe.writeUInt32LE(64, 60);
  pe.write("PE\0\0", 64, "ascii");
  pe.writeUInt16LE(0xaa64, 68);
  await writeFile(binary, pe, { flag: "wx" });
  await assertWindowsPeArchitecture(binary, "arm64");
  await assert.rejects(assertWindowsPeArchitecture(binary, "x64"), /architecture differs/u);
  pe.writeUInt32LE(1024, 60);
  await writeFile(binary, pe);
  await assert.rejects(assertWindowsPeArchitecture(binary, "arm64"), /invalid PE offset/u);
  if (process.platform === "win32" && ["x64", "arm64"].includes(process.arch)) {
    await assertWindowsPeArchitecture(process.execPath, process.arch);
  }
});

test("checker manifest must match the requested Windows release architecture", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codant-checker-target-"));
  const checker = join(root, "checker-runtime");
  const path = join(checker, "manifest.json");
  await mkdir(checker);
  const sha256 = "a".repeat(64);
  const library = { entry: "index.js", package: "package.json" };
  const manifest = {
    schemaVersion: 1,
    source: "codant-checker-runtime",
    packageVersion: "0.0.1",
    platform: "win32",
    arch: "arm64",
    nodeVersion: "v22.0.0",
    npmVersion: "10.0.0",
    packageManager: "pnpm@10.34.5",
    lockfileSHA256: sha256,
    libraries: { typescript: library, eslint: library, vitest: library },
    files: Array.from({ length: 12 }, (_, i) => ({
      path: `file-${i}`,
      bytes: 1,
      sha256,
      mode: 0o100644,
    })),
    links: [],
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  await writeFile(path, bytes, { flag: "wx" });
  t.after(async () => {
    await unlink(path);
    await rmdir(checker);
    await rmdir(root);
  });
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await readWindowsCheckerManifest(root, digest, "arm64")).arch, "arm64");
  await assert.rejects(readWindowsCheckerManifest(root, digest), /Checker architecture differs/u);
  await assert.rejects(
    readWindowsCheckerManifest(root, "0".repeat(64), "arm64"),
    /manifest changed/u,
  );
});
