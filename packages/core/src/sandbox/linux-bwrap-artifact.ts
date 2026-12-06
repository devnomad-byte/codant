/** Identity of the patched, independently distributed Alpine bubblewrap executables. */
import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import { release } from "node:os";

export const LINUX_BWRAP_VERSION = "0.13.1";
export const LINUX_BWRAP_PINS = Object.freeze({
  x64: {
    bytes: 129520,
    sha256: "73c376aa35b4391b9e4f8c3cb88d3e37c681dc3790864549e2dc712328e5c20e",
  },
  arm64: {
    bytes: 198952,
    sha256: "35b92fe4ef019e68c3e5eb26362c32ec413ab7e9720cd624a1a573dd55a56254",
  },
});

/** Check the actual open descriptor that will be inherited by the native launcher. */
export function assertPinnedLinuxBwrap(fd: number, arch: string): void {
  if (arch !== "x64" && arch !== "arm64") throw new Error("不支持的 Linux bubblewrap 架构");
  if (process.platform === "linux") {
    const kernel = /^(\d+)\.(\d+)/u.exec(release());
    if (!kernel || Number(kernel[1]) < 5 || (Number(kernel[1]) === 5 && Number(kernel[2]) < 12))
      throw new Error("随包 bubblewrap 需要 Linux 内核 5.12 或更新版本");
  }
  const pin = LINUX_BWRAP_PINS[arch];
  const before = fstatSync(fd);
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size !== pin.bytes ||
    (before.mode & 0o7022) !== 0 ||
    (before.mode & 0o111) === 0
  )
    throw new Error("bubblewrap 文件类型、权限或大小不可信");
  const hash = createHash("sha256");
  const bytes = Buffer.allocUnsafe(64 * 1024);
  for (let offset = 0; offset < before.size;) {
    const count = readSync(fd, bytes, 0, Math.min(bytes.length, before.size - offset), offset);
    if (count === 0) throw new Error("bubblewrap 读取不完整");
    hash.update(bytes.subarray(0, count));
    offset += count;
  }
  const after = fstatSync(fd);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mode !== after.mode ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs ||
    hash.digest("hex") !== pin.sha256
  )
    throw new Error("bubblewrap 与已固定的安全版本不符");
}
