/** Explicit release sidecars. Reads packages without importing or running their native code. */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  inspectWindowsNativeArtifact,
  WINDOWS_NATIVE_BINARIES,
} from "../packages/core/dist/sandbox/windows-native-artifact.js";
import { stageWindowsGit } from "./package-windows-git.mjs";
import { LINUX_BWRAP_PINS } from "../packages/core/dist/sandbox/linux-bwrap-artifact.js";

const KOFFI_VERSION = "3.3.1"; // Exact pnpm-lock.yaml version, not the package range.
const KOFFI_FILES = [
  "package.json",
  "LICENSE.txt",
  "README.md",
  "index.cjs",
  "index.js",
  "indirect.cjs",
  "indirect.js",
  "src/koffi/index.cjs",
  "src/koffi/index.js",
  "src/koffi/indirect.cjs",
  "src/koffi/indirect.js",
  "src/koffi/src/static.cjs",
  "src/koffi/src/static.js",
];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Bundle the same pinned executable for the product and its checker runtime. */
export async function stageLinuxBwrap(root, native, arch) {
  const pin = LINUX_BWRAP_PINS[arch];
  if (!pin) throw new Error("Unsupported bundled bubblewrap architecture");
  const bytes = await readPackagingFile(
    join(root, "vendor/bubblewrap", `bwrap-${arch}`),
    pin.bytes,
  );
  if (bytes.length !== pin.bytes || hash(bytes) !== pin.sha256)
    throw new Error("Bundled bubblewrap source does not match the product pin");
  const directory = join(native, `bubblewrap-linux-${arch}`);
  let exists = true;
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Invalid bubblewrap directory");
  } catch (cause) {
    if (cause?.code !== "ENOENT") throw cause;
    exists = false;
  }
  if (!exists) {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "bwrap"), bytes, { flag: "wx", mode: 0o700 });
    await chmod(join(directory, "bwrap"), 0o700);
  }
  const destination = join(directory, "bwrap");
  const output = await readPackagingFile(destination, pin.bytes);
  const stat = await lstat(destination);
  if (
    output.length !== pin.bytes ||
    hash(output) !== pin.sha256 ||
    (stat.mode & 0o7022) !== 0 ||
    (stat.mode & 0o100) === 0
  )
    throw new Error("Bundled bubblewrap copy is not trusted");
}

/** Bounded read of one original regular file; no require(), postinstall, native probe or cleanup. */
export async function readPackagingFile(path, maximum, minimum = 1) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size < minimum || before.size > maximum)
    throw new Error("Packaging source is not a bounded regular file: " + path);
  const same = (stat) =>
    stat.dev === before.dev &&
    stat.ino === before.ino &&
    stat.size === before.size &&
    stat.mtimeMs === before.mtimeMs &&
    stat.ctimeMs === before.ctimeMs;
  const file = await open(path, "r");
  let failure;
  try {
    if (!same(await file.stat())) throw new Error("Packaging original file changed: " + path);
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Packaging original file was truncated: " + path);
      offset += bytesRead;
    }
    if (!same(await file.stat()) || !same(await lstat(path)))
      throw new Error("Packaging source changed during read: " + path);
    return bytes;
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      await file.close();
    } catch (cause) {
      throw new AggregateError(
        failure === undefined ? [cause] : [failure, cause],
        "Packaging source read/close failed",
      );
    }
  }
}

async function copy(source, destination, maximum, expected) {
  const bytes = await readPackagingFile(source, maximum);
  const sha256 = hash(bytes);
  if (expected && (expected.sha256 !== sha256 || expected.bytes !== bytes.length))
    throw new Error("Packaging source no longer matches the verified manifest: " + source);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
  if (hash(await readPackagingFile(destination, maximum)) !== sha256)
    throw new Error("Packaged native dependency differs from its original source");
  return { bytes: bytes.length, sha256 };
}

