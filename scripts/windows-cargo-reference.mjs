/** Bind Windows sandbox license materials to the reviewed helper source and Cargo lock. */
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { windowsReleaseArch } from "./windows-release-target.mjs";

export const windowsCargoReference = {
  directory: "third-party-licenses/windows-sandbox",
  lockSha256: "3cd72a619cd57b5dfa120a9d2a02382af73018b5a614bb376598396231d76d21",
  nativeSourceSha256: "ec1f87e1b7cb18a37132f79b6a86b918afddc3dac2b7cfa81bc455ce0fab846b",
  files: [
    {
      name: "SOURCE.json",
      sha256: "1d740ab2f3fb422494dcb2d2fdc3e11f91845f24d86badc7f43a1c9e9b2669c0",
    },
    {
      name: "CARGO-LICENSES.txt",
      sha256: "aa56ff8b7ec311e107308c41a552f689773d063af8dc2468ce8c33409713b2af",
    },
  ],
};

const hash = (value) => createHash("sha256").update(value).digest("hex");
const sameFile = (left, right) =>
  left.isFile() &&
  right.isFile() &&
  ["dev", "ino", "mode", "nlink", "uid", "gid", "size", "mtimeNs", "ctimeNs"].every(
    (key) => left[key] === right[key],
  );

export async function inspectWindowsCargoReference({ repository, bundle, arch = "x64" }) {
  windowsReleaseArch(arch);
  async function observe(path, maximum, { allowHardlinks = false } = {}) {
    const before = await lstat(path, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink < 1n ||
      (!allowHardlinks && before.nlink !== 1n) ||
      before.size < 1n ||
      before.size > BigInt(maximum) ||
      (await realpath(path)).toLowerCase() !== resolve(path).toLowerCase()
    )
      throw new Error("Invalid Windows Cargo reference input");
    const handle = await open(path, "r");
    try {
      if (!sameFile(before, await handle.stat({ bigint: true })))
        throw new Error("Reference changed before reading");
      const bytes = await handle.readFile();
      if (
        BigInt(bytes.length) !== before.size ||
        !sameFile(before, await handle.stat({ bigint: true })) ||
        !sameFile(before, await lstat(path, { bigint: true })) ||
        (await realpath(path)).toLowerCase() !== resolve(path).toLowerCase()
      )
        throw new Error("Reference changed while reading");
      return bytes;
    } finally {
      await handle.close();
    }
  }
  // The repository lock can be hard-linked into snapshots; only read and hash it.
  const lock = await observe(
    join(repository, "packages/core/native/windows-sandbox/Cargo.lock"),
    1024 * 1024,
    { allowHardlinks: true },
  );
  const manifest = await observe(join(bundle, `native/windows-${arch}/manifest.json`), 64 * 1024);
  if (hash(lock) !== windowsCargoReference.lockSha256)
    throw new Error("Windows Cargo lock differs from license materials");
  const helper = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest));
  if (helper.sourceSha256 !== windowsCargoReference.nativeSourceSha256 || helper.arch !== arch)
    throw new Error("Windows helper differs from license materials");
  for (const entry of windowsCargoReference.files) {
    const bytes = await observe(
      join(repository, windowsCargoReference.directory, entry.name),
      2 * 1024 * 1024,
    );
    if (hash(bytes) !== entry.sha256)
      throw new Error("Windows Cargo license material changed: " + entry.name);
    if (entry.name === "SOURCE.json") {
      const source = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (
        source.cargoLockSha256 !== windowsCargoReference.lockSha256 ||
        source.nativeSourceSha256 !== windowsCargoReference.nativeSourceSha256 ||
        source.noticeSha256 !== windowsCargoReference.files[1].sha256
      )
        throw new Error("Windows Cargo license reference metadata differs");
    }
  }
  return { lock: hash(lock), manifest: hash(manifest) };
}
