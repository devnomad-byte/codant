import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

function sameIdentity(left, right) {
  return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

function ownerFile(entry, uid) {
  return (
    entry.isFile() &&
    !entry.isSymbolicLink() &&
    entry.uid === uid &&
    (entry.mode & 0o077n) === 0n &&
    entry.nlink === 1n &&
    entry.size === 0n
  );
}

function requestLock(program, args, fd) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal || (code !== 0 && code !== 75))
        reject(new Error(program + " could not verify a nonblocking file lock"));
      else resolve(code === 0);
    });
  });
}

/** The child locks the same open file description. The parent owns its lifetime. */
export async function tryUnixInstallationLock(path) {
  const uid = BigInt(process.getuid());
  const parent = dirname(path);
  const directory = await lstat(parent, { bigint: true });
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== uid ||
    (directory.mode & 0o022n) !== 0n ||
    (await realpath(parent)) !== parent
  )
    throw new Error("Untrusted Codant installation lock directory " + JSON.stringify(parent));
  const darwin = process.platform === "darwin";
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let handle;
  try {
    // Darwin also supports acquiring the flock in open(2) itself.
    handle = await open(path, flags | (darwin ? (constants.O_EXLOCK ?? 0x20) : 0), 0o600);
  } catch (error) {
    if (
      darwin &&
      ["EAGAIN", "EWOULDBLOCK"].includes(error.code) &&
      ownerFile(await lstat(path, { bigint: true }), uid)
    )
      return undefined;
    throw error;
  }
  let owned = false;
  try {
    const initial = await handle.stat({ bigint: true });
    const assertCurrent = async () => {
      const actual = await lstat(path, { bigint: true });
      const currentParent = await lstat(parent, { bigint: true });
      if (
        !ownerFile(initial, uid) ||
        !ownerFile(actual, uid) ||
        !sameIdentity(initial, actual) ||
        !sameIdentity(directory, currentParent) ||
        currentParent.uid !== uid ||
        (currentParent.mode & 0o022n) !== 0n
      )
        throw new Error("Codant installation lock identity changed " + JSON.stringify(path));
    };
    await assertCurrent();
    if (!darwin) {
      let acquired;
      try {
        acquired = await requestLock("/usr/bin/flock", ["-n", "-E", "75", "3"], handle.fd);
      } catch (error) {
        throw new Error("Codant requires /usr/bin/flock with file descriptor locking", {
          cause: error,
        });
      }
      if (!acquired) return undefined;
      await assertCurrent();
    }
    owned = true;
    return { assertCurrent, close: () => handle.close() };
  } finally {
    if (!owned) await handle.close();
  }
}

export function exclusivePublisher(bundle, checkerModes) {
  const entry = "checker-runtime/node_modules/koffi/index.cjs";
  assert.ok(checkerModes.has(entry), "配套清单缺少排他安装所需的 Koffi");
  const koffi = createRequire(import.meta.url)(join(bundle, entry));
  const libc = koffi.load(null);
  const linux = process.platform === "linux";
  const renameExclusive = libc.func(linux ? "renameat2" : "renameatx_np", "int", [
    "int",
    "str",
    "int",
    "str",
    "unsigned int",
  ]);
  const noReplace = linux ? 1 : 4; // RENAME_NOREPLACE / RENAME_EXCL
  return async (source, target, expected) => {
    const parent = dirname(source);
    assert.equal(dirname(target), parent, "排他发布必须在同一直接目录");
    assert.equal(await realpath(parent), parent, "排他发布父目录发生重定向");
    const before = await lstat(parent, { bigint: true });
    const uid = BigInt(process.getuid());
    const fd = await open(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const opened = await fd.stat({ bigint: true });
      const current = await lstat(source, { bigint: true });
      const currentParent = await lstat(parent, { bigint: true });
      assert.ok(
        opened.ino !== 0n &&
          opened.ino === before.ino &&
          opened.dev === before.dev &&
          opened.isDirectory() &&
          opened.uid === uid &&
          (opened.mode & 0o022n) === 0n &&
          currentParent.ino === opened.ino &&
          currentParent.dev === opened.dev &&
          !current.isSymbolicLink() &&
          current.isDirectory() &&
          current.uid === uid &&
          current.dev === expected.dev &&
          current.ino === expected.ino,
        "待发布安装目录身份变化",
      );
      if (renameExclusive(fd.fd, basename(source), fd.fd, basename(target), noReplace) === 0)
        return true;
      const error = koffi.errno();
      if (error === koffi.os.errno.EEXIST) return false;
      throw new Error("文件系统无法排他发布 Codant 安装（errno " + error + "）：" + target);
    } finally {
      await fd.close();
    }
  };
}
