/** Build the locked product crate; retain every output, including failures. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  inspectLinuxNativeArtifact,
  LINUX_NETWORK_NAME,
  LINUX_NETWORK_VERSION,
  LINUX_NETWORK_SOURCE_SHA256,
  LINUX_NETWORK_TARGETS,
  readNativeMetadata,
  requireLinuxNetworkArch,
  requireNativeDirectory,
} from "../packages/core/dist/sandbox/linux-network-artifact.js";
import { PINNED_NATIVE_SOURCES } from "../packages/core/dist/sandbox/linux-network-source.js";
import { publishLinuxSidecar } from "./linux-sidecar-publish.mjs";

if (process.platform !== "linux")
  throw new Error("build:native需要Linux构建机；未启动cargo，未生成helper");
if (process.argv.length > 3) throw new Error("Usage: pnpm build:native [x64|arm64]");
const arch = requireLinuxNetworkArch(process.argv[2] ?? process.arch);
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const crate = requireNativeDirectory(join(root, "packages/core/native/linux-network"));
for (const row of PINNED_NATIVE_SOURCES) {
  const raw = readNativeMetadata(join(crate, row.name), 65536);
  if (createHash("sha256").update(raw).digest("hex") !== row.sha256)
    throw new Error("Native source differs from reviewed product source: " + row.name);
}
const outputRoot = join(root, "dist");
try {
  await mkdir(outputRoot);
} catch (cause) {
  if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "EEXIST") throw cause;
}
requireNativeDirectory(outputRoot);
const output = await mkdtemp(join(outputRoot, "codant-native-"));
try {
  const outputInfo = await lstat(output);
  if (
    !outputInfo.isDirectory() ||
    outputInfo.isSymbolicLink() ||
    outputInfo.uid !== process.getuid() ||
    (outputInfo.mode & 0o077) !== 0 ||
    (await realpath(output)) !== output
  )
    throw new Error("Native build output must be a private, direct directory");
  const verifyOutput = async () => {
    const current = await lstat(output);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== outputInfo.dev ||
      current.ino !== outputInfo.ino ||
      current.uid !== outputInfo.uid ||
      current.gid !== outputInfo.gid ||
      current.mode !== outputInfo.mode ||
      (await realpath(output)) !== output
    )
      throw new Error("Native build output changed during compilation");
  };
  const result = spawnSync(
    "cargo",
    [
      "+1.95.0",
      "build",
      "--manifest-path",
      join(crate, "Cargo.toml"),
      "--locked",
      "--release",
      "--target",
      LINUX_NETWORK_TARGETS[arch],
      "--target-dir",
      join(output, "cargo-target"),
    ],
    {
      cwd: crate,
      shell: false,
      windowsHide: true,
      timeout: 30 * 60 * 1000,
      env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    },
  );
  // No rustup install, clean command, runtime probe or binary execution.
  if (result.error || result.status !== 0)
    throw new Error("Locked native compilation failed", { cause: result.error ?? result.stderr });
  const binary = join(
    output,
    "cargo-target",
    LINUX_NETWORK_TARGETS[arch],
    "release",
    LINUX_NETWORK_NAME,
  );
  await verifyOutput();
  // Cargo can hard-link its final executable to deps. Accept that only in this
  // private build output; the staged and runtime artifacts remain single-link.
  const before = await lstat(binary, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink < 1n ||
    before.size < 1n ||
    before.size > 64n * 1024n * 1024n ||
    (before.mode & 0o022n) !== 0n ||
    (before.mode & 0o111n) === 0n ||
    (await realpath(binary)) !== binary
  )
    throw new Error("Cargo output is not a trusted executable");
  const same = (facts) =>
    ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(
      (name) => facts[name] === before[name],
    );
  const file = await open(binary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  let readFailure;
  try {
    if (!same(await file.stat({ bigint: true }))) throw new Error("Cargo output changed on open");
    bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Cargo output was truncated");
      offset += bytesRead;
    }
    if (
      !same(await file.stat({ bigint: true })) ||
      !same(await lstat(binary, { bigint: true })) ||
      (await realpath(binary)) !== binary
    )
      throw new Error("Cargo output changed while reading");
  } catch (cause) {
    readFailure = cause;
    throw cause;
  } finally {
    try {
      await file.close();
    } catch (cause) {
      throw new AggregateError(
        readFailure === undefined ? [cause] : [readFailure, cause],
        "Cargo output read/close failed",
      );
    }
  }
  await verifyOutput();
  const manifest = {
    schemaVersion: 1,
    name: LINUX_NETWORK_NAME,
    version: LINUX_NETWORK_VERSION,
    arch,
    target: LINUX_NETWORK_TARGETS[arch],
    sourceSha256: LINUX_NETWORK_SOURCE_SHA256,
    binarySha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
  const staged = join(output, "sidecar");
  await mkdir(staged, { mode: 0o700 });
  await writeFile(join(staged, LINUX_NETWORK_NAME), bytes, { flag: "wx", mode: 0o700 });
  await chmod(join(staged, LINUX_NETWORK_NAME), 0o700);
  await writeFile(join(staged, "manifest.json"), JSON.stringify(manifest) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  for (const name of ["source-provenance.json", "LICENSE", "NOTICE"])
    await writeFile(join(staged, name), readNativeMetadata(join(crate, name), 16384), {
      flag: "wx",
      mode: 0o600,
    });
  const original = inspectLinuxNativeArtifact(staged, arch);
  // Never publish while the inspector still owns the original artifact FD.
  original.close();
  const emittedCore = requireNativeDirectory(join(root, "packages/core/dist"));
  const native = join(emittedCore, "native");
  try {
    await mkdir(native, { mode: 0o700 });
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "EEXIST") throw cause;
  }
  requireNativeDirectory(native);
  const published = publishLinuxSidecar(root, native, staged, arch);
  process.stdout.write(
    "Native source: " +
      LINUX_NETWORK_SOURCE_SHA256 +
      "\nNode sidecar: " +
      published.installed +
      (published.retained === undefined
        ? ""
        : "\nPrevious sidecar retained: " + published.retained) +
      "\nRetained build: " +
      output +
      "\n",
  );
} catch (cause) {
  throw new Error("Native build failed; inspect retained output: " + output, { cause });
}