async function stageWindowsHelpers(nativeRoot, output) {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("Unsupported PE target");
  const original = inspectWindowsNativeArtifact(
    join(nativeRoot, "windows-" + process.arch),
    undefined,
    process.arch,
  );
  let failure;
  try {
    const destination = join(output, "native", "windows-" + process.arch);
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const name of WINDOWS_NATIVE_BINARIES)
      await copy(
        join(original.directory, name),
        join(destination, name),
        128 * 1024 * 1024,
        original.manifest.binaries[name],
      );
    for (const name of ["manifest.json", "LICENSE", "NOTICE", "source-provenance.json"])
      await copy(join(original.directory, name), join(destination, name), 64 * 1024);
    const installed = inspectWindowsNativeArtifact(destination, undefined, process.arch);
    installed.close();
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      original.close();
    } catch (cause) {
      throw new AggregateError(
        failure === undefined ? [cause] : [failure, cause],
        "Windows binary packaging or original artifact close failed",
      );
    }
  }
}

async function stageKoffi(root, output) {
  const platform = process.platform,
    arch = process.arch;
  if ((platform !== "win32" && platform !== "darwin") || (arch !== "x64" && arch !== "arm64"))
    throw new Error("Unsupported native FFI packaging target");
  const requireCore = createRequire(join(root, "packages/core/package.json"));
  const entry = await realpath(requireCore.resolve("koffi"));
  const directory = dirname(entry);
  const packageInfo = JSON.parse(
    (await readPackagingFile(join(directory, "package.json"), 16384)).toString("utf8"),
  );
  if (
    packageInfo.name !== "koffi" ||
    packageInfo.version !== KOFFI_VERSION ||
    packageInfo.main !== "./index.cjs" ||
    entry !== join(directory, "index.cjs")
  )
    throw new Error("Koffi JS package differs from the reviewed locked package");
  const name = `@koromix/koffi-${platform}-${arch}`;
  const nativeEntry = await realpath(createRequire(entry).resolve(name));
  const nativeDirectory = dirname(nativeEntry);
  const nativeInfo = JSON.parse(
    (await readPackagingFile(join(nativeDirectory, "package.json"), 16384)).toString("utf8"),
  );
  if (
    nativeInfo.name !== name ||
    nativeInfo.version !== KOFFI_VERSION ||
    nativeInfo.main !== "./index.js" ||
    nativeEntry !== join(nativeDirectory, "index.js") ||
    nativeInfo.os?.length !== 1 ||
    nativeInfo.os[0] !== platform ||
    nativeInfo.cpu?.length !== 1 ||
    nativeInfo.cpu[0] !== arch
  )
    throw new Error("Koffi native package differs from the reviewed target");
  const inventory = [];
  for (const file of KOFFI_FILES) {
    const path = "node_modules/koffi/" + file;
    inventory.push({
      path,
      ...(await copy(join(directory, file), join(output, "native", path), 1024 * 1024)),
    });
  }
  const binary = `${platform}_${arch}/koffi.node`;
  for (const file of ["package.json", "index.js", "README.md", binary]) {
    const path = "node_modules/" + name + "/" + file;
    inventory.push({
      path,
      ...(await copy(join(nativeDirectory, file), join(output, "native", path), 128 * 1024 * 1024)),
    });
  }
  await writeFile(
    join(output, "native", "koffi-manifest.json"),
    JSON.stringify({
      version: 1,
      source: "locked-installed-package",
      packageVersion: KOFFI_VERSION,
      platform,
      arch,
      files: inventory,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

export async function stageNativeDependencies(
  root,
  output,
  nativeRoot = join(root, "packages/core/dist/native"),
) {
  if (process.platform === "win32") {
    await stageWindowsHelpers(nativeRoot, output);
    await stageWindowsGit(
      join(nativeRoot, "windows-git-win32-" + process.arch),
      join(output, "native", "windows-git-win32-" + process.arch),
    );
  }
  // Both Windows sandbox checks and the existing macOS keyring/privacy use this exact FFI.
  if (process.platform === "win32" || process.platform === "darwin") await stageKoffi(root, output);
}
