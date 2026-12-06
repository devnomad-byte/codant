/** Installed desktop helper only; workspace configuration and PATH cannot select executable code. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

declare const __CODANT_STANDALONE__: boolean;
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: z.literal("1.0.0"),
  platform: z.enum(["win32", "linux", "darwin"]),
  arch: z.enum(["x64", "arm64"]),
  target: z.string().min(1),
  name: z.enum(["codant-desktop", "codant-desktop.exe"]),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z
    .number()
    .int()
    .min(64)
    .max(32 * 1024 * 1024),
});

export function desktopTarget(platform = process.platform, arch = process.arch): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("宿主助手不支持此CPU架构。");
  const cpu = arch === "x64" ? "x86_64" : "aarch64";
  if (platform === "win32") return `${cpu}-pc-windows-msvc`;
  if (platform === "linux") return `${cpu}-unknown-linux-gnu`;
  if (platform === "darwin") return `${cpu}-apple-darwin`;
  throw new Error("宿主助手不支持此操作系统。");
}

export function desktopDirectory(): string {
  desktopTarget();
  const directory = `desktop-${process.platform}-${process.arch}`;
  return typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__
    ? join(dirname(process.execPath), "native", directory)
    : fileURLToPath(new URL(`../native/${directory}/`, import.meta.url));
}

function regular(path: string, maximum: number): Buffer {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > maximum)
    throw new Error("宿主助手文件不完整；请重新构建或安装。");
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  let failure: unknown;
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size
    )
      throw new Error("宿主助手在打开时改变；请重新安装。");
    // The same descriptor is bounded even if a producer replaces or grows the file while reading.
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    for (const after of [fstatSync(fd), lstatSync(path)]) {
      if (
        !after.isFile() ||
        after.isSymbolicLink() ||
        length !== before.size ||
        after.size !== before.size ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new Error("宿主助手在读取时改变；请重新安装。");
    }
    return bytes.subarray(0, length);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      closeSync(fd);
    } catch (error) {
      throw failure === undefined
        ? error
        : new AggregateError([failure, error], "原宿主助手文件关闭失败。");
    }
  }
}

/** Installation integrity only. This manifest is neither user consent nor an OS privilege. */
export function inspectDesktopArtifact(
  directory = desktopDirectory(),
  platform = process.platform,
  arch = process.arch,
): { binary: string; manifest: z.infer<typeof manifestSchema> } {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("宿主助手目录无效。");
  const original = realpathSync.native(directory);
  const manifest = manifestSchema.parse(
    JSON.parse(regular(join(original, "manifest.json"), 16 * 1024).toString("utf8")) as unknown,
  );
  if (
    manifest.platform !== platform ||
    manifest.arch !== arch ||
    manifest.target !== desktopTarget(platform, arch) ||
    manifest.name !== (platform === "win32" ? "codant-desktop.exe" : "codant-desktop")
  )
    throw new Error("宿主助手与当前平台不匹配。");
  const binary = join(original, manifest.name);
  const bytes = regular(binary, 32 * 1024 * 1024);
  if (
    bytes.length !== manifest.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== manifest.sha256
  )
    throw new Error("宿主助手校验失败；请重新构建或安装。");
  if (platform !== "win32" && (lstatSync(binary).mode & 0o111) === 0)
    throw new Error("宿主助手缺执行权限；请重新安装。");
  return { binary, manifest };
}
